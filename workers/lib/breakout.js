// Breakout rooms: anyone in the call splits it into small groups for a few minutes, and
// a timer brings everyone back at once. Nobody hosts it and nobody chooses who goes where: the
// split carries a seed, and every device draws the same groups from it (the keys sorted, shuffled
// with the seed as the round does, then dealt out one by one), by the number of groups or
// by their size. Anyone ends the break early, anyone moves to another group, and anyone sends a
// line to every group at once. Like the round it lives only in the call's presence, never in the
// room's log, and goes with the call; states are merged by one total order (`compare`), so two
// splits started at once settle on the same one everywhere, with no clock compared.
//
// A state is { gen, seed, mode, n, secs, keys, ended, elapsed }:
//   gen     which break of the call it is; a new one is the one after the latest this device knows
//   seed    drawn by whoever splits the call; two splits at once have the same gen, and the smaller
//           seed wins
//   mode    'count': n groups; 'size': groups of n people (as many as fill up, at least n each)
//   secs    how long the break lasts
//   keys    who was in the call when it was split (sorted identity keys): the people drawn
//   ended   the break is over, by its timer or because someone ended it
//   elapsed ms the break has run for, as the sender saw it (each device counts on from arrival)
// A state outranks another when its gen is higher, then its seed smaller, then it has ended, and
// last its content smaller as a string.
//
// Where each person is goes with their own call state in presence (`{ id, group }`, the seed of
// the break and a group's index): the group drawn for them until they move. Each device says only
// its own, so two people moving at once never clash. Someone who wasn't drawn (they came in later)
// goes to the smallest group their device sees; an app from before breakouts says nothing, and
// every device puts it in the group drawn for it, or, if it came in later, in the one its key and
// the seed pick. Audio and video then go only between people of the same group (presence.js).
const { shuffle, hash } = require('./round')
const { TEXT } = require('./limits') // every limit's number, in one place

const MODES = ['count', 'size']
const MIN_GROUPS = 2
const MAX_GROUPS = 8
const MIN_SIZE = 2
const MAX_SIZE = 8
const MIN_SECS = 60
const MAX_SECS = 60 * 60
const CHOICES = [120, 300, 600, 900] // seconds, as the call offers them
const MAX_PEOPLE = 32 // drawn into a break
const MAX_COUNT = 1000000 // gen
const MAX_ELAPSED = 6 * 60 * 60 * 1000 // ms: a longer break is a broken message
const WARN_MS = 60000 // the timer turns amber with this much left
const BEAT = 10000 // ms between a device repeating its state, to heal a message that was lost
const MAX_LINE = TEXT.breakoutLine.max // characters of a line to every group

// How many groups a split makes of `people`: n of them, or as many groups of n as fill up
function countOf(mode, n, people) {
  if (mode === 'count') return Math.min(n, people)
  return Math.max(1, Math.floor(people / n))
}

function begin({ gen, seed, mode, n, secs, keys }) {
  return { gen, seed, mode, n, secs, keys: [...new Set(keys)].sort(), ended: false, elapsed: 0 }
}

// The groups drawn: [[identity key, …], …], the same on every device
function groupsOf(state) {
  const count = countOf(state.mode, state.n, state.keys.length)
  const groups = Array.from({ length: count }, () => [])
  shuffle(state.seed, state.keys).forEach((key, i) => groups[i % count].push(key))
  return groups
}

// Positive when `a` outranks `b`, negative when `b` outranks `a`, 0 when they're the same state
function compare(a, b) {
  if (a.gen !== b.gen) return a.gen - b.gen
  if (a.seed !== b.seed) return a.seed < b.seed ? 1 : -1
  if (a.ended !== b.ended) return a.ended ? 1 : -1
  const x = JSON.stringify([a.mode, a.n, a.secs, a.keys])
  const y = JSON.stringify([b.mode, b.n, b.secs, b.keys])
  if (x === y) return 0
  return x < y ? 1 : -1
}

