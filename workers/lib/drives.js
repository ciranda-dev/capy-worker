const fs = require('fs')
const path = require('path')
const { createHash } = require('crypto')
const hcrypto = require('hypercore-crypto')
const Hyperdrive = require('hyperdrive')
const b4a = require('b4a')
const getMimeType = require('get-mime-type')
const { MAX_DEPTH, nameOf, newFileId, sealOf } = require('./roomfiles')
const { share } = require('./bigfiles')
const { newSecret } = require('./shred')
const busy = require('./busy')
const { Rate } = require('./rate')
const { COUNT } = require('./limits') // every limit's number, in one place
const { cipherOf, decipherOf, through } = require('./drives-cipher')
const { holdersOf, isFilesCore, directOnly, gate, onlyRelayed } = require('./drives-gate')

// The bytes of a room's Files, as the docs' "Create a full peer-to-peer filesystem with
// Hyperdrive": each device writes what it adds into a Hyperdrive of its own for the room (one
// writer per drive) in a namespace of the room's store, encrypted with the room's key like its
// other cores, and opens the drives of the others by key when one of their files is wanted.
// Deviations from the docs, on purpose: nothing is mirrored by itself (the docs mirror every
// drive on each append; here a file downloads only on Download, as a range of its drive's blobs
// core, which pauses, resumes and is cancelled, and cancelled clears what came), and the drives
// join no topic of their own: the room's connections replicate the whole store already.
//
// End to end only: a room's Files never go to the team's blind peers (filesKeys, which
// blind.js checks for every core it is handed) and are served and fetched only over
// connections `mayCarry` allows, whatever their size (the maintainer's rule for 13.21, 13.20's
// for big chat files): directOnly by default, a connection of the swarm's that isn't relayed.
// A channel of a Files core on any other connection is closed as it opens (gate), so nothing is
// asked of it nor sent to it.

const FILES = 'room-files' // the namespace of the room's store the drives' cores are in
const UPLOADS = 3 // files read off disk at once in an upload (the drive appends one at a time)
const DOWNLOADS = 4 // files of a folder's download fetched at once
const TICK = 1000 // ms between looks at who has a download's blocks
const PROGRESS_EVERY = 250 // ms between progress reports to the view, at most
const MAX_UPLOAD = COUNT.uploadFiles // files in one upload
const BLOCK = 64 * 1024 // bytes of a block of a drive's blobs core (Hyperblobs' default)
const NOT_A_DRIVE = 'That isn’t a drive of the room’s Files'
const UNKNOWN = 'application/octet-stream'
const TYPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/

class Drives {
  // store: the room's store; encryptionKey: the room's; mayCarry(stream): which connections
  // carry the Files (directOnly); connections(): the swarm's; onchange(): a download moved;
  // secretOf(version): the secret of a version's bytes here, or null, and wantKey(version) asks
  // the members for it; onfreed(bytes): blocks of this many bytes were cleared here, for the
  // store's database to give the disk back (reclaim.js: a clear alone leaves them on it)
  constructor(
    store,
    {
      encryptionKey,
      mayCarry,
      connections = () => [],
      onchange = noop,
      secretOf = () => null,
      wantKey = noop,
      onfreed = noop
    }
  ) {
    this.store = store
    this.onfreed = onfreed
    this.secretOf = secretOf
    this.wantKey = wantKey
    this.encryptionKey = encryptionKey
    this.mayCarry = mayCarry
    this.connections = connections
    this.onchange = onchange
    this.mine = null // this device's drive, opened the first time it adds a file
    this._owning = null
    this.drives = new Map() // drive key (hex) -> Hyperdrive, once opened
    this._opening = new Map() // drive key (hex) -> its opening
    this._offers = new Map() // core discovery key (hex) -> gate's offer
    this.transfers = new Map() // version id -> Transfer
    this._told = 0
    this._telling = null
    this._puts = 0 // uploads going into this device's drive now
    this.closed = false
  }

  _holders() {
    return holdersOf(this.store)
  }

