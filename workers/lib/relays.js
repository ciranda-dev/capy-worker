const { performance } = require('perf_hooks')
const IdEncoding = require('hypercore-id-encoding')

const MAX_RELAYS = 16
const LOCAL = new Set(['SUSPENDED', 'NODE_DESTROYED'])

class Relays {
  constructor({ now = () => performance.now(), random = Math.random } = {}) {
    this.keys = []
    this.now = now
    this.random = random
    this._ids = []
    this._health = new Map()
    this.through = this.through.bind(this)
  }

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
    if (!this._ids.includes(id)) return
    this._health.set(id, { up, at: this.now() })
  }

  _pick() {
    const up = []
    const untried = []
    let oldest = null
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

function idOf(key) {
  try {
    return IdEncoding.normalize(key)
  } catch {
    return null
  }
}

module.exports = { Relays, MAX_RELAYS }
