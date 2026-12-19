const { performance } = require('perf_hooks')
const fs = require('fs')
const b4a = require('b4a')
const idEnc = require('hypercore-id-encoding')
const crypto = require('hypercore-crypto')
const { MAX_FILE, MAX_BIG_FILE } = require('./files')
const { Rate } = require('./rate')

const ROOM = 'capy/room'
const SPARE = 256 * 1024 * 1024
const OVERHEAD = 256
const PROGRESS_EVERY = 250
const CLEAR_BATCH = 16384
const NO_SPACE = "There isn't enough free space on this disk for this file"

class BigFiles {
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
    this.cores = new Map()
    this.members = new Map()
    this.closed = false
    this._opening = null
  }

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

  reroute() {
    for (const entry of this.cores.values()) {
      for (const socket of this.members.get(entry.room) || []) this._replicate(entry, socket)
    }
  }

  has(discoveryKey) {
    return this.cores.has(hex(discoveryKey))
  }

  async create(name, encryption, room) {
    const core = this.store.get({ name, encryption })
    await core.ready()
    await this._serve(this.store.get({ key: core.key, active: false }), room)
    return core
  }

  async get(key, encryption, room) {
    const core = this.store.get({ key: idEnc.decode(key), encryption })
    await core.ready()
    if (!this.has(core.discoveryKey)) {
      await this._serve(this.store.get({ key: core.key, active: false }), room)
    }
    return core
  }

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

  _replicate({ core }, socket) {
    if (core.closing || !carries(socket, this)) return
    core.replicate(socket)
  }

  async mayPurge(key, room, own) {
    await this.ready()
    const entry = this.cores.get(hex(crypto.discoveryKey(idEnc.decode(key))))
    if (!entry || entry.room !== room) return false
    return own || !entry.core.keyPair?.secretKey
  }

  async purge(key) {
    const discoveryKey = crypto.discoveryKey(idEnc.decode(key))
    const id = hex(discoveryKey)
    const entry = this.cores.get(id)
    const bytes = entry ? await bytesHere(entry.core) : 0
    if (entry) {
      this.cores.delete(id)
      await entry.core.close()
    }
    if (this.closed) return
    await this.store.purge({ discoveryKey }, { force: true })
    this.reclaim?.soon(bytes)
  }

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

function carries(socket, { relayed, blind }) {
  if (!socket || socket.destroyed || socket.destroying) return false
  if (relayed(socket)) return false
  return !(socket.remotePublicKey && blind(socket.remotePublicKey))
}

class Transfer {
  constructor(core, blob, { onchange = noop, every = PROGRESS_EVERY } = {}) {
    this.core = core
    this.blob = blob
    this.start = blob.blockOffset
    this.end = blob.blockOffset + blob.blockLength
    this.onchange = onchange
    this.every = every
    this.range = null
    this.blocks = 0
    this.rate = new Rate()
    this.state = 'idle'
    this.closed = false
    this._told = -Infinity
    this._timer = null
    this._ondownload = this._ondownload.bind(this)
    this._onpeer = () => this._tell(true)
  }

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
      () => {}
    )
    this._tell(true)
  }

  pause() {
    if (this.state !== 'downloading') return
    this._stop()
    this.state = 'paused'
    this._tell(true)
  }

  async cancel() {
    this._stop()
    for (let at = this.start; at < this.end; at += CLEAR_BATCH) {
      await this.core.clear(at, Math.min(this.end, at + CLEAR_BATCH))
    }
    this.blocks = 0
    this.state = 'idle'
    this._tell(true)
  }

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

  _tell(now) {
    if (now || performance.now() - this._told >= this.every) {
      clearTimeout(this._timer)
      this._timer = null
      this._told = performance.now()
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

// split the product: bytes * part alone passes 2^53 and a double rounds it
function share(bytes, part, whole) {
  const each = Math.floor(bytes / whole)
  const rest = bytes - each * whole
  return each * part + Math.floor((rest * part) / whole)
}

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
