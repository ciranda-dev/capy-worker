// A round with a timer per person: everyone in the call speaks in turn, each for a time
// they chose before it started (1 to 2 minutes), in an order drawn at random. Nobody hosts it:
// every device in the call keeps the same small state, any of them presses Next, Skip, pause or
// End, and the states are merged by a rule all of them apply the same way (`compare`), so they
// converge on one order and one speaker without a server, a leader or comparing clocks.
// It lives only in the call's presence (never in the room's log) and goes when the call does.
//
// A state is { gen, seed, secs, order, turn, rev, paused, elapsed }:
//   gen     which round of the call it is; a new round is the one after the latest this device
//           knows, so it replaces the ones before it
//   seed    drawn by whoever starts it; the order is `shuffle(seed, keys)`. Two rounds started at
//           once have the same gen: the smaller seed wins (a draw, no clock)
//   secs    each person's time, 60 to 120
//   order   identity keys, in the order they speak (people who join later are added at the end)
//   turn    whose turn it is, an index in `order`; `order.length` means the round is over
//   rev     changes inside a turn (a pause, a skip, a person added)
//   paused  the timer is stopped
//   elapsed ms the turn has run for, as the sender saw it (clocks are never compared: each
//           device counts on from when the state reached it)
// A state outranks another when its gen is higher, then its seed smaller, then its turn higher,
// then its rev higher, and last its content smaller as a string, so the order is a total one and
// "the best state so far" is the same on every device whatever order the messages came in.
const CHOICES = [60, 90, 120] // seconds a person gets, as the call offers them
const MIN_SECS = 60
const MAX_SECS = 120
const MAX_ORDER = 32 // people in a round
const MAX_COUNT = 1000000 // gen and rev
const MAX_ELAPSED = 6 * 60 * 60 * 1000 // ms: a longer turn is a broken message
const WARN_MS = 20000 // the timer turns amber with this much left
const GRACE = 4000 // ms the speaker may be gone from the call before their turn is passed
const BEAT = 10000 // ms between a device repeating its state, to heal a message that was lost
const ACTIONS = ['next', 'skip', 'pause', 'resume', 'stop']

// The same shuffle on every device: keys sorted, then Fisher-Yates with a generator seeded from
// the seed's text
function shuffle(seed, keys) {
  const out = [...keys].sort()
  const random = generator(hash(seed))
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

// FNV-1a over the text, 32 bits
function hash(text) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

// mulberry32: a number in [0, 1) each call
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

// Whose turn it is, or null once the round is over
function currentOf(state) {
  return finished(state) ? null : state.order[state.turn]
}

// 'ok', then 'warn' (amber) with WARN_MS left, then 'over' (red) once the time is up
function phaseOf(elapsed, secs) {
  const total = secs * 1000
  if (elapsed >= total) return 'over'
  return elapsed >= total - WARN_MS ? 'warn' : 'ok'
}

// Positive when `a` outranks `b`, negative when `b` outranks `a`, 0 when they're the same state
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

// The transitions: each returns a new state (or the same one when there's nothing to do)

// Done: on to the next person, with the timer running from zero
function next(state) {
  if (finished(state)) return state
  return { ...state, turn: state.turn + 1, paused: false, elapsed: 0 }
}

// Passed over: the speaker comes back at the end of the order (the last one skipped is done)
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

// The round ends for everyone
function stop(state) {
  if (finished(state)) return state
  return { ...state, turn: state.order.length, paused: false, elapsed: 0 }
}

// Someone came into the call after it began: they speak last
function join(state, key) {
  if (finished(state) || state.order.includes(key) || state.order.length >= MAX_ORDER) return state
  return { ...state, order: [...state.order, key], rev: state.rev + 1 }
}

// What a peer sent, as a state, or null if it isn't one. Any peer may run a modified app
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

// This device's copy of the call's round. `onSend(wire)` hands a state to the other people in
// the call; `onChange(view)` hands the view the new state (null: no round). Both are called
// again for every change, whoever made it. `roster(keys)` says who is in the call, this device's
// person included; the round passes over a speaker who stays out of it for GRACE ms, and adds
// this device's person at the end if they came in after it began.
class Round {
  constructor({ me, onSend, onChange, random, now = Date.now, grace = GRACE, beat = BEAT }) {
    this.me = me
    this.onSend = onSend
    this.onChange = onChange
    this.random = random
    this.now = now
    this.grace = grace
    this.state = null
    this.mark = 0 // when `state.elapsed` was true, on this device's clock
    this.keys = new Set() // who is in the call
    this.gone = new Map() // identity key -> when this device saw the speaker had left
    this.closed = false
    this.timer = null
    this.beat = setInterval(() => this._beat(), beat)
    this.beat.unref() // a round never keeps the worker alive
  }

  // The state as the view draws it, or null
  get view() {
    const state = this.state
    if (!state) return null
    return {
      ...state,
      elapsed: this._elapsed(),
      finished: finished(state),
      current: currentOf(state),
      warnMs: WARN_MS // when the timer turns amber, so the view has no copy of it
    }
  }

  // The state as a message to the people in the call, or null
  wire() {
    return this.state ? { ...this.state, elapsed: this._elapsed() } : null
  }

  // Starts a round of `secs` seconds each for `keys` (this device's person always one of them).
  // There is one at a time: a round that isn't over has to end first
  start(secs, keys) {
    if (!Number.isInteger(secs) || secs < MIN_SECS || secs > MAX_SECS) {
      throw new Error('A turn lasts 1 to 2 minutes')
    }
    if (this.state && !finished(this.state)) throw new Error('A round is already on')
    const people = [this.me, ...keys.filter((key) => key !== this.me)].slice(0, MAX_ORDER)
    const gen = (this.state ? this.state.gen : 0) + 1
    this._set(begin({ gen, seed: this.random(), secs, keys: people }))
  }

  // Anyone presses Next, Skip, pause, resume or End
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

  // A state from someone in the call; the best one is kept
  receive(wire) {
    const state = roundOf(wire)
    if (!state || (this.state && compare(state, this.state) <= 0)) return
    this._set(state)
  }

  // Who is in the call now (this device's person too)
  roster(keys) {
    const before = this.keys
    this.keys = new Set(keys)
    for (const key of this.gone.keys()) if (this.keys.has(key)) this.gone.delete(key)
    for (const key of before) if (!this.keys.has(key)) this.gone.set(key, this.now())
    this._check()
  }

  // This device left the call
  close() {
    this.closed = true
    clearInterval(this.beat)
    clearTimeout(this.timer)
    this.state = null
    this.gone.clear()
  }

  _elapsed() {
    const state = this.state
    return state.paused ? state.elapsed : state.elapsed + Math.max(0, this.now() - this.mark)
  }

  // A new state, from here or from someone else's: shown, said to the others and looked at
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

  // Passes over a speaker who has left, and puts this device's person in a round that began
  // before they joined
  _check() {
    clearTimeout(this.timer)
    const state = this.state
    if (!state || finished(state) || !this.keys.has(this.me)) return
    // A round already of MAX_ORDER people has no place left: join gives the same state back, and
    // setting it again would come back here forever (a stack overflow that took the worker down)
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
