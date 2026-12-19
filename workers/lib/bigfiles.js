const fs = require('fs')
const b4a = require('b4a')
const idEnc = require('hypercore-id-encoding')
const crypto = require('hypercore-crypto')
const { MAX_FILE, MAX_BIG_FILE } = require('./files')
const { Rate } = require('./rate')

// Big files: a file over SEND_FILE (10 MB since 1.0.15, 25 MB from 1.0.10), of any size
// since 1.0.15 (10 GB before), goes only between two devices that are directly connected, never
// through the team's blind relay and never kept by its blind peer.
// Its core (a message's own core of files, sealed the same way) lives in a Corestore of its
// own, which nothing replicates by itself: main's `store.replicate(connection)` runs the app's
// store only, and the blind peers are given only the app's store's cores. Here each big core is
// put on a connection with the docs' `core.replicate(stream)`, and only on one that carries big
// files (carries(): open, not through a blind relay, not to a blind peer) to a device of a member
// of the core's room: one whose presence channel proved it has the room's key and that the room
// doesn't keep out (presence.js 'keys-peer', which the account passes to admit()). Nobody else is
// even told a big core's discovery key. A peer that opens a big core's channel on any other
// connection is answered by the app's store, which doesn't have it, so Protomux rejects it: on a
// relayed connection a big core's blocks are neither asked for nor served, from either side. A
// relayed connection that later goes direct (HyperDHT moves its stream to the peer's own address
// and closes the relay connection) gets them on reroute().
// Each core keeps the room it belongs to in its own user data (Hypercore's setUserData), so after
// a restart every core this device holds is served again to that room's members, and leaving the
// room purges them (purgeRoom). Nothing downloads by itself: a core is only served (a passive
// session per core) until a person asks for its file (Transfer). Before a big file comes in or
// goes out, the free space on this disk is checked (fits(): statfs, in bare-fs and Node), and
// that is what holds its size: a big file has no cap of its own (limits.js BYTES.bigFile)

const ROOM = 'capy/room' // the user data that names a core's room (its base key, hex)
const SPARE = 256 * 1024 * 1024 // bytes the disk keeps free on top of a big file
// And, in a store, what its core keeps beside its bytes, 1/OVERHEAD of them: its Merkle
// tree and the keys of its blocks, which took 167 bytes a 64 KB block in Hypercore's storage
// (0.25%, measured on a Hyperblobs core of 6,144 blocks), so 1/256 is on the safe side. At 10 GB
// that was about 26 MB, which SPARE covered; without a cap, 1 TB needs about 2.5 GB of it
const OVERHEAD = 256
const PROGRESS_EVERY = 250 // ms between two progress reports of a transfer
const CLEAR_BATCH = 16384 // blocks cleared at a time (1 GB of a Hyperblobs core's 64 KB blocks)
const NO_SPACE = "There isn't enough free space on this disk for this file"

class BigFiles {
  // store: the big files' own Corestore. relayed(socket): whether a connection goes through a
  // blind relay (network.js); blind(publicKey): whether it's one of the app's blind peers;
  // dir: where the store is on disk, for its free space; reclaim (reclaim.js): what gives
  // this store's disk back after a purge or a clear, or null
  constructor(
    store,
    {
      relayed = () => false,
      blind = () => false,
      dir = null,
      statfs = statfsOf,
      reclaim = null
    } = {}
  ) {
    this.store = store
    this.reclaim = reclaim
    this.relayed = relayed
    this.blind = blind
    this.dir = dir
    this.statfs = statfs
    this.cores = new Map() // discovery key (hex) -> { core: the passive session, room }
    this.members = new Map() // room -> the connections to its members' devices, until they close
    this.closed = false
    this._opening = null
  }

  // Every big core this device holds is served from the start, passively (none downloads), to
  // the members of its room
  ready() {
    this._opening ||= this._open()
    return this._opening
  }

  async _open() {
    for await (const discoveryKey of this.store.list()) {
      if (this.closed) return
      await this._serve(this.store.get({ discoveryKey, active: false }), null)
    }
  }

  // A connection to a device of a member of `room` (a room's base key as hex), as its presence
  // proved it: every big core of the room goes on it if it carries big files, and again on
  // reroute() once it does
  admit(room, socket) {
    if (this.closed) return
    let sockets = this.members.get(room)
    if (!sockets) this.members.set(room, (sockets = new Set()))
    if (sockets.has(socket)) return
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    for (const entry of this.cores.values()) {
      if (entry.room === room) this._replicate(entry, socket)
    }
  }

  // The connections' routes changed (a relay connection closed: its stream went direct, or
  // closed too): the members' ones that carry big files now get their rooms' big cores
  reroute() {
    for (const entry of this.cores.values()) {
      for (const socket of this.members.get(entry.room) || []) this._replicate(entry, socket)
    }
  }

  // Whether a core is a big file's, by its discovery key (the blind peers never get one)
  has(discoveryKey) {
    return this.cores.has(hex(discoveryKey))
  }

