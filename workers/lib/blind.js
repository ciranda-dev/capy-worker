const BlindPeering = require('blind-peering')
const logged = require('./logged')
const IdEnc = require('hypercore-id-encoding')
const b4a = require('b4a')
const { isFilesCore } = require('./drives')

const MAX_KEYS = 8
const Z32_KEY = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/
const HEX_KEY = /^[0-9a-fA-F]{64}$/
const BULK = 0
const HISTORY = 1
const FILE_WAIT = 5000
const ACK_WAIT = 10000
const ACK_MAX = 10 * 60 * 1000

module.exports = class Mirror {
  constructor(
    dht,
    store,
    { keys = [], skip = isSecure, skipCore = () => false, wakeup = null, ackWait = ACK_WAIT } = {}
  ) {
    this.ackWait = ackWait
    this._watching = null
    this._redialing = false
    this.dht = dht
    this.store = store
    this.wakeup = wakeup
    this.skip = skip
    this.skipCore = skipCore
    this.keys = []
    this.peering = null
    this.bases = new Map()
    this.cores = new Map()
    this.rooms = new Set()
    this.synced = new Map()
    this.pushKeys = null
    this.watchPushKeys = []
    this.voipPushKeys = []
    this.closed = false
    this._changing = Promise.resolve()
    this._start(keysOf(keys))
  }

  setKeys(list) {
    const keys = keysOf(list)
    const changing = this._changing.then(() => this._setKeys(keys))
    this._changing = changing.catch(logged('blind peers'))
    return changing
  }

  async _setKeys(keys) {
    if (this.closed || keys.join() === this.keys.join()) return
    const previous = this.peering
    this.peering = null
    if (previous) await previous.close()
    this._start(keys)
  }

  _start(keys) {
    this.keys = keys
    for (const key of this.synced.keys()) {
      if (!keys.includes(key)) this.synced.delete(key)
    }
    if (keys.length === 0) return
    this.peering = new BlindPeering(this.dht, this.store, {
      keys,
      pick: keys.length,
      skipConnectionMetadata: true,
      wakeup: this.wakeup
    })
    for (const base of this.bases.keys()) this.peering.addAutobaseBackground(base)
    for (const [core, opts] of this.cores) this.peering.addCoreBackground(core, opts)
    // a new set of blind peers starts with new connections: their check starts afresh
    this._redialing = false
    if (this.bases.size > 0) this._watch()
  }

  addAutobase(base) {
    if (this.closed || this.bases.has(base)) return
    const target = base.wakeupCapability.key
    const known = new Set([...base.activeWriters].map((writer) => hex(writer.core.key)))
    this.bases.set(base, target)
    base.once('close', () => this.bases.delete(base))
    base.on('writer', (writer) => {
      const key = hex(writer.core.key)
      if (known.has(key)) return
      known.add(key)
      this.addCore(writer.core, { target, referrer: target, priority: HISTORY })
    })
    this.peering?.addAutobaseBackground(base)
    this._watchSoon()
  }

  // a blind peer can sit behind a connection only this side thinks open, and nothing says so:
  // a connected one that replicates no base's own core is dialed again, less often each time
  _watch(wait = this.ackWait) {
    clearTimeout(this._watching)
    this._watching = setTimeout(() => this._check(wait), wait)
    this._watching.unref()
  }

  // a new base checks soon, but never cuts short the wait while a blind peer is still awaited
  _watchSoon() {
    if (!this._redialing) this._watch()
  }

  _check(wait) {
    if (this.closed || this.peering === null || this.bases.size === 0) {
      this._redialing = false
      return
    }
    const locals = [...this.bases.keys()].map((base) => base.local)
    let waiting = false
    for (const key of this.keys) {
      const publicKey = IdEnc.decode(key)
      const replicates = (core) =>
        core.peers.some((peer) => b4a.equals(peer.remotePublicKey, publicKey))
      if (locals.some(replicates)) continue
      waiting = true
      const peer = this.peering.blindPeers.get(b4a.toString(publicKey, 'hex'))
      if (peer?.connected) peer.bump({ force: true })
    }
    this._redialing = waiting
    this._watch(waiting ? Math.min(wait * 2, ACK_MAX) : ACK_MAX)
  }

  // a blind peer without a gateway drops the push request, so name only ones that have it
  setPushKeys(list) {
    this.pushKeys = list === null ? null : keysOf(list)
  }

  setWatchPushKeys(list) {
    this.watchPushKeys = list === null ? [] : keysOf(list)
  }

  setVoipPushKeys(list) {
    this.voipPushKeys = list === null ? [] : keysOf(list)
  }

  get watches() {
    return this._pushersOf('watch').length > 0
  }

  _pushersOf(kind) {
    const here = (list) => list.filter((key) => this.keys.includes(key))
    if (kind === 'watch') return here(this.watchPushKeys)
    const voip = here(this.voipPushKeys)
    const phones =
      this.pushKeys === null ? this.keys.filter((key) => !voip.includes(key)) : here(this.pushKeys)
    return kind === 'voip' ? voip.filter((key) => !phones.includes(key)) : phones
  }

  // only a call's ring goes to a VoIP gateway, as a request of its own: blind-peering asks one peer of a list
  async notify(core, opts, kind = 'message') {
    if (this.closed || this.peering === null) return false
    const sends = [this._notify(core, opts, 'push', this._pushersOf(kind))]
    if (kind === 'ring') sends.push(this._notify(core, opts, 'voip push', this._pushersOf('voip')))
    return (await Promise.all(sends)).includes(true)
  }

  async _notify(core, opts, what, keys) {
    if (keys.length === 0) return false
    try {
      await this.peering.sendNotification(core, { ...opts, keys })
      return true
    } catch (err) {
      logged(what)(err)
      return false
    }
  }

  addCore(core, opts) {
    if (this.closed || this.cores.has(core) || this.skipCore(core) || isFilesCore(core)) return
    this.cores.set(core, opts)
    core.once('close', () => this.cores.delete(core))
    this.peering?.addCoreBackground(core, opts)
  }

  // blind-peer keeps only a core's first referrer: file before the watch writes
  async fileWatchWriter(room, key, { wait = FILE_WAIT } = {}) {
    if (this.closed || (await this.skip(room))) return false
    const core = room.store.get({ key })
    const target = room.base.wakeupCapability.key
    const opts = { target, referrer: target, priority: HISTORY }
    this.cores.set(core, opts)
    core.once('close', () => this.cores.delete(core))
    if (this.peering === null) return true
    let timer = null
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, wait, false)
    })
    const filed = this.peering.addCore(core, opts).then(() => true, logged('watch writer'))
    const done = await Promise.race([filed, late])
    clearTimeout(timer)
    return done === true
  }

  async addRoom(room) {
    if (this.closed || (await this.skip(room))) return
    this.rooms.add(room)
    room.once('close', () => this.rooms.delete(room))
    this.addAutobase(room.base)
    const target = room.base.wakeupCapability.key
    const add = (core) => this.addCore(core, { target, priority: BULK })
    add(room.blobs.core)
    room.on('blobs', add)
    const keep = (core) => this.addCore(core, { target, priority: HISTORY })
    if (room.keybox) room.keybox.allCores().forEach(keep)
    room.on('key-box', keep)
  }

  hasPeer(publicKey) {
    return this.keys.includes(IdEnc.normalize(publicKey))
  }

  status() {
    const cores = this._counted()
    return this.keys.map((key) => {
      const publicKey = IdEnc.decode(key)
      let connected = false
      let bytes = 0
      let mirrored = 0
      for (const core of cores) {
        bytes += core.byteLength
        const peer = core.peers.find((peer) => b4a.equals(peer.remotePublicKey, publicKey))
        if (!peer) continue
        connected = true
        const held = Math.min(peer.remoteContiguousLength, core.length)
        mirrored += held === 0 ? 0 : Math.floor((core.byteLength * held) / core.length)
      }
      if (connected && mirrored === bytes) this.synced.set(key, Date.now())
      return {
        key,
        connected,
        rooms: this.rooms.size,
        bytes,
        mirrored,
        syncedAt: this.synced.get(key) || null
      }
    })
  }

  _counted() {
    const cores = new Map()
    const add = (core) => cores.set(hex(core.key), core)
    for (const base of this.bases.keys()) {
      add(base.local)
      for (const writer of base.activeWriters) add(writer.core)
    }
    for (const core of this.cores.keys()) add(core)
    return [...cores.values()]
  }

  async close() {
    if (this.closed) return
    this.closed = true
    clearTimeout(this._watching)
    await this._changing
    const peering = this.peering
    this.peering = null
    if (peering) await peering.close()
  }
}

module.exports.keysOf = keysOf
module.exports.isSecure = isSecure
module.exports.MAX_KEYS = MAX_KEYS
module.exports.BULK = BULK
module.exports.HISTORY = HISTORY
module.exports.FILE_WAIT = FILE_WAIT

async function isSecure(room) {
  if (flagged(room) || flagged(room.info)) return true
  const record = await room.getRoomInfo()
  return flagged(record?.info)
}

function flagged(value) {
  return value?.secure === true || value?.ephemeral === true
}

function keysOf(list) {
  if (!Array.isArray(list)) throw new Error('keys must be a list of blind peer keys')
  if (list.length > MAX_KEYS) throw new Error(`Add at most ${MAX_KEYS} blind peers`)
  const keys = []
  for (const item of list) {
    const key = keyOf(item)
    if (!keys.includes(key)) keys.push(key)
  }
  return keys
}

function keyOf(text) {
  const key = typeof text === 'string' ? text.trim() : ''
  if (!Z32_KEY.test(key) && !HEX_KEY.test(key)) {
    throw new Error('That is not a blind peer key: paste the key it printed when it started')
  }
  return IdEnc.normalize(key)
}

function hex(key) {
  return b4a.toString(key, 'hex')
}
