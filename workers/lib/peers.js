// The devices of the people in your rooms, kept connected. A room finds its members by
// its topic, and Hyperswarm looks a topic up when it's joined and then every 10 minutes
// (discovery.js looks again in the first minute), so after a restart, or a connection that
// dropped between two calls, a call could start before the other device was found again, or on
// a relay while a direct path was still being looked for. This keeps a short list of the
// member devices each room met, and asks the swarm to stay connected to them with the Pear
// docs' Hyperswarm `swarm.joinPeer(noisePublicKey)`: "Hyperswarm starts connecting, and keeps
// reconnecting", without a topic lookup; `swarm.leavePeer(noisePublicKey)` stops it
// (docs.pears.com/p2p/reference/building-blocks/hyperswarm, #swarmjoinpeernoisepublickey and
// #swarmleavepeernoisepublickey). Keeps reconnecting four times in a row, then 10 minutes later
// (a call looks its room up again meanwhile for whoever in it has no link here,
// discovery.js Missing).
//
// Only one side of each pair dials: the one Hyperswarm expects to initiate between the two keys
// (the larger one; hyperswarm/index.js _handleServerConnection keeps an initiator's connection
// over the other's in a tie). When both sides joined each other, every dropped connection was
// dialed again from both ends at once, and Hyperswarm replaces an established connection with a
// newer one from the same peer ("the other client must have lost that connection"), so the two
// dials kept closing each other's connection: found by the call e2e, whose worker fell behind.
// The other side still finds this one by the room's topic, as before, and this one dials it.
//
// It changes nothing of who may connect or what they're told: a device joined here is only
// dialed, and the room's presence checks it as it checks every connection (its key, who it is,
// bans and blocks). A device goes in only once presence saw it prove the room's key and who it
// is ('member', presence.js), so a key in the list is a member's device that was really here.
// Secure rooms are never in it: they run on their own network, connected by key as their
// own rules say (account-call-state.js leaves them out). The list is light: the PER_ROOM devices
// seen most recently in each room, MAX in all, none unseen for MAX_AGE. It is kept on this device,
// a file per identity (main.js's known-peers folder, which a log out and erase removes), so a
// restart dials them at once; nothing of it is sent.
//
// One key per person in a room: the swarm's key is made anew at each start of the app
// (main.js gives Hyperswarm none), so a device that restarted is there under a new key and its
// old ones name nobody. Kept, they were dialed at every start: the phone's file held eight keys
// of one person's device from its last eight starts, and the dials to the dead ones took the
// swarm's three connection attempts at a time (Hyperswarm dials joined peers first), so the
// device itself, found by the room's topic, waited behind them: two phones whose apps restarted
// within a minute took ~4 minutes to meet again, where a first start took 13 s (2026-10-25). A
// person's newest key takes the place of their older ones; two devices of one person in the
// same room keep only the last one seen, the other found by the topic as before.
//
// The devices joined here take room from the ones a room's topic finds. Hyperswarm dials a
// topic's peers only while factor × its connections < maxPeers, the factor 4 once four peers or
// more are joined (hyperswarm 4.17.0, "make explicit peers yield more capacity": index.js
// _withinMaxPeers), and connections it accepts are never capped. With its default maxPeers of 64, a
// device that joined four member devices stopped dialing anyone a topic found once it held 16
// connections: two such devices, in a bigger room or a bigger call, never dialed each other and so
// never met. So the app's swarm is made with SWARM_MAX_PEERS, Hyperswarm's documented `maxPeers`
// (docs.pears.com/p2p/reference/building-blocks/hyperswarm, the constructor), four times TOPIC_PEERS:
// topic dials go on until TOPIC_PEERS connections, as they would with no device joined here.
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const { CALL_LIMIT } = require('./seats')

const PER_ROOM = 8 // devices kept per room, the most recently seen
const MAX = 32 // devices joined at most, all rooms together
// Connections a device keeps dialing topic peers up to: Hyperswarm's own default maxPeers, and as
// many people as a call takes (seats.js), each a link of the call's full mesh
const TOPIC_PEERS = Math.max(64, CALL_LIMIT)
const EXPLICIT_FACTOR = 4 // Hyperswarm's, with four joined peers or more (MAX is more)
const SWARM_MAX_PEERS = EXPLICIT_FACTOR * TOPIC_PEERS
const MAX_AGE = 14 * 24 * 60 * 60 * 1000 // ms: one not seen for this long is let go
const SAVE_AFTER = 1000 // ms: changes that come together are written once
const HEX = /^[0-9a-f]{64}$/
const ROOM = /^[0-9a-zA-Z_-]{1,128}$/

class KnownPeers {
  constructor(
    swarm,
    { file = null, perRoom = PER_ROOM, max = MAX, maxAge = MAX_AGE, now = Date.now } = {}
  ) {
    this.swarm = swarm
    this.file = file
    this.perRoom = perRoom
    this.max = max
    this.maxAge = maxAge
    this.now = now
    this.rooms = new Map() // room id -> Map(device hex -> { who, at })
    this.open = new Set() // rooms open now: only their devices are joined
    this.joined = new Set() // device hex the swarm was asked to stay connected to
    this.saving = null
    this.timer = null
    this.closed = false
  }