  // This device's drive. It keeps the key it had (the namespace names its cores)
  own() {
    if (!this._owning) {
      this._owning = (async () => {
        const drive = new Hyperdrive(this._session(), { encryptionKey: this.encryptionKey })
        await drive.ready()
        this._holders().set(b4a.toString(drive.key, 'hex'), this)
        this.mine = drive
        this.drives.set(b4a.toString(drive.key, 'hex'), drive)
        this._keep(drive)
        await this._sweep(drive).catch(noop) // before anything goes into it
        return drive
      })()
    }
    return this._owning
  }

  // A drive by key: this device's, or another's, opened once. This device's opens first, by
  // name: its db core is exclusive, so a session of it by key would wait for the other forever
  async open(key) {
    const hex = b4a.toString(key, 'hex')
    // Claimed for this room before anything waits: another room's Files asking for it
    // meanwhile is refused at once, never left waiting on the lock Hyperdrive takes
    const holders = this._holders()
    if (holders.has(hex) && holders.get(hex) !== this) throw new Error(NOT_A_DRIVE)
    holders.set(hex, this)
    await this.own()
    if (this.drives.has(hex)) return this.drives.get(hex)
    if (!this._opening.has(hex)) {
      const opening = (async () => {
        await this._mayOpen(key)
        const drive = new Hyperdrive(this._session(), key, { encryptionKey: this.encryptionKey })
        await drive.ready()
        this.drives.set(hex, drive)
        this._keep(drive)
        return drive
      })()
      this._opening.set(hex, opening)
      opening.catch(() => {
        if (holders.get(hex) === this && !this.drives.has(hex)) holders.delete(hex)
      })
      opening.finally(() => this._opening.delete(hex)).catch(noop)
    }
    return await this._opening.get(hex)
  }

  // A record names a drive by any key its signer picked. Hyperdrive opens a drive's db
  // core exclusively (its makeBee: `exclusive: true`), and Hypercore takes that lock for any
  // session that doesn't say `writable: false`, so a key of a core whose lock a session here
  // holds (this device's Autobase writer of any room, a drive another room opened) would wait for
  // that session forever, and Room#_close with it; and a core this device can write (its own, in
  // any room or the account) would be held from the session that needs it. Neither is ever
  // another device's drive: both are refused, here only. A core the store opened only to serve a
  // peer (Corestore's _attachMaybe) holds no lock and is fine. Whether this device holds a core's
  // key pair is asked of a read-only session, which takes no lock (Hypercore: `opts.exclusive &&
  // opts.writable !== false`); the lock's state is Hypercore's own (its core's `exclusive` mutex)
  async _mayOpen(key) {
    const id = b4a.toString(hcrypto.discoveryKey(key), 'hex')
    if (this.store.cores.get(id)?.exclusive?.locked) throw new Error(NOT_A_DRIVE)
    const probe = this.store.get({ key, writable: false })
    try {
      await probe.ready()
      if (probe.keyPair?.secretKey) throw new Error(NOT_A_DRIVE)
    } finally {
      await probe.close()
    }
  }

  // A drive's blobs, only when they are its own: Hyperdrive takes the blobs core a
  // remote drive's header names (`metadata.contentFeed`), whatever key its writer put there, and
  // clears and downloads what Hyperblobs is handed. A drive this app writes has no contentFeed:
  // its blobs core's key derives from its db core's manifest (Hyperdrive.getContentKey, the
  // key `drive.contentKey` is, docs.pears.com/p2p/reference/building-blocks/hyperdrive/
  // #drivecontentkey). A drive whose blobs core is any other is someone else's core under a
  // drive's name: nothing of it is read, downloaded or cleared here. `wait: false`: null while
  // its header isn't here (nothing waits on the network for it: a room that closes doesn't)
  async _blobsOf(drive, { wait = true } = {}) {
    const blobs = wait ? await drive.getBlobs() : drive.blobs
    if (!blobs) return null
    const own = Hyperdrive.getContentKey(drive.core)
    if (!own || !b4a.equals(own, blobs.core.key)) return null
    return blobs
  }