// What a peer sent, as a state, or null if it isn't one. Any peer may run a modified app
function breakoutOf(value) {
  if (!value || typeof value !== 'object') return null
  const { gen, seed, mode, n, secs, keys, ended, elapsed } = value
  if (!Number.isInteger(gen) || gen < 0 || gen > MAX_COUNT) return null
  if (typeof seed !== 'string' || !/^[0-9a-f]{8,32}$/.test(seed)) return null
  if (!MODES.includes(mode) || !sized(mode, n)) return null
  if (!Number.isInteger(secs) || secs < MIN_SECS || secs > MAX_SECS) return null
  if (!Array.isArray(keys) || keys.length < 2 || keys.length > MAX_PEOPLE) return null
  if (!keys.every((key) => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key))) return null
  if (new Set(keys).size !== keys.length) return null
  if (countOf(mode, n, keys.length) < MIN_GROUPS) return null
  if (typeof ended !== 'boolean') return null
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > MAX_ELAPSED) return null
  return { gen, seed, mode, n, secs, keys: [...keys].sort(), ended, elapsed: Math.round(elapsed) }
}

// n groups, or groups of n people
function sized(mode, n) {
  const [min, max] = mode === 'count' ? [MIN_GROUPS, MAX_GROUPS] : [MIN_SIZE, MAX_SIZE]
  return Number.isInteger(n) && n >= min && n <= max
}

// The group a person's own call state says they are in: { id, group }, or null
function saidOf(value) {
  if (!value || typeof value !== 'object') return null
  const { id, group } = value
  if (typeof id !== 'string' || !/^[0-9a-f]{8,32}$/.test(id)) return null
  if (!Number.isInteger(group) || group < 0 || group >= MAX_GROUPS) return null
  return { id, group }
}

// A line to every group, as it goes: one line of 1 to MAX_LINE characters, or null
function lineOf(text) {
  if (typeof text !== 'string') return null
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > 0 && line.length <= MAX_LINE ? line : null
}

// This device's copy of the call's break. `onSend(wire)` hands a state to everyone in the call;
// `onChange(view)` hands the view the new state (null: no break); `onGroup(said)` says which group
// this device's person is in ({ id, group }, or null), for its call state in presence. `roster`
// says who else is in the call and what their devices say of their group
class Breakout {
  constructor({ me, onSend, onChange, onGroup, random, now = Date.now, beat = BEAT }) {
    this.me = me
    this.onSend = onSend
    this.onChange = onChange
    this.onGroup = onGroup
    this.random = random
    this.now = now
    this.state = null
    this.mark = 0 // when `state.elapsed` was true, on this device's clock
    this.groups = [] // the draw of the state
    this.mine = null // the group this device's person is in, while a break is on
    this.said = new Map() // identity key -> { id, group } | null: the others in the call
    this.told = 'null' // what onGroup last said
    this.timer = null
    this.beat = setInterval(() => this._beat(), beat)
    this.beat.unref() // a break never keeps the worker alive
  }

  // Whether a break is on now
  get on() {
    return this.state !== null && !this.state.ended
  }

  // How many groups the break has
  get count() {
    return this.groups.length
  }

  // The group a person is in now, or null when no break is on
  groupOf(key) {
    if (!this.on) return null
    if (key === this.me) return this.mine
    const said = this.said.get(key)
    if (said && said.id === this.state.seed && said.group < this.count) return said.group
    const drawn = this.groups.findIndex((group) => group.includes(key))
    return drawn >= 0 ? drawn : hash(this.state.seed + key) % this.count
  }

  // Whether this device's person and this one hear each other: always, but in a break only
  // within the same group
  hears(key) {
    return !this.on || this.groupOf(key) === this.mine
  }

  // The state as the view draws it, or null. `groups` lists the people in the call now, group by
  // group, in the order they were drawn
  get view() {
    const state = this.state
    if (!state) return null
    const base = {
      gen: state.gen,
      seed: state.seed,
      mode: state.mode,
      n: state.n,
      secs: state.secs,
      ended: state.ended,
      elapsed: this._elapsed(),
      count: this.count,
      warnMs: WARN_MS // when the timer turns amber, so the view has no copy of it
    }
    if (state.ended) return { ...base, groups: [], mine: null }
    const drawn = shuffle(state.seed, state.keys)
    const rank = (key) => (drawn.includes(key) ? drawn.indexOf(key) : MAX_PEOPLE)
    const groups = this.groups.map(() => [])
    for (const key of [this.me, ...this.said.keys()]) groups[this.groupOf(key)].push(key)
    for (const group of groups) group.sort((a, b) => rank(a) - rank(b) || (a > b) - (a < b))
    return { ...base, groups, mine: this.mine }
  }

  // The state as a message to the people in the call, or null
  wire() {
    return this.state ? { ...this.state, elapsed: this._elapsed() } : null
  }

