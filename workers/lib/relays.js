// Blind relays: always-on peers that forward an encrypted connection between two devices that
// can't hole-punch to each other (two randomizing NATs, a carrier-grade NAT), reading nothing of
// it, as the docs' "Relay connections through a blind relay". The keys are the app's: main
// sends package.json#capy.blindRelays and any --blind-relay-key over the pipe, old and new keys
// side by side. The swarm asks through(force, swarm) for every connection: a relay only once a
// direct one failed (force) or when this device's own NAT randomizes, as Hyperswarm does with a
// single key.
// the one picked is one that answers, learned from the stack's own work and no timer of
// ours. To go through a relay, HyperDHT first opens a connection of its own to it (lib/connect.js
// relayConnection, lib/server.js _relayConnection, with no options), which network.js sees and
// hands to watch(): it opening says the relay answers; it failing with an error code (the DHT
// couldn't find it, PEER_NOT_FOUND; it didn't answer, PEER_CONNECTION_FAILED; it dropped an open
// connection) says it doesn't. A relay killed under a running connection says nothing itself (its
// connection closes with no error once HyperDHT gives up on the stream), and the next dial to it
// fails and says it. Retrying is Hyperswarm's: it dials a peer again by itself after a connection
// closes or fails (lib/retry-timer.js: about 1 s for a proven peer, then 5 and 15 s; after four
// failures in a row only 10 minutes later, which a call doesn't wait for: discovery.js), and each
// of those dials asks through() again, so a connection that dropped with its relay goes through
// another one at the next attempt, and a relay that failed is tried again at the swarm's own pace
// once every other relay failed too. The pick: at random among the relays whose last connection
// opened, else among the ones not tried yet, else the one that failed longest ago (a relay that may
// be back beats none). A connection this device stopped (its DHT suspended or closing) says nothing
const IdEncoding = require('hypercore-id-encoding')

const MAX_RELAYS = 16
// This device's DHT stopped (suspended, or closing): a dial that ends so says nothing of the relay
const LOCAL = new Set(['SUSPENDED', 'NODE_DESTROYED'])

class Relays {
  constructor({ now = Date.now, random = Math.random } = {}) {
    this.keys = []
    this.now = now
    this.random = random
    this._ids = [] // each key's id (z32), in the same order
    this._health = new Map() // id -> { up, at }: what its last connection that said anything said
    this.through = this.through.bind(this)
  }

  // Valid keys only (hex or z32), at most MAX_RELAYS, without repeats. A relay that stays keeps
  // what its connections said
  setKeys(keys = []) {
    const seen = new Set()
    const next = []
    for (const key of Array.isArray(keys) ? keys : []) {
      const id = idOf(key)
      if (id === null || seen.has(id) || next.length >= MAX_RELAYS) continue
      seen.add(id)
      next.push(IdEncoding.decode(key))
    }
    this.keys = next
    this._ids = [...seen]
    for (const id of this._health.keys()) {
      if (!seen.has(id)) this._health.delete(id)
    }
    return this.keys.length
  }

  through(force, swarm) {
    if (this.keys.length === 0) return null
    if (!force && !swarm?.dht?.randomized) return null
    return this._pick()
  }

  // A connection HyperDHT opened to a relay to go through it. Listens only: the socket is
  // HyperDHT's, and so is everything it does
  watch(key, socket) {
    const id = idOf(key)
    if (id === null || !this._ids.includes(id)) return
    let code = null
    socket.on('error', (err) => {
      if (typeof err?.code === 'string') code = err.code
    })
    socket.once('open', () => this._said(id, true))
    socket.once('close', () => {
      if (code !== null && !LOCAL.has(code)) this._said(id, false)
    })
  }

  _said(id, up) {
    if (!this._ids.includes(id)) return // its key left the list meanwhile
    this._health.set(id, { up, at: this.now() })
  }

  // At random among the relays whose last connection opened; else among the ones not tried yet;
  // else the one that failed longest ago
  _pick() {
    const up = []
    const untried = []
    let oldest = null // { at, key } of the relay that failed longest ago
    for (let i = 0; i < this.keys.length; i++) {
      const key = this.keys[i]
      const health = this._health.get(this._ids[i])
      if (health === undefined) untried.push(key)
      else if (health.up) up.push(key)
      else if (oldest === null || health.at < oldest.at) oldest = { at: health.at, key }
    }
    const from = up.length > 0 ? up : untried
    if (from.length > 0) return from[Math.floor(this.random() * from.length)]
    return oldest.key
  }
}

// A key's id (z32), or null for one that isn't a key (hex or z32 text, or 32 bytes)
function idOf(key) {
  try {
    return IdEncoding.normalize(key)
  } catch {
    return null
  }
}

module.exports = { Relays, MAX_RELAYS }
