const { performance } = require('perf_hooks')

const CALL_LIMIT = 64
const OLDER_LIMIT = 16
const SETTLE = 15000
const KEY = /^[0-9a-f]{64}$/

let limit = CALL_LIMIT
let forced = false

function callLimit() {
  return limit
}

function setCallLimit(value, { force = false } = {}) {
  if (!Number.isInteger(value) || value < 2 || value > CALL_LIMIT) return false
  limit = value
  forced = force === true
  return true
}

function ignoresLimit() {
  return forced
}

class Seats {
  constructor() {
    this._seen = new Map()
    this._seated = new Set()
  }

  get seated() {
    return this._seated
  }

  has(key) {
    return this._seated.has(key)
  }

  seenAt(key) {
    return this._seen.has(key) ? this._seen.get(key) : null
  }

  update(keys, max, now = performance.now()) {
    const present = new Set(keys)
    for (const key of [...this._seen.keys()]) {
      if (!present.has(key)) this._seen.delete(key)
    }
    for (const key of [...this._seated]) {
      if (!present.has(key)) this._seated.delete(key)
    }
    for (const key of present) {
      if (!this._seen.has(key)) this._seen.set(key, now)
    }
    const waiting = [...present]
      .filter((key) => !this._seated.has(key))
      .sort((a, b) => this._seen.get(a) - this._seen.get(b) || (a < b ? -1 : 1))
    for (const key of waiting) {
      if (this._seated.size >= max) break
      this._seated.add(key)
    }
    return this._seated
  }
}

function verdict({ me, joinedAt, before, seats, said, max, now = Date.now() }) {
  if (!seats.has(me)) return 'leave'
  if (now - joinedAt > SETTLE) return 'stay'
  const referees = [...before].filter((key) => seats.has(key) && said.has(key)).sort()
  if (referees.length === 0) return 'stay'
  const list = said.get(referees[0]).filter((key) => key === me || seats.seenAt(key) !== null)
  if (list.includes(me)) return 'stay'
  return list.length >= max ? 'leave' : 'wait'
}

function seatsOf(value) {
  if (!Array.isArray(value) || value.length > CALL_LIMIT) return null
  if (!value.every((key) => typeof key === 'string' && KEY.test(key))) return null
  return value
}

function holdsOf(value, seats) {
  if (Number.isInteger(value) && value >= 2 && value <= CALL_LIMIT) return value
  return seats ? OLDER_LIMIT : null
}

module.exports = {
  CALL_LIMIT,
  OLDER_LIMIT,
  SETTLE,
  Seats,
  verdict,
  seatsOf,
  holdsOf,
  callLimit,
  setCallLimit,
  ignoresLimit
}