  // A sender's new core in `room`, writable, sealed with `encryption` (a key from the message's
  // secret)
  async create(name, encryption, room) {
    const core = this.store.get({ name, encryption })
    await core.ready()
    await this._serve(this.store.get({ key: core.key, active: false }), room)
    return core
  }

  // A session of the big core `key` (as idEnc writes it) of `room`, sealed with `encryption`,
  // for a transfer or to save it; it's served from then on
  async get(key, encryption, room) {
    const core = this.store.get({ key: idEnc.decode(key), encryption })
    await core.ready()
    if (!this.has(core.discoveryKey)) {
      await this._serve(this.store.get({ key: core.key, active: false }), room)
    }
    return core
  }

  // A core served from now on, to its room's members; its room is kept with it (a core opened at
  // boot says its own, and one that names none is served to nobody)
  async _serve(core, room) {
    await core.ready()
    const id = hex(core.discoveryKey)
    if (room === null) room = b4a.toString((await core.getUserData(ROOM)) || b4a.alloc(0))
    else await core.setUserData(ROOM, b4a.from(room))
    if (this.closed || this.cores.has(id)) {
      await core.close()
      return
    }
    const entry = { core, room }
    this.cores.set(id, entry)
    for (const socket of this.members.get(room) || []) this._replicate(entry, socket)
  }

  // The docs' core.replicate(stream), which does nothing on a stream it's already on
  _replicate({ core }, socket) {
    if (core.closing || !carries(socket, this)) return
    core.replicate(socket)
  }

  // Whether a delete in `room` may take the big core `key`: a message names its core by
  // any key its signer picked, so only a core this device keeps for that same room counts, and
  // one of this device's own (its key pair is here) only for a message it sent (`own`). Every
  // core's room is read at boot from its own user data (ready()), so a core of a room not open
  // this session is known too; one that names no room is never taken
  async mayPurge(key, room, own) {
    await this.ready()
    const entry = this.cores.get(hex(crypto.discoveryKey(idEnc.decode(key))))
    if (!entry || entry.room !== room) return false
    return own || !entry.core.keyPair?.secretKey
  }

  // A deleted message's core, or a send given up: nobody is served it any more and it
  // leaves the disk, a transfer's session of it closed with it
  async purge(key) {
    const discoveryKey = crypto.discoveryKey(idEnc.decode(key))
    const id = hex(discoveryKey)
    const entry = this.cores.get(id)
    const bytes = entry ? await bytesHere(entry.core) : 0 // what its blocks here take
    if (entry) {
      this.cores.delete(id)
      await entry.core.close()
    }
    if (this.closed) return
    await this.store.purge({ discoveryKey }, { force: true })
    // A purge only marks its records deleted; the space comes back with this
    this.reclaim?.soon(bytes)
  }

  // A room left: every big core of it leaves this device, and its members' connections
  // are forgotten. Resolves with how many cores went
  async purgeRoom(room) {
    await this.ready()
    const keys = []
    for (const { core, room: of } of this.cores.values()) {
      if (of === room) keys.push(idEnc.normalize(core.key))
    }
    for (const key of keys) await this.purge(key)
    this.members.delete(room)
    return keys.length
  }

  // Throws when `bytes` more won't fit on the disk of `dir` (the store's, by default, where its
  // core's tree comes with them; a saved file is its bytes alone)
  async fits(bytes, dir = this.dir) {
    await fitsOn(dir, bytes, { tree: dir === this.dir, statfs: this.statfs })
  }

  async close() {
    if (this.closed) return
    this.closed = true
    await this._opening
    for (const { core } of this.cores.values()) await core.close()
    this.cores.clear()
    this.members.clear()
  }
}

// Whether a connection carries big files: open, not through a blind relay, and not to one of the
// app's blind peers (who would keep what it's sent)
function carries(socket, { relayed, blind }) {
  if (!socket || socket.destroyed || socket.destroying) return false
  if (relayed(socket)) return false
  return !(socket.remotePublicKey && blind(socket.remotePublicKey))
}

// One big file coming in: a range of its core (blob: where it is, files.js isBlob) downloaded
// on demand, paused (the range goes, the blocks that came stay: Hypercore keeps them, after a
// restart too), resumed (a new range: only what's missing comes) or cancelled (what came is
// cleared). onchange(status) at most every PROGRESS_EVERY while it runs, and on every change of
// state. status(): { state, bytes, size, sources, speed, left } where state is 'idle' (nothing
// here), 'paused', 'downloading' or 'done', sources is how many connected peers have all of it,
// and speed (bytes a second) and left (seconds, only at a steady speed) are measured (rate.js)
// while it downloads, else null
class Transfer {
  constructor(core, blob, { onchange = noop, every = PROGRESS_EVERY } = {}) {
    this.core = core
    this.blob = blob
    this.start = blob.blockOffset
    this.end = blob.blockOffset + blob.blockLength
    this.onchange = onchange
    this.every = every
    this.range = null
    this.blocks = 0 // of the range, here
    this.rate = new Rate()
    this.state = 'idle'
    this.closed = false
    this._told = 0
    this._timer = null
    this._ondownload = this._ondownload.bind(this)
    this._onpeer = () => this._tell(true)
  }

