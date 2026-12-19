const BlindPeering = require('blind-peering')
const logged = require('./logged')
const IdEnc = require('hypercore-id-encoding')
const b4a = require('b4a')
const { isFilesCore } = require('./drives')

const MAX_KEYS = 8 // blind peers in the app's list
const Z32_KEY = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/
const HEX_KEY = /^[0-9a-fA-F]{64}$/
// What a blind peer clears first once it holds its budget (blind-peer's GC: the lowest priority
// first, within one the longest idle first; a priority only goes up). files and video
// messages are BULK, so old files go before any room's history; the rooms' and the account's
// Autobases (writers and views) keep blind-peering's default for one, HISTORY, as do the writers
// that open later and the keys cores, without which a member who was away reads nothing
const BULK = 0
const HISTORY = 1
// How long linking a watch waits for the blind peers to take its writers (they may be
// offline for days: the registration then goes on in the background, and the link doesn't wait)
const FILE_WAIT = 5000

// Keeps rooms available when everyone is offline, as the docs' "Add blind peering to a
// chat app": a BlindPeering client on the swarm's DHT asks the app's blind peers to
// mirror each room's Autobase (its writers and its view), the room's encrypted Hyperblobs
// cores (files and video messages, yours and the others' as they open), its keys cores (
// each message's secret wrapped to every device's prekey) and the account's own Autobase. A blind peer holds those blocks without the keys that decrypt them, and
// Hypercore's signatures keep it from changing them: it can only keep them, or not.
// It's automatic: the keys are the app's (package.json#capy.blindPeers, plus the docs'
// --blind-peer-key flag in dev), which main sends over the pipe at boot, and every room
// registers as it opens, whether the keys came yet or not; a new list starts a new client
// that gets them all again. With no keys it does nothing.
// opts.skip(room) keeps a room off the blind peers (it may be async); by default a secure or
// ephemeral room is never mirrored: one flagged `secure: true` or `ephemeral: true` on the
// Room, in its list entry or in its own record. opts.skipCore(core) keeps a core off them: a big
// file's, which goes only between directly connected devices, whatever asks for it. A room's Files are
// never mirrored either, whatever their size: their cores are known (drives.isFilesCore).
// opts.wakeup: the worker's one protomux-wakeup, which every room's Autobase sits on,
// given to blind-peering as its documented `wakeup` option, so a blind peer's announcement of a
// writer it keeps under a room (blind-peer's "Referrers and wakeups") reaches that room's Autobase
module.exports = class Mirror {
  constructor(
    dht,
    store,
    { keys = [], skip = isSecure, skipCore = () => false, wakeup = null } = {}
  ) {
    this.dht = dht
    this.store = store
    this.wakeup = wakeup
    this.skip = skip
    this.skipCore = skipCore
    this.keys = [] // z32, as the blind peer prints its key
    this.peering = null
    this.bases = new Map() // Autobase -> the key blind peers are picked by
    this.cores = new Map() // Hypercore -> how it was added
    this.rooms = new Set()
    this.synced = new Map() // blind peer key -> when it was last seen holding everything
    this.pushKeys = null // the blind peers that forward pushes (z32), null: every one in `keys`
    this.watchPushKeys = [] // and a watch's (z32): none until the app names them
    this.closed = false
    this._changing = Promise.resolve()
    this._start(keysOf(keys))
  }

  // The app's list, z32 or hex; it replaces the one before. Throws, changing nothing, when
  // one of them isn't a key
  setKeys(list) {
    const keys = keysOf(list)
    const changing = this._changing.then(() => this._setKeys(keys))
    // A change that failed rejects for its caller, and doesn't stop the next one, nor the close
    this._changing = changing.catch(logged('blind peers'))
    return changing
  }

  async _setKeys(keys) {
    if (this.closed || keys.join() === this.keys.join()) return
    const previous = this.peering
    this.peering = null // nothing registers with the old client while it closes
    if (previous) await previous.close()
    this._start(keys)
  }

  _start(keys) {
    this.keys = keys
    for (const key of this.synced.keys()) {
      if (!keys.includes(key)) this.synced.delete(key)
    }
    if (keys.length === 0) return
    // Every blind peer in the list gets every room (pick defaults to 2), so each one's
    // status counts the same cores. skipConnectionMetadata: the handshake carries nothing the
    // README calls non-essential (blind-peering's own version), so a blind peer learns nothing
    // about this device's software
    this.peering = new BlindPeering(this.dht, this.store, {
      keys,
      pick: keys.length,
      skipConnectionMetadata: true,
      wakeup: this.wakeup
    })
    for (const base of this.bases.keys()) this.peering.addAutobaseBackground(base)
    for (const [core, opts] of this.cores) this.peering.addCoreBackground(core, opts)
  }

  // The docs' addAutobase, in the background: it waits for the blind peer, which may be
  // offline for days. Writers that open later (someone let in after this device met the
  // room) go as cores on the same blind peers, since blind-peering only sends the writers
  // it sees in the first seconds
  addAutobase(base) {
    if (this.closed || this.bases.has(base)) return
    const target = base.wakeupCapability.key
    const known = new Set([...base.activeWriters].map((writer) => hex(writer.core.key)))
    this.bases.set(base, target)
    base.once('close', () => this.bases.delete(base))
    base.on('writer', (writer) => {
      const key = hex(writer.core.key)
      if (known.has(key)) return // in the base's own batch, or a writer that opens again
      known.add(key)
      this.addCore(writer.core, { target, referrer: target, priority: HISTORY })
    })
    this.peering?.addAutobaseBackground(base)
  }

  // Push (push.js): which of the blind peers forward a push to the push gateway
  // (blind-peer's --push-gateway-key), z32 or hex; null for all of them. A blind peer started
  // without a gateway takes the request and drops it, so a list that names one leaves the others
  // out. Throws, changing nothing, when one of them isn't a key
  setPushKeys(list) {
    this.pushKeys = list === null ? null : keysOf(list)
  }

  // A watch's pushes (watchpush.js): which of the blind peers forward them, to a gateway of the
  // watch's own (the watch app is another bundle than the phone's, and a gateway sends to one), z32
  // or hex; null or none and no watch's push goes, whatever `pushKeys` says. Throws, changing
  // nothing, when one of them isn't a key
  setWatchPushKeys(list) {
    this.watchPushKeys = list === null ? [] : keysOf(list)
  }

  // Whether a watch's push could go now: one of the blind peers that forward them keeps the rooms
  get watches() {
    return this._pushersOf('watch').length > 0
  }

  // The blind peers a push of this kind goes through: the ones named for it that keep the rooms
  _pushersOf(kind) {
    if (kind === 'watch') return this.watchPushKeys.filter((key) => this.keys.includes(key))
    if (this.pushKeys === null) return this.keys
    return this.pushKeys.filter((key) => this.keys.includes(key))
  }

  // Asks a blind peer that forwards pushes of this kind ('message', 'ring' or 'watch', push.js) to
  // send one for a block of `core` (blind-peering's sendNotification: { roomKey, roomDiscoveryKey,
  // index, target }, and a watch's `extra`), one that also keeps the room. Resolves true once one
  // took it, false when none could: no keys, a closed mirror, or none answered (said in the log),
  // never rejects
  async notify(core, opts, kind = 'message') {
    const keys = this._pushersOf(kind)
    if (this.closed || this.peering === null || keys.length === 0) return false
    try {
      await this.peering.sendNotification(core, { ...opts, keys })
      return true
    } catch (err) {
      logged('push')(err)
      return false
    }
  }

  // A core outside an Autobase, as the blind-peer README adds one beside its base
  addCore(core, opts) {
    if (this.closed || this.cores.has(core) || this.skipCore(core) || isFilesCore(core)) return
    this.cores.set(core, opts)
    core.once('close', () => this.cores.delete(core))
    this.peering?.addCoreBackground(core, opts)
  }

  // A watch's writer in `room` (its key), filed with the blind peers under the room, as
  // every writer that opens later is (addAutobase), but before the watch writes there: a blind peer
  // keeps the referrer of the first request that names a core and never another (blind-peer 3.16.0),
  // and the watch's gateway files the same core with none, so a member is woken of its blocks only
  // when this request came first. Linking a watch waits for it, at most `wait` ms (the blind peers
  // may be offline: it then goes on in the background, as every registration does). The core is a
  // session of the room's store, kept until the room closes. Never for a room `skip` names.
  // Resolves true once each blind peer was reached (or none is named), false otherwise; never rejects
  async fileWatchWriter(room, key, { wait = FILE_WAIT } = {}) {
    if (this.closed || (await this.skip(room))) return false
    const core = room.store.get({ key })
    const target = room.base.wakeupCapability.key
    const opts = { target, referrer: target, priority: HISTORY }
    this.cores.set(core, opts)
    core.once('close', () => this.cores.delete(core))
    if (this.peering === null) return true // none named yet: _start files it with these opts
    let timer = null
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, wait, false)
    })
    // (a core that can't open says so in the log, and is no more filed than one that waits)
    const filed = this.peering.addCore(core, opts).then(() => true, logged('watch writer'))
    const done = await Promise.race([filed, late])
    clearTimeout(timer)
    return done === true
  }

  // A room: its Autobase, and its encrypted Hyperblobs cores next to it. Room emits 'blobs'
  // for each encrypted one it opens; the cores rooms wrote before 5.1 aren't encrypted, so
  // they never go to a blind peer. Nothing of a room `skip` names is sent
  async addRoom(room) {
    if (this.closed || (await this.skip(room))) return
    this.rooms.add(room)
    room.once('close', () => this.rooms.delete(room))
    this.addAutobase(room.base)
    const target = room.base.wakeupCapability.key
    const add = (core) => this.addCore(core, { target, priority: BULK })
    add(room.blobs.core)
    room.on('blobs', add)
    // The keys cores: the wrapped copies of each message's secret, this device's and the
    // others' as they open, kept as history, since a member who was away reads with them
    const keep = (core) => this.addCore(core, { target, priority: HISTORY })
    if (room.keybox) room.keybox.allCores().forEach(keep)
    room.on('key-box', keep)
  }

  // Whether a key is one of the app's blind peers' (a connection to one never carries a big file,
  // 13.20)
  hasPeer(publicKey) {
    return this.keys.includes(IdEnc.normalize(publicKey))
  }

  // For each blind peer: whether this device replicates with it now, how many bytes of the
  // writers and files it was given it holds (from what it says it has of each core), and
  // when it last held all of them. Views are left out: they grow only once enough members
  // sign them, which says nothing about the blind peer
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
        // Blocks it holds from the start, as a share of the core's bytes (exact when all)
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

  // First when the worker quits, as the docs close it before the rooms, swarm and store
  async close() {
    if (this.closed) return
    this.closed = true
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

// A secure room (capacity-limited, erased when its call ends) says so on the Room, in the
// account's list entry (room.info) or in the room's own record, which a joiner reads
async function isSecure(room) {
  if (flagged(room) || flagged(room.info)) return true
  const record = await room.getRoomInfo()
  return flagged(record?.info)
}

function flagged(value) {
  return value?.secure === true || value?.ephemeral === true
}

// Blind peer keys as the CLI prints them (z32) or as hex, each once, as z32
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

// A bare key only: no pear:// link, which names an app and not a blind peer. The message
// never repeats what was pasted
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