  // What the file kept: the devices of each room, checked, the old ones let go
  async load() {
    if (!this.file) return
    let saved = null
    try {
      saved = JSON.parse(await fs.promises.readFile(this.file, 'utf8'))
    } catch {
      return // none yet, or not one
    }
    const rooms = saved && typeof saved.rooms === 'object' && saved.rooms ? saved.rooms : {}
    for (const [roomId, list] of Object.entries(rooms)) {
      if (!ROOM.test(roomId) || !Array.isArray(list)) continue
      for (const entry of list) {
        if (!entry || !HEX.test(entry.device) || !HEX.test(entry.who)) continue
        if (!Number.isSafeInteger(entry.at)) continue
        this._put(roomId, entry.device, entry.who, entry.at)
      }
    }
    this._prune()
    this._sync()
  }

  // A room is open: its devices are dialed and kept connected
  openRoom(roomId) {
    if (this.closed) return
    this.open.add(roomId)
    this._sync()
  }

  // A member's device of an open room proved who it is (presence's 'member'): device is the
  // connection's remote public key, who the identity as hex
  seen(roomId, device, who) {
    if (this.closed || !b4a.isBuffer(device) || !HEX.test(who)) return
    const hex = b4a.toString(device, 'hex')
    if (b4a.equals(device, this.swarm.keyPair.publicKey)) return // this one
    this._put(roomId, hex, who, this.now())
    this._prune()
    this._sync()
    this._save()
  }

  // The room's devices of the people `keep(who)` says no to go: kept out of the room,
  // blocked, or no longer its members
  keepOnly(roomId, keep) {
    const devices = this.rooms.get(roomId)
    if (!devices) return
    let changed = false
    for (const [hex, { who }] of devices) {
      if (keep(who)) continue
      devices.delete(hex)
      changed = true
    }
    if (!changed) return
    this._sync()
    this._save()
  }

  // A room left, erased or closed for good: its devices go from the list
  dropRoom(roomId) {
    this.open.delete(roomId)
    if (!this.rooms.delete(roomId)) {
      this._sync()
      return
    }
    this._sync()
    this._save()
  }

  // Closing (a log out, the app quitting): every device joined is let go, and the list is written
  async close() {
    if (this.closed) return
    this.closed = true
    this.open.clear()
    this._sync()
    clearTimeout(this.timer)
    this.timer = null
    await this.saving
    await this._write()
  }

  // The devices to stay connected to: in each open room the most recently seen PER_ROOM, and of
  // those the ones this side dials (initiates), the most recent MAX in all
  wanted() {
    const all = new Map() // hex -> at
    for (const roomId of this.open) {
      const devices = this.rooms.get(roomId)
      if (!devices) continue
      for (const [hex, { at }] of devices) {
        if (this.initiates(hex)) all.set(hex, Math.max(at, all.get(hex) ?? 0))
      }
    }
    return new Set(
      [...all.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, this.max)
        .map(([hex]) => hex)
    )
  }

  // Whether this side is the one that dials that device: its own key is the larger
  initiates(hex) {
    return b4a.compare(this.swarm.keyPair.publicKey, b4a.from(hex, 'hex')) > 0
  }

  _put(roomId, hex, who, at) {
    let devices = this.rooms.get(roomId)
    if (!devices) this.rooms.set(roomId, (devices = new Map()))
    // The newest key of a person in a room, the one their app has now (above)
    for (const [other, entry] of devices) {
      if (other === hex || entry.who !== who) continue
      if (entry.at > at) return
      devices.delete(other)
    }
    const before = devices.get(hex)
    if (!before || at >= before.at) devices.set(hex, { who, at })
  }

  // The old ones go, and each room keeps its most recent PER_ROOM
  _prune() {
    const now = this.now()
    for (const [roomId, devices] of this.rooms) {
      const kept = [...devices.entries()]
        .filter(([, { at }]) => now - at < this.maxAge)
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, this.perRoom)
      if (kept.length === 0) this.rooms.delete(roomId)
      else this.rooms.set(roomId, new Map(kept))
    }
  }

  _sync() {
    const wanted = this.closed ? new Set() : this.wanted()
    for (const hex of this.joined) {
      if (wanted.has(hex)) continue
      this.joined.delete(hex)
      this.swarm.leavePeer(b4a.from(hex, 'hex'))
    }
    for (const hex of wanted) {
      if (this.joined.has(hex)) continue
      this.joined.add(hex)
      this.swarm.joinPeer(b4a.from(hex, 'hex'))
    }
  }

  _save() {
    if (!this.file || this.timer || this.closed) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.saving = this._write()
    }, SAVE_AFTER)
    this.timer.unref()
  }

  async _write() {
    if (!this.file) return
    const rooms = {}
    for (const [roomId, devices] of this.rooms) {
      rooms[roomId] = [...devices].map(([device, { who, at }]) => ({ device, who, at }))
    }
    try {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true })
      const temp = this.file + '.tmp'
      await fs.promises.writeFile(temp, JSON.stringify({ rooms }), { mode: 0o600 })
      await fs.promises.rename(temp, this.file)
    } catch {
      // a folder taken away (an erase going on): the next change writes it again
    }
  }
}

module.exports = { KnownPeers, PER_ROOM, MAX, MAX_AGE, TOPIC_PEERS, SWARM_MAX_PEERS }