  // What an upload that stopped halfway wrote (a quit, a file that couldn't be read to its end)
  // and no entry of this device's drive names: its blocks go (they'd stay on the disk
  // for good otherwise, a 10 GB upload cut short among them). Runs as the drive opens, before
  // anything goes into it, and after an upload that failed, when no other one is writing
  async _sweep(drive) {
    const blobs = await this._blobsOf(drive, { wait: false })
    if (!blobs || blobs.core.length === 0) return
    let used = []
    for await (const entry of drive.list('/')) used.push(entry.value.blob)
    used = used.filter(Boolean).sort((a, b) => a.blockOffset - b.blockOffset) // a link has none
    const gaps = []
    let at = 0
    for (const blob of used) {
      if (blob.blockOffset > at) gaps.push([at, blob.blockOffset])
      at = Math.max(at, blob.blockOffset + blob.blockLength)
    }
    if (at < blobs.core.length) gaps.push([at, blobs.core.length])
    let blocks = 0
    for (const [start, end] of gaps) {
      const here = await blobs.core.count(start, end)
      if (here === 0) continue // cleared already
      await blobs.core.clear(start, end)
      blocks += here
    }
    if (blocks > 0) this.onfreed(blocks * BLOCK)
  }

  // Each drive closes the store it is given, so each has a session of the namespace of its own
  _session() {
    return this.store.namespace(FILES)
  }

  // Both cores of a drive are gated, and known as Files' (its blobs core once it opens). A
  // header that names a blobs core not the drive's own (_blobsOf) makes neither a Files core:
  // that core is someone else's, and gating it would keep it here from relays and blind peers
  _keep(drive) {
    const keep = (core) => {
      this._offers.set(
        b4a.toString(core.discoveryKey, 'hex'),
        gate(core, this.mayCarry, this.connections)
      )
    }
    keep(drive.core)
    const came = (blobs) => {
      const own = Hyperdrive.getContentKey(drive.core)
      if (own && b4a.equals(own, blobs.core.key)) return keep(blobs.core)
      const id = b4a.toString(drive.core.discoveryKey, 'hex')
      this._offers.get(id)?.stop()
      this._offers.delete(id)
    }
    if (drive.blobs) came(drive.blobs)
    else drive.once('blobs', came)
  }

  // The discovery keys of the Files cores this device holds (opened now, and the drives the
  // room names, opened here to read them), for a room that goes (leave-room's purge). Only a
  // drive whose blobs core is its own counts (_blobsOf), with that blobs core: a key a record
  // named that is anything else is never handed to a purge. This device's own drive always is
  async coresOf(driveKeys) {
    for (const key of driveKeys) await this.open(key).catch(noop)
    const keys = []
    for (const drive of this.drives.values()) {
      const blobs = await this._blobsOf(drive, { wait: false }).catch(() => null)
      if (!blobs && drive !== this.mine) continue
      keys.push(drive.core.discoveryKey)
      if (blobs) keys.push(blobs.core.discoveryKey)
    }
    return keys
  }

  // Files off disk into this device's drive, UPLOADS at a time, each streamed with backpressure
  // and hashed as it goes (never through the pipe): [{ path, id }] → [{ id, name, drive, path,
  // seq, size, hash, type }] in the same order. onProgress(bytes, i) says what was read of the
  // i-th file
  async put(list, opts = {}) {
    return busy.during('files', this._put(list, opts)) // holds the restart
  }

  async _put(list, { onProgress = noop } = {}) {
    const drive = await this.own()
    const results = new Array(list.length)
    let next = 0
    const work = async () => {
      while (next < list.length) {
        const i = next++
        results[i] = await this._putOne(drive, list[i], (bytes) => onProgress(bytes, i))
      }
    }
    this._puts++
    let failed = null
    try {
      const done = await Promise.allSettled(
        Array.from({ length: Math.min(UPLOADS, list.length) }, work)
      )
      failed = done.find((one) => one.status === 'rejected') || null
    } finally {
      this._puts--
    }
    if (failed) {
      // No record will name any of them, so none stays on the disk: the files of
      // the batch that went in leave the drive, and what the one that stopped wrote goes once no
      // other upload is writing
      for (const result of results) if (result) await this._unput(drive, result).catch(noop)
      if (this._puts === 0) await this._sweep(drive).catch(noop)
      throw failed.reason
    }
    return results
  }