  // Splits the call: `n` groups (mode 'count') or groups of `n` (mode 'size'), for `secs`
  // seconds, of this device's person and `keys`, the others in the call. One break at a time
  start({ mode, n, secs } = {}, keys = []) {
    if (!MODES.includes(mode)) throw new Error('Split by the number of groups or by their size')
    if (!sized(mode, n)) {
      throw new Error(mode === 'count' ? 'A break has 2 to 8 groups' : 'A group has 2 to 8 people')
    }
    if (!Number.isInteger(secs) || secs < MIN_SECS || secs > MAX_SECS) {
      throw new Error('A break lasts 1 to 60 minutes')
    }
    if (this.on) throw new Error('A break is already on')
    const people = [...new Set([this.me, ...keys])].slice(0, MAX_PEOPLE)
    if (countOf(mode, n, people.length) < MIN_GROUPS) {
      throw new Error('Not enough people in the call for that')
    }
    const gen = (this.state ? this.state.gen : 0) + 1
    this._set(begin({ gen, seed: this.random(), mode, n, secs, keys: people }))
  }

  // Anyone brings everyone back, before the timer does
  end() {
    if (!this.on) throw new Error('There is no break')
    this._set({ ...this.state, ended: true, elapsed: this._elapsed() })
  }

  // This device's person goes to another group
  move(group) {
    if (!this.on) throw new Error('There is no break')
    if (!Number.isInteger(group) || group < 0 || group >= this.count) {
      throw new Error('There is no such group')
    }
    if (group === this.mine) return
    this.mine = group
    this._tell()
    this.onChange(this.view)
  }

  // A state from someone in the call; the best one is kept
  receive(wire) {
    const state = breakoutOf(wire)
    if (!state || (this.state && compare(state, this.state) <= 0)) return
    this._set(state)
  }

  // Who else is in the call now: Map identity key -> what their device says of their group
  roster(people) {
    const said = new Map()
    for (const [key, value] of people) if (key !== this.me) said.set(key, saidOf(value))
    const before = JSON.stringify([...this.said].sort())
    this.said = said
    if (this.state && JSON.stringify([...said].sort()) !== before) this.onChange(this.view)
  }

  // This device left the call
  close() {
    clearInterval(this.beat)
    clearTimeout(this.timer)
    this.state = null
    this.mine = null
  }

  _elapsed() {
    const state = this.state
    return state.ended ? state.elapsed : state.elapsed + Math.max(0, this.now() - this.mark)
  }

  // A new state, from here or from someone else's: placed, shown, said to the others and timed
  _set(state) {
    const fresh = !this.state || this.state.gen !== state.gen || this.state.seed !== state.seed
    this.state = state
    this.mark = this.now()
    if (fresh) this.groups = groupsOf(state)
    if (state.ended) this.mine = null
    else if (fresh) this.mine = this._place()
    this._tell()
    this.onChange(this.view)
    this.onSend(this.wire())
    this._check()
  }

  // Where this device's person goes in a new break: the group drawn for them, or, if they came in
  // after it was split, the smallest group (the first of them)
  _place() {
    const drawn = this.groups.findIndex((group) => group.includes(this.me))
    if (drawn >= 0) return drawn
    const sizes = this.groups.map(() => 0)
    for (const key of this.said.keys()) sizes[this.groupOf(key)]++
    return sizes.indexOf(Math.min(...sizes))
  }

  // Says this device's group to the others, when it changed
  _tell() {
    const said = this.on ? { id: this.state.seed, group: this.mine } : null
    const text = JSON.stringify(said)
    if (text === this.told) return
    this.told = text
    this.onGroup(said)
  }

  _beat() {
    if (this.state) this.onSend(this.wire())
  }

  // The timer: once the time is up, every device ends the break by itself
  _check() {
    clearTimeout(this.timer)
    if (!this.on) return
    const left = this.state.secs * 1000 - this._elapsed()
    if (left <= 0) {
      this._set({ ...this.state, ended: true, elapsed: this.state.secs * 1000 })
      return
    }
    this.timer = setTimeout(() => this._check(), left)
    this.timer.unref()
  }
}

module.exports = {
  Breakout,
  MODES,
  CHOICES,
  MIN_GROUPS,
  MAX_GROUPS,
  MIN_SIZE,
  MAX_SIZE,
  MIN_SECS,
  MAX_SECS,
  MAX_PEOPLE,
  MAX_LINE,
  WARN_MS,
  countOf,
  begin,
  groupsOf,
  compare,
  breakoutOf,
  saidOf,
  lineOf
}
