const { performance } = require('perf_hooks')

const CHOICES = [60, 90, 120]
const MIN_SECS = 60
const MAX_SECS = 120
const MAX_ORDER = 32
const MAX_COUNT = 1000000
const MAX_ELAPSED = 6 * 60 * 60 * 1000
const WARN_MS = 20000
const GRACE = 4000
const BEAT = 10000
const ACTIONS = ['next', 'skip', 'pause', 'resume', 'stop']

function shuffle(seed, keys) {
  const out = [...keys].sort()
  const random = generator(hash(seed))
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

function hash(text) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

function generator(state) {
  let a = state
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function begin({ gen, seed, secs, keys }) {
  return {
    gen,
    seed,
    secs,
    order: shuffle(seed, keys),
    turn: 0,
    rev: 0,
    paused: false,
    elapsed: 0
  }
}

function finished(state) {
  return state.turn >= state.order.length
}

function currentOf(state) {
  return finished(state) ? null : state.order[state.turn]
}

function phaseOf(elapsed, secs) {
  const total = secs * 1000
  if (elapsed >= total) return 'over'
  return elapsed >= total - WARN_MS ? 'warn' : 'ok'
}

function compare(a, b) {
  if (a.gen !== b.gen) return a.gen - b.gen
  if (a.seed !== b.seed) return a.seed < b.seed ? 1 : -1
  if (a.turn !== b.turn) return a.turn - b.turn
  if (a.rev !== b.rev) return a.rev - b.rev
  const x = content(a)
  const y = content(b)
  if (x === y) return 0
  return x < y ? 1 : -1
}

function content(state) {
  return JSON.stringify([state.paused, state.secs, state.order])
}

function next(state) {
  if (finished(state)) return state
  return { ...state, turn: state.turn + 1, paused: false, elapsed: 0 }
}

function skip(state) {
  if (finished(state)) return state
  if (state.turn === state.order.length - 1) return next(state)
  const order = state.order.filter((_, i) => i !== state.turn)
  order.push(state.order[state.turn])
  return { ...state, order, rev: state.rev + 1, paused: false, elapsed: 0 }
}

function pause(state, elapsed) {
  if (finished(state) || state.paused) return state
  return { ...state, paused: true, rev: state.rev + 1, elapsed }
}

function resume(state) {
  if (finished(state) || !state.paused) return state
  return { ...state, paused: false, rev: state.rev + 1 }
}

function stop(state) {
  if (finished(state)) return state
  return { ...state, turn: state.order.length, paused: false, elapsed: 0 }
}

function join(state, key) {
  if (finished(state) || state.order.includes(key) || state.order.length >= MAX_ORDER) return state
  return { ...state, order: [...state.order, key], rev: state.rev + 1 }
}

function roundOf(value) {
  if (!value || typeof value !== 'object') return null
  const { gen, seed, secs, order, turn, rev, paused, elapsed } = value
  if (!count(gen) || !count(rev) || typeof paused !== 'boolean') return null
  if (typeof seed !== 'string' || !/^[0-9a-f]{8,32}$/.test(seed)) return null
  if (!Number.isInteger(secs) || secs < MIN_SECS || secs > MAX_SECS) return null
  if (!Array.isArray(order) || order.length === 0 || order.length > MAX_ORDER) return null
  if (!order.every((key) => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key))) return null
  if (new Set(order).size !== order.length) return null
  if (!Number.isInteger(turn) || turn < 0 || turn > order.length) return null
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > MAX_ELAPSED) return null
  return { gen, seed, secs, order: [...order], turn, rev, paused, elapsed: Math.round(elapsed) }
}

function count(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_COUNT
}

class Round {
  constructor({
    me,
    onSend,
    onChange,
    random,
    now = () => performance.now(),
    grace = GRACE,
    beat = BEAT
  }) {
    this.me = me
    this.onSend = onSend
    this.onChange = onChange
    this.random = random
    this.now = now
    this.grace = grace
    this.state = null
    this.mark = 0
    this.keys = new Set()
    this.gone = new Map()
    this.closed = false
    this.timer = null
    this.beat = setInterval(() => this._beat(), beat)
    this.beat.unref()
  }

  get view() {
    const state = this.state
    if (!state) return null
    return {
      ...state,
      elapsed: this._elapsed(),
      finished: finished(state),
      current: currentOf(state),
      warnMs: WARN_MS
    }
  }

  wire() {
    return this.state ? { ...this.state, elapsed: this._elapsed() } : null
  }

  start(secs, keys) {
    if (!Number.isInteger(secs) || secs < MIN_SECS || secs > MAX_SECS) {
      throw new Error('A turn lasts 1 to 2 minutes')
    }
    if (this.state && !finished(this.state)) throw new Error('A round is already on')
    const people = [this.me, ...keys.filter((key) => key !== this.me)].slice(0, MAX_ORDER)
    const gen = (this.state ? this.state.gen : 0) + 1
    this._set(begin({ gen, seed: this.random(), secs, keys: people }))
  }

  act(action) {
    if (!ACTIONS.includes(action)) throw new Error('Not something a round does')
    if (!this.state) throw new Error('There is no round')
    const state = this.state
    const changed = {
      next: () => next(state),
      skip: () => skip(state),
      pause: () => pause(state, this._elapsed()),
      resume: () => resume(state),
      stop: () => stop(state)
    }[action]()
    if (changed !== state) this._set(changed)
  }

  receive(wire) {
    const state = roundOf(wire)
    if (!state || (this.state && compare(state, this.state) <= 0)) return
    this._set(state)
  }

  roster(keys) {
    const before = this.keys
    this.keys = new Set(keys)
    for (const key of this.gone.keys()) if (this.keys.has(key)) this.gone.delete(key)
    for (const key of before) if (!this.keys.has(key)) this.gone.set(key, this.now())
    this._check()
  }

  close() {
    this.closed = true
    clearInterval(this.beat)
    clearTimeout(this.timer)
    this.state = null
    this.gone.clear()
  }

  _elapsed() {
    const state = this.state
    return state.paused
      ? state.elapsed
      : state.elapsed + Math.max(0, Math.round(this.now() - this.mark))
  }

  _set(state) {
    this.state = state
    this.mark = this.now()
    this.onChange(this.view)
    this.onSend(this.wire())
    this._check()
  }

  _beat() {
    if (this.state) this.onSend(this.wire())
  }

  _check() {
    clearTimeout(this.timer)
    const state = this.state
    if (!state || finished(state) || !this.keys.has(this.me)) return
    const joined = join(state, this.me)
    if (joined !== state) {
      this._set(joined)
      return
    }
    const speaker = currentOf(state)
    if (state.paused || this.keys.has(speaker)) return
    if (!this.gone.has(speaker)) this.gone.set(speaker, this.now())
    const left = this.gone.get(speaker) + this.grace - this.now()
    if (left <= 0) this._set(next(state))
    else {
      this.timer = setTimeout(() => this._check(), left)
      this.timer.unref()
    }
  }
}

module.exports = {
  Round,
  CHOICES,
  MIN_SECS,
  MAX_SECS,
  MAX_ORDER,
  WARN_MS,
  GRACE,
  ACTIONS,
  shuffle,
  hash,
  begin,
  finished,
  currentOf,
  phaseOf,
  compare,
  next,
  skip,
  pause,
  resume,
  stop,
  join,
  roundOf
}