  // A file put in this device's drive that no record names: its entry and its blocks go
  async _unput(drive, { path: at }) {
    const entry = await drive.entry(at)
    await drive.del(at)
    const blobs = await this._blobsOf(drive)
    await blobs.clear(entry.value.blob)
    this.onfreed(entry.value.blob.byteLength)
  }

  async _putOne(drive, { path: filePath, id, name }, onProgress) {
    const stat = await fs.promises.stat(filePath)
    if (!stat.isFile()) throw new Error('Only files can be added')
    // Of any size (10 GiB before): the account checked the disk's room first
    const fileName = nameOf(name || path.basename(filePath))
    const at = path.posix.join('/', id, newFileId())
    const hash = createHash('sha256')
    const secret = newSecret()
    const cipher = cipherOf(secret)
    const rs = fs.createReadStream(filePath)
    const ws = drive.createWriteStream(at)
    let size = 0
    await through(rs, ws, (data) => {
      hash.update(data)
      size += data.byteLength
      onProgress(data.byteLength)
      return cipher.update(data)
    })
    return {
      id,
      name: fileName,
      drive: drive.key,
      path: at,
      seq: drive.version,
      size,
      hash: hash.digest('hex'),
      type: typeOf(fileName),
      seal: sealOf(secret),
      secret
    }
  }

  // A version's bytes off this device: the blocks are cleared, of the drive's own blobs core
  // only (_blobsOf). `drop`: this person removed it from Files (only the remover's
  // device acts, on its own copy), and this device's own drive drops the entry too; without it
  // ("Remove from this device") the entry stays, so it can come again. Resolves with whether
  // anything was here; `freed` (an object) is told how many bytes of its blocks were
  async clear(version, { drop = false, freed = null } = {}) {
    this.cancel(versionKey(version))
    const drive = await this.open(version.drive)
    const entry = await localEntry(drive, version)
    if (!entry?.value.blob) return false
    const blobs = await this._blobsOf(drive)
    if (!blobs) return false
    const { blob } = entry.value
    // the blocks here first (core.count): Hypercore 11.39 takes clear's `diff` and counts nothing
    const blocks = await blobs.core.count(blob.blockOffset, blob.blockOffset + blob.blockLength)
    await blobs.clear(blob)
    const bytes = Math.min(blob.byteLength, blocks * BLOCK)
    if (freed) freed.bytes = bytes
    if (bytes > 0) this.onfreed(bytes)
    if (drop && drive === this.mine && (await drive.exists(version.path))) {
      await drive.del(version.path)
    }
    return true
  }

  // The bytes of a version still to come to this device, for the disk's room: none when
  // all of it is here, else what its download hasn't brought yet (all of it with none going)
  async missing(version) {
    if (await this.has(version)) return 0
    const transfer = this.transfers.get(versionKey(version))
    return version.size - (transfer ? transfer.bytes : 0)
  }

  // Whether all of a version's bytes are on this device
  async has(version) {
    const drive = await this.open(version.drive)
    const entry = await localEntry(drive, version)
    if (!entry?.value.blob) return false
    const blob = entry.value.blob
    const blobs = await this._blobsOf(drive)
    if (!blobs) return false
    if (blob.blockLength === 0) return true
    return await blobs.core.has(blob.blockOffset, blob.blockOffset + blob.blockLength)
  }

  // A version downloads (or goes on): Download. version: { id, at, key, drive, path, seq, size,
  // hash }; fields: what the view is told of it besides (the file's name, its folder's download)
  download(version, fields = {}) {
    const key = versionKey(version)
    let transfer = this.transfers.get(key)
    if (!transfer) {
      transfer = new Transfer(this, version, fields)
      this.transfers.set(key, transfer)
      this._pump()
      this.tell()
    } else if (transfer.state === 'paused') transfer.resume()
    return transfer
  }

  // DOWNLOADS at a time; the rest wait their turn ('queued')
  _pump() {
    let running = 0
    for (const transfer of this.transfers.values()) if (transfer.running) running++
    for (const transfer of this.transfers.values()) {
      if (running >= DOWNLOADS) return
      if (transfer.started || transfer.paused) continue
      transfer.start()
      running++
    }
  }