  // What's here (after a restart, or "Free up space" cleared it): counted again, unless it runs
  async ready() {
    await this.core.ready()
    if (this.state === 'downloading') return
    this.blocks = await this.core.count(this.start, this.end)
    const { blockLength } = this.blob
    this.state = this.blocks >= blockLength ? 'done' : this.blocks > 0 ? 'paused' : 'idle'
  }

  status() {
    const { blockLength, byteLength } = this.blob
    const bytes =
      this.blocks >= blockLength ? byteLength : share(byteLength, this.blocks, blockLength)
    const status = {
      state: this.state,
      bytes,
      size: byteLength,
      sources: this.sources(),
      speed: null,
      left: null
    }
    if (this.state === 'downloading') Object.assign(status, this.rate.read(bytes, byteLength))
    return status
  }

  // The peers on this core that have all of the range (the core is only on direct connections)
  sources() {
    return this.core.peers.filter((peer) => peer.remoteContiguousLength >= this.end).length
  }

  resume() {
    if (this.closed || this.state === 'done' || this.state === 'downloading') return
    this.state = 'downloading'
    this.rate.reset()
    this.core.on('download', this._ondownload)
    this.core.on('peer-add', this._onpeer)
    this.core.on('peer-remove', this._onpeer)
    const range = this.core.download({ start: this.start, end: this.end })
    this.range = range
    range.done().then(
      () => this._done(range),
      () => {} // destroyed: paused, cancelled or closed
    )
    this._tell(true)
  }

  pause() {
    if (this.state !== 'downloading') return
    this._stop()
    this.state = 'paused'
    this._tell(true)
  }

  // What came is cleared, CLEAR_BATCH blocks at a time: the file is as it was before Download
  async cancel() {
    this._stop()
    for (let at = this.start; at < this.end; at += CLEAR_BATCH) {
      await this.core.clear(at, Math.min(this.end, at + CLEAR_BATCH))
    }
    this.blocks = 0
    this.state = 'idle'
    this._tell(true)
  }

  // The range's download resolves once all of it is here
  _done(range) {
    if (this.range !== range) return
    this._stop()
    this.blocks = this.blob.blockLength
    this.state = 'done'
    this._tell(true)
  }

  _ondownload(index) {
    if (index < this.start || index >= this.end) return
    this.blocks++
    this._tell(false)
  }

  _stop() {
    this.core.off('download', this._ondownload)
    this.core.off('peer-add', this._onpeer)
    this.core.off('peer-remove', this._onpeer)
    clearTimeout(this._timer)
    this._timer = null
    if (this.range) this.range.destroy()
    this.range = null
  }

  // Now (a change of state), or once `every` ms after the last report (progress)
  _tell(now) {
    if (now || Date.now() - this._told >= this.every) {
      clearTimeout(this._timer)
      this._timer = null
      this._told = Date.now()
      this.onchange(this.status())
      return
    }
    if (this._timer !== null) return
    this._timer = setTimeout(() => this._tell(true), this.every)
  }

  async close() {
    if (this.closed) return
    this._stop()
    this.closed = true
    await this.core.close()
  }
}

// What `part` of `whole` blocks hold of `bytes`, as its blocks are on average: bytes × part ÷
// whole, rounded down, worked out in two parts so that it stays a whole number exactly (bytes ×
// part alone passes 2^53, and a double rounds it, from about 24 GB of 64 KB blocks on). Exact
// while the rest × part stays under 2^53, which is past 6 TB of them, and within a byte after
function share(bytes, part, whole) {
  const each = Math.floor(bytes / whole)
  const rest = bytes - each * whole
  return each * part + Math.floor((rest * part) / whole)
}

// Throws NO_SPACE when `bytes` more won't fit on the disk of `dir` with SPARE left over and, in a
// store (`tree`), 1/OVERHEAD of them for the cores' trees. Without a directory or a statfs that
// answers, it can't tell, and lets it go. A big file's (BigFiles#fits) and, since 1.0.15, a room's
// Files' (account-roomfiles.js _filesFit) check with it
async function fitsOn(dir, bytes, { tree = true, statfs = statfsOf } = {}) {
  if (!dir) return
  let stats = null
  try {
    stats = await statfs(dir)
  } catch {
    return
  }
  const more = tree ? Math.ceil(bytes / OVERHEAD) : 0
  if (stats.bavail * stats.bsize < bytes + more + SPARE) throw new Error(NO_SPACE)
}

// About how many bytes of a core's blocks are on this device, as its blocks are on average
async function bytesHere(core) {
  if (core.length === 0) return 0
  return Math.round(((await core.count(0, core.length)) * core.byteLength) / core.length)
}

function statfsOf(dir) {
  return fs.promises.statfs(dir)
}

function hex(key) {
  return b4a.toString(key, 'hex')
}

function noop() {}

module.exports = {
  BigFiles,
  Transfer,
  carries,
  share,
  fitsOn,
  MAX_FILE,
  MAX_BIG_FILE,
  SPARE,
  OVERHEAD,
  NO_SPACE
}
