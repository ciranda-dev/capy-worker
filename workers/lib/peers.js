const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const { CALL_LIMIT } = require('./seats')

const PER_ROOM = 8
const MAX = 32
const TOPIC_PEERS = Math.max(64, CALL_LIMIT)
const EXPLICIT_FACTOR = 4
const SWARM_MAX_PEERS = EXPLICIT_FACTOR * TOPIC_PEERS
const MAX_AGE = 14 * 24 * 60 * 60 * 1000
const SAVE_AFTER = 1000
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
    this.rooms = new Map()
    this.open = new Set()
    this.joined = new Set()
    this.saving = null
    this.timer = null
    this.closed = false
  }

  async load() {
    if (!this.file) return
    let saved = null
    try {
      saved = JSON.parse(await fs.promises.readFile(this.file, 'utf8'))
    } catch {
      return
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

  openRoom(roomId) {
    if (this.closed) return
    this.open.add(roomId)
    this._sync()
  }

  seen(roomId, device, who) {
    if (this.closed || !b4a.isBuffer(device) || !HEX.test(who)) return
    const hex = b4a.toString(device, 'hex')
    if (b4a.equals(device, this.swarm.keyPair.publicKey)) return
    this._put(roomId, hex, who, this.now())
    this._prune()
    this._sync()
    this._save()
  }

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

  dropRoom(roomId) {
    this.open.delete(roomId)
    if (!this.rooms.delete(roomId)) {
      this._sync()
      return
    }
    this._sync()
    this._save()
  }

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

  wanted() {
    const all = new Map()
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

  initiates(hex) {
    return b4a.compare(this.swarm.keyPair.publicKey, b4a.from(hex, 'hex')) > 0
  }

  _put(roomId, hex, who, at) {
    let devices = this.rooms.get(roomId)
    if (!devices) this.rooms.set(roomId, (devices = new Map()))
    for (const [other, entry] of devices) {
      if (other === hex || entry.who !== who) continue
      if (entry.at > at) return
      devices.delete(other)
    }
    const before = devices.get(hex)
    if (!before || at >= before.at) devices.set(hex, { who, at })
  }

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
    } catch {}
  }
}

module.exports = { KnownPeers, PER_ROOM, MAX, MAX_AGE, TOPIC_PEERS, SWARM_MAX_PEERS }