  // A version's key came: a download that was all here and waited for it is checked now
  keyCame() {
    for (const transfer of this.transfers.values()) {
      if (transfer.needsKey) transfer._check().catch((err) => transfer._fail(err))
    }
  }

  pause(key) {
    this.transfers.get(key)?.pause()
  }

  resume(key) {
    this.transfers.get(key)?.resume()
  }

  // Stops it and clears what came of it (nothing of this device's own drive)
  cancel(key) {
    const transfer = this.transfers.get(key)
    if (!transfer) return
    this.transfers.delete(key)
    transfer.cancel()
    this._pump()
    this.tell()
  }

  // The downloads as the view shows them
  list() {
    return [...this.transfers.values()].map((transfer) => transfer.view())
  }

  // The view hears of downloads at most every PROGRESS_EVERY ms
  tell() {
    if (this.closed || this._telling) return
    const wait = Math.max(0, this._told + PROGRESS_EVERY - Date.now())
    this._telling = setTimeout(() => {
      this._telling = null
      this._told = Date.now()
      if (!this.closed) this.onchange()
    }, wait)
  }

  // A downloaded version to a file on disk, streamed (part file first, then renamed)
  async save(version, dest) {
    const drive = await this.open(version.drive)
    const snapshot = drive.checkout(version.seq)
    const secret = this.secretOf(version)
    if (!(await this.has(version)) || !secret) {
      await snapshot.close()
      throw new Error('Download the file before saving it')
    }
    const part = dest + '.capy-part'
    const decipher = decipherOf(secret)
    try {
      await fs.promises.mkdir(path.dirname(dest), { recursive: true })
      const rs = snapshot.createReadStream(version.path, { wait: false })
      const ws = fs.createWriteStream(part)
      await through(rs, ws, (data) => decipher.update(data))
      await fs.promises.rename(part, dest)
    } catch (err) {
      await fs.promises.rm(part, { force: true })
      throw err
    } finally {
      await snapshot.close()
    }
  }

  async close() {
    this.closed = true
    clearTimeout(this._telling)
    for (const transfer of this.transfers.values()) transfer.stop()
    this.transfers.clear()
    await Promise.allSettled([this._owning, ...this._opening.values()])
    for (const [hex, drive] of this.drives) {
      await drive.close()
      if (this._holders().get(hex) === this) this._holders().delete(hex) // let go of it
    }
    this.drives.clear()
  }
}

// One version downloading: its entry from its drive, then its blob's blocks as one range of the
// blobs core, fetched from every directly connected peer that has them (Hypercore asks each one
// for what it has). States: 'waiting' (no direct connection to anyone who has it: only a relay,
// or nobody), 'downloading', 'paused', 'checking' (all here: its hash is read back), 'done' and
// 'failed'; before those 'queued', while DOWNLOADS others take the places
class Transfer {
  constructor(drives, version, fields) {
    this.drives = drives
    this.version = version
    this.key = versionKey(version)
    this.fields = fields
    this.state = 'queued'
    this.started = false
    this.total = version.size
    this.have = 0 // blocks of it on this device
    this.rate = new Rate() // its speed and time left, measured while it downloads
    this.blocks = 0
    this.error = null
    this.drive = null
    this.blob = null
    this.blobs = null
    this.range = null
    this._snapshot = null
    this.needsKey = false // all here, its key not yet
    this.paused = false
    this.stopped = false
    this._timer = null
    this._ondownload = (index) => {
      const { blockOffset, blockLength } = this.blob
      if (index < blockOffset || index >= blockOffset + blockLength) return
      this.have++
      this.drives.tell()
      if (this.have >= this.blocks) this._check().catch((err) => this._fail(err))
    }
  }

  get bytes() {
    if (this.blocks === 0) return this.state === 'done' ? this.total : 0
    // Exact past 2^53 too, a file having no cap (bigfiles.share)
    return Math.min(this.total, share(this.total, this.have, this.blocks))
  }

