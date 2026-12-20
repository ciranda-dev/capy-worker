const { performance } = require('perf_hooks')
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
const { COUNT } = require('./limits')
const { cipherOf, decipherOf, through } = require('./drives-cipher')
const { holdersOf, isFilesCore, directOnly, gate, onlyRelayed } = require('./drives-gate')

const FILES = 'room-files'
const UPLOADS = 3
const DOWNLOADS = 4
const TICK = 1000
const PROGRESS_EVERY = 250
const MAX_UPLOAD = COUNT.uploadFiles
const BLOCK = 64 * 1024
const NOT_A_DRIVE = 'That isn’t a drive of the room’s Files'
const UNKNOWN = 'application/octet-stream'
const TYPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/

class Drives {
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
    this.mine = null
    this._owning = null
    this.drives = new Map()
    this._opening = new Map()
    this._offers = new Map()
    this.transfers = new Map()
    this._told = -Infinity
    this._telling = null
    this._puts = 0
    this.closed = false
  }

  _holders() {
    return holdersOf(this.store)
  }

  own() {
    if (!this._owning) {
      this._owning = (async () => {
        const drive = new Hyperdrive(this._session(), { encryptionKey: this.encryptionKey })
        await drive.ready()
        this._holders().set(b4a.toString(drive.key, 'hex'), this)
        this.mine = drive
        this.drives.set(b4a.toString(drive.key, 'hex'), drive)
        this._keep(drive)
        await this._sweep(drive).catch(noop)
        return drive
      })()
    }
    return this._owning
  }

  async open(key) {
    const hex = b4a.toString(key, 'hex')
    // claim the drive before any await: a second room is refused, not left on Hyperdrive's lock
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

  // Hyperdrive locks the db core exclusively: a key whose lock we hold would wait forever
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

  // Hyperdrive trusts any blobs key a remote header names: only the derived blobs core is used
  async _blobsOf(drive, { wait = true } = {}) {
    const blobs = wait ? await drive.getBlobs() : drive.blobs
    if (!blobs) return null
    const own = Hyperdrive.getContentKey(drive.core)
    if (!own || !b4a.equals(own, blobs.core.key)) return null
    return blobs
  }

  async _sweep(drive) {
    const blobs = await this._blobsOf(drive, { wait: false })
    if (!blobs || blobs.core.length === 0) return
    let used = []
    for await (const entry of drive.list('/')) used.push(entry.value.blob)
    used = used.filter(Boolean).sort((a, b) => a.blockOffset - b.blockOffset)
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
      if (here === 0) continue
      await blobs.core.clear(start, end)
      blocks += here
    }
    if (blocks > 0) this.onfreed(blocks * BLOCK)
  }

  _session() {
    return this.store.namespace(FILES)
  }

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

  async put(list, opts = {}) {
    return busy.during('files', this._put(list, opts))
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
      for (const result of results) if (result) await this._unput(drive, result).catch(noop)
      if (this._puts === 0) await this._sweep(drive).catch(noop)
      throw failed.reason
    }
    return results
  }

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

  async clear(version, { drop = false, freed = null } = {}) {
    this.cancel(versionKey(version))
    const drive = await this.open(version.drive)
    const entry = await localEntry(drive, version)
    if (!entry?.value.blob) return false
    const blobs = await this._blobsOf(drive)
    if (!blobs) return false
    const { blob } = entry.value
    // count blocks first: Hypercore 11.39 takes clear's diff and counts nothing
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

  async missing(version) {
    if (await this.has(version)) return 0
    const transfer = this.transfers.get(versionKey(version))
    return version.size - (transfer ? transfer.bytes : 0)
  }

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

  cancel(key) {
    const transfer = this.transfers.get(key)
    if (!transfer) return
    this.transfers.delete(key)
    transfer.cancel()
    this._pump()
    this.tell()
  }

  list() {
    return [...this.transfers.values()].map((transfer) => transfer.view())
  }

  tell() {
    if (this.closed || this._telling) return
    const wait = Math.max(0, this._told + PROGRESS_EVERY - performance.now())
    this._telling = setTimeout(() => {
      this._telling = null
      this._told = performance.now()
      if (!this.closed) this.onchange()
    }, wait)
  }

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
      if (this._holders().get(hex) === this) this._holders().delete(hex)
    }
    this.drives.clear()
  }
}

class Transfer {
  constructor(drives, version, fields) {
    this.drives = drives
    this.version = version
    this.key = versionKey(version)
    this.fields = fields
    this.state = 'queued'
    this.started = false
    this.total = version.size
    this.have = 0
    this.rate = new Rate()
    this.blocks = 0
    this.error = null
    this.drive = null
    this.blob = null
    this.blobs = null
    this.range = null
    this._snapshot = null
    this.needsKey = false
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
      relayed: this.state === 'waiting' && !!this._core() && onlyRelayed(this._core()),
      needsKey: this.needsKey,
      bytes: this.bytes,
      total: this.total,
      error: this.error,
      ...this.fields
    }
  }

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
    this._snapshot = snapshot
    const entry = await snapshot.entry(this.version.path).finally(() => snapshot.close())
    if (this.stopped) return
    if (!entry?.value.blob) throw new Error('This file isn’t in its drive any more')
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

  _core() {
    return this.blobs ? this.blobs.core : this.drive?.core
  }

  _look() {
    if (this.stopped || this.paused || this.needsKey) return
    if (!['waiting', 'downloading'].includes(this.state)) return
    const core = this._core()
    const state = core && core.peers.length > 0 ? 'downloading' : 'waiting'
    if (state === 'waiting' && core) this._offer(core)
    if (state !== this.state) {
      this.state = state
      this.drives.tell()
    }
  }

  async _check() {
    if (this.state === 'checking' || this.state === 'done' || this.stopped) return
    if (this.blocks > 0 && this.have < this.blocks) return
    this.state = 'checking'
    this.drives.tell()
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

async function localEntry(drive, version) {
  const snapshot = drive.checkout(version.seq)
  let entry = null
  try {
    entry = await snapshot.entry(version.path, { wait: false })
  } catch {}
  await snapshot.close()
  return entry
}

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

async function held(core, blob) {
  const end = blob.blockOffset + blob.blockLength
  if (await core.has(blob.blockOffset, end)) return blob.blockLength
  let count = 0
  for (let i = blob.blockOffset; i < end; i++) if (await core.has(i)) count++
  return count
}

function versionKey(version) {
  return version.id + '@' + version.at + '.' + b4a.toString(version.key, 'hex')
}

function typeOf(name) {
  const type = getMimeType(name, false)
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