  view() {
    const measured =
      this.state === 'downloading'
        ? { ...this.rate.read(this.bytes, this.total), sources: this._core().peers.length }
        : { speed: null, left: null, sources: 0 }
    return {
      ...measured,
      version: this.key,
      id: this.version.id,
      from: b4a.toString(this.version.key, 'hex'),
      state: this.state,
      // waiting, with someone who has it connected but not directly (else nobody has it online)
      relayed: this.state === 'waiting' && !!this._core() && onlyRelayed(this._core()),
      needsKey: this.needsKey, // all here, waiting for its key from a member who has it
      bytes: this.bytes,
      total: this.total,
      error: this.error,
      ...this.fields
    }
  }

  // Started and not over: it takes one of the places downloads have
  get running() {
    return this.started && !this.stopped && !this.paused && !['done', 'failed'].includes(this.state)
  }

  start() {
    this.started = true
    this.state = 'waiting'
    this._timer = setInterval(() => this._look(), TICK)
    this._timer.unref()
    this._run().catch((err) => this._fail(err))
  }

  async _run() {
    this.drive = await this.drives.open(this.version.drive)
    if (this.stopped) return
    this._offer(this.drive.core)
    const snapshot = this.drive.checkout(this.version.seq)
    this._snapshot = snapshot // closed by stop: a wait for the entry ends with it
    const entry = await snapshot.entry(this.version.path).finally(() => snapshot.close())
    if (this.stopped) return
    if (!entry?.value.blob) throw new Error('This file isn’t in its drive any more')
    // its bytes are as many as the record says (AES-CTR keeps the length), in the drive's own
    // blobs core: nothing else is downloaded for it
    if (entry.value.blob.byteLength !== this.version.size) {
      throw new Error('This file came with other bytes than it was added with')
    }
    this.blob = entry.value.blob
    this.blobs = await this.drives._blobsOf(this.drive)
    if (this.stopped) return
    if (!this.blobs) throw new Error(NOT_A_DRIVE)
    this.blocks = this.blob.blockLength
    this.have = await held(this.blobs.core, this.blob)
    this.blobs.core.on('download', this._ondownload)
    if (this.have >= this.blocks) return await this._check()
    this._look()
    if (!this.paused) this._fetch()
  }

  _offer(core) {
    this.drives._offers.get(b4a.toString(core.discoveryKey, 'hex'))?.()
  }

  _fetch() {
    this._offer(this.blobs.core)
    this.range = this.blobs.core.download({
      start: this.blob.blockOffset,
      length: this.blob.blockLength
    })
  }

  // Who has its blocks, as this device is connected to them now: nobody directly is 'waiting'
  _core() {
    return this.blobs ? this.blobs.core : this.drive?.core
  }

  _look() {
    if (this.stopped || this.paused || this.needsKey) return
    if (!['waiting', 'downloading'].includes(this.state)) return
    const core = this._core()
    const state = core && core.peers.length > 0 ? 'downloading' : 'waiting'
    if (state === 'waiting' && core) this._offer(core) // a relayed link may have gone direct
    if (state !== this.state) {
      this.state = state
      this.drives.tell()
    }
  }

  // All of it is here: its bytes must be the ones the record names
  async _check() {
    if (this.state === 'checking' || this.state === 'done' || this.stopped) return
    if (this.blocks > 0 && this.have < this.blocks) return
    this.state = 'checking'
    this.drives.tell()
    // its key first: until a member who has it sends it, it waits here (asked for once)
    const secret = this.drives.secretOf(this.version)
    if (!secret) {
      this.state = 'waiting'
      this.needsKey = true
      this.drives.wantKey(this.version)
      this.drives.tell()
      return
    }
    this.needsKey = false
    const hash = createHash('sha256')
    const decipher = decipherOf(secret)
    const snapshot = this.drive.checkout(this.version.seq)
    try {
      for await (const data of snapshot.createReadStream(this.version.path, { wait: false })) {
        hash.update(decipher.update(data))
      }
    } finally {
      await snapshot.close()
    }
    if (this.stopped) return
    if (hash.digest('hex') !== this.version.hash) {
      await this.blobs.clear(this.blob)
      this.drives.onfreed(this.blob.byteLength)
      throw new Error('This file came with other bytes than it was added with')
    }
    this.have = this.blocks
    this.state = 'done'
    this._end()
    this.drives._pump()
    this.drives.tell()
  }

  pause() {
    if (this.state === 'done' || this.state === 'failed' || this.paused) return
    this.paused = true
    this.range?.destroy()
    this.range = null
    this.state = 'paused'
    this.drives._pump()
    this.drives.tell()
  }

  resume() {
    if (!this.paused) return
    this.paused = false
    if (!this.started) {
      this.state = 'queued'
      this.drives._pump()
      this.drives.tell()
      return
    }
    this.state = 'waiting'
    if (this.blobs) this._fetch()
    this._look()
    this.drives.tell()
  }

  cancel() {
    const done = this.state === 'done'
    this.stop()
    // what came of it goes, unless it's this device's own (its source) or it had all come
    // (a cancel before the blobs core has opened has nothing of it yet)
    if (this.blob && this.blobs && !done && this.drive !== this.drives.mine) {
      this.blobs
        .clear(this.blob)
        .then(() => this.drives.onfreed(this.blob.byteLength))
        .catch(noop)
    }
  }

  stop() {
    this.stopped = true
    this._snapshot?.close().catch(noop)
    this.range?.destroy()
    this.range = null
    this._end()
  }

  _end() {
    clearInterval(this._timer)
    this.blobs?.core.removeListener('download', this._ondownload)
  }

  _fail(err) {
    if (this.stopped) return
    this.state = 'failed'
    this.error = err.message
    this.range?.destroy()
    this._end()
    this.drives._pump()
    this.drives.tell()
  }
}

// A version's entry as this device holds it, or null: nothing is asked of anyone
async function localEntry(drive, version) {
  const snapshot = drive.checkout(version.seq)
  let entry = null
  try {
    entry = await snapshot.entry(version.path, { wait: false })
  } catch {} // a block of its drive's index isn't here
  await snapshot.close()
  return entry
}

// What an upload of the paths picked holds, read off disk: [{ kind: 'folder' | 'file', path,
// names }], names being its place below the upload's top ([...folders, its name], as the tree
// takes names), a folder before what's in it. Links are left out (they could point anywhere),
// and so is what a name can't be (nameOf); more than MAX_UPLOAD files, or folders deeper than
// MAX_DEPTH, are refused
async function walk(paths) {
  const found = []
  let files = 0
  const visit = async (filePath, names) => {
    const stat = await fs.promises.lstat(filePath)
    if (stat.isSymbolicLink()) return
    if (stat.isFile()) {
      if (++files > MAX_UPLOAD) throw new Error(`An upload holds at most ${MAX_UPLOAD} files`)
      found.push({ kind: 'file', path: filePath, names })
      return
    }
    if (!stat.isDirectory()) return
    if (names.length > MAX_DEPTH) throw new Error(`Folders go at most ${MAX_DEPTH} deep`)
    found.push({ kind: 'folder', path: filePath, names })
    const entries = await fs.promises.readdir(filePath)
    entries.sort()
    for (const entry of entries) {
      let name = null
      try {
        name = nameOf(entry)
      } catch {
        continue
      }
      await visit(path.join(filePath, entry), [...names, name])
    }
  }
  for (const filePath of paths) await visit(filePath, [nameOf(path.basename(filePath))])
  return found
}

// How many blocks of a blob are on this device already
async function held(core, blob) {
  const end = blob.blockOffset + blob.blockLength
  if (await core.has(blob.blockOffset, end)) return blob.blockLength
  let count = 0
  for (let i = blob.blockOffset; i < end; i++) if (await core.has(i)) count++
  return count
}

// A version as downloads name it: its file and its own time and signer
function versionKey(version) {
  return version.id + '@' + version.at + '.' + b4a.toString(version.key, 'hex')
}

function typeOf(name) {
  const type = getMimeType(name, false) // without the charset it adds to text types
  return typeof type === 'string' && type.length <= 100 && TYPE.test(type) ? type : UNKNOWN
}

function noop() {}

module.exports = {
  FILES,
  Drives,
  Transfer,
  directOnly,
  gate,
  onlyRelayed,
  walk,
  isFilesCore,
  versionKey,
  typeOf
}
