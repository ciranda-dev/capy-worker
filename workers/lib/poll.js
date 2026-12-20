const { performance } = require('perf_hooks')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')

const KINDS = ['poll', 'poker', 'fist']
const DECKS = {
  poker: ['0', '1', '2', '3', '5', '8', '13', '21', '?', '☕'],
  fist: ['0', '1', '2', '3', '4', '5']
}
const { TEXT, COUNT } = require('./limits')

const MIN_OPTIONS = COUNT.pollOptionsMin
const MAX_OPTIONS = COUNT.pollOptionsMax
const MAX_QUESTION = TEXT.pollQuestion.max
const MAX_OPTION = TEXT.pollOption.max
const MAX_REF = 80
const MAX_VOTERS = COUNT.pollVoters
const MAX_COUNT = 1000000
const MAX_MS = 7 * 24 * 60 * 60 * 1000
const MAX_POLLS = COUNT.pollsPerCall
const MAX_POLLS_PER_WRITER = COUNT.pollsPerWriter
const BEAT = 10000
const SETTLE = 800
const GIVE_UP = 4000
const CONTROL = /[\u0000-\u001f\u007f]/
const SEED = /^[0-9a-f]{8,32}$/
const KEY = /^[0-9a-f]{64}$/
const COMMIT = /^[0-9a-f]{64}$/
const NONCE = /^[0-9a-f]{16,64}$/
const REF = /^(task|card):[A-Za-z0-9._@-]{1,64}$/

function isLine(value, min, max) {
  return (
    typeof value === 'string' && value.length >= min && value.length <= max && !CONTROL.test(value)
  )
}

function count(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_COUNT
}

function hides(kind) {
  return kind !== 'poll'
}

function sealed(def) {
  return hides(def.kind) || def.seal === true
}

function fieldsOf(fields) {
  if (!fields || typeof fields !== 'object') throw new Error('a poll must be an object')
  const { kind, anon = false, ref = '' } = fields
  if (!KINDS.includes(kind)) throw new Error('kind must be poll, poker or fist')
  const question =
    typeof fields.question === 'string' ? fields.question.replace(/\s+/g, ' ').trim() : ''
  if (!isLine(question, 1, MAX_QUESTION)) {
    throw new Error(`The question must be 1 to ${MAX_QUESTION} characters`)
  }
  if (typeof anon !== 'boolean') throw new Error('anon must be true or false')
  if (anon && kind !== 'poll') throw new Error('Only a poll can hide who voted')
  if (ref !== '' && !(typeof ref === 'string' && REF.test(ref))) {
    throw new Error('ref must be a task or a card')
  }
  let options = DECKS[kind]
  if (kind === 'poll') {
    if (!Array.isArray(fields.options)) throw new Error('A poll needs options')
    options = fields.options.map((option) =>
      typeof option === 'string' ? option.replace(/\s+/g, ' ').trim() : ''
    )
    if (options.length < MIN_OPTIONS || options.length > MAX_OPTIONS) {
      throw new Error(`A poll has ${MIN_OPTIONS} to ${MAX_OPTIONS} options`)
    }
    if (!options.every((option) => isLine(option, 1, MAX_OPTION))) {
      throw new Error(`Each option must be 1 to ${MAX_OPTION} characters`)
    }
    if (new Set(options).size !== options.length) throw new Error('The options must differ')
  }
  return { kind, question, options: [...options], anon, ref }
}

function defOf(value) {
  if (!value || typeof value !== 'object') return null
  const { gen, seed, kind, question, options, anon, ref, by, ms, seal = false } = value
  if (!count(gen) || gen < 1 || typeof seed !== 'string' || !SEED.test(seed)) return null
  if (!KINDS.includes(kind) || !isLine(question, 1, MAX_QUESTION)) return null
  const most = kind === 'poll' ? MAX_OPTIONS : DECKS[kind].length
  if (!Array.isArray(options) || options.length < MIN_OPTIONS || options.length > most) return null
  if (!options.every((option) => isLine(option, 1, MAX_OPTION))) return null
  if (new Set(options).size !== options.length) return null
  if (kind !== 'poll' && options.join('\n') !== DECKS[kind].join('\n')) return null
  if (typeof anon !== 'boolean' || (anon && kind !== 'poll')) return null
  if (typeof seal !== 'boolean' || (seal && !anon)) return null
  if (ref !== '' && !(typeof ref === 'string' && ref.length <= MAX_REF && REF.test(ref))) {
    return null
  }
  if (typeof by !== 'string' || !KEY.test(by)) return null
  if (!Number.isInteger(ms) || ms < 0 || ms > MAX_MS) return null
  return { gen, seed, kind, question, options: [...options], anon, seal, ref, by, ms }
}

function pollOf(value) {
  const def = defOf(value)
  if (!def) return null
  const { vote = null, done, open = null } = value
  if (typeof done !== 'boolean') return null
  let entry = null
  if (vote !== null) {
    if (typeof vote !== 'object' || !count(vote.rev) || vote.rev < 1) return null
    if (sealed(def)) {
      if (typeof vote.c !== 'string' || !COMMIT.test(vote.c)) return null
      entry = { rev: vote.rev, c: vote.c }
    } else {
      if (!Number.isInteger(vote.v) || vote.v < 0 || vote.v >= def.options.length) return null
      entry = { rev: vote.rev, v: vote.v }
    }
  }
  let opening = null
  if (open !== null) {
    if (!sealed(def) || entry === null || typeof open !== 'object') return null
    const { rev, v, n } = open
    if (rev !== entry.rev || !Number.isInteger(v) || v < 0 || v >= def.options.length) return null
    if (typeof n !== 'string' || !NONCE.test(n)) return null
    opening = { rev, v, n }
  }
  return { ...def, vote: entry, done, open: opening }
}

function commitOf(seed, key, rev, v, nonce) {
  return b4a.toString(
    crypto.hash(b4a.from(`capy/ballot\n${seed}\n${key}\n${rev}\n${v}\n${nonce}`)),
    'hex'
  )
}

function compare(a, b) {
  if (a.gen !== b.gen) return a.gen - b.gen
  if (a.seed !== b.seed) return a.seed < b.seed ? 1 : -1
  return 0
}

function spreadOf(options, votes) {
  const numbers = votes
    .map(([key, v]) => ({ key, v, n: Number(options[v]) }))
    .filter((item) => Number.isFinite(item.n))
  const agree = votes.length > 0 && votes.every(([, v]) => v === votes[0][1])
  if (numbers.length === 0) {
    return {
      voters: votes.length,
      agree,
      min: null,
      max: null,
      median: null,
      mean: null,
      low: [],
      high: []
    }
  }
  const sorted = numbers.map((item) => item.n).sort((a, b) => a - b)
  const min = sorted[0]
  const max = sorted[sorted.length - 1]
  const mid = sorted.length >> 1
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  const mean = Math.round((sorted.reduce((sum, n) => sum + n, 0) / sorted.length) * 10) / 10
  return {
    voters: votes.length,
    agree,
    min,
    max,
    median,
    mean,
    low: numbers
      .filter((item) => item.n === min)
      .map((item) => item.key)
      .sort(),
    high: numbers
      .filter((item) => item.n === max)
      .map((item) => item.key)
      .sort()
  }
}

function consensusOf(options, votes) {
  const fingers = votes.map(([, v]) => Number(options[v]))
  if (fingers.length === 0) return null
  const low = Math.min(...fingers)
  if (low >= 4) return 'strong'
  if (low >= 3) return 'agree'
  return Math.max(...fingers) <= 2 ? 'not-yet' : 'concerns'
}

function pollResultOk(data) {
  const { id, kind, question, options, anon, ref, starter, momentMs, tally, votes } = data
  const def = defOf({
    gen: 1,
    seed: id,
    kind,
    question,
    options,
    anon,
    ref,
    by: starter,
    ms: momentMs
  })
  if (!def) return false
  if (!Array.isArray(tally) || tally.length !== options.length) return false
  if (!tally.every((n) => Number.isInteger(n) && n >= 0 && n <= MAX_VOTERS)) return false
  if (tally.reduce((sum, n) => sum + n, 0) > MAX_VOTERS) return false
  if (!Array.isArray(votes)) return false
  if (anon) return votes.length === 0
  const counted = options.map(() => 0)
  const seen = new Set()
  for (const vote of votes) {
    if (!Array.isArray(vote) || vote.length !== 2) return false
    const [key, v] = vote
    if (typeof key !== 'string' || !KEY.test(key) || seen.has(key)) return false
    if (!Number.isInteger(v) || v < 0 || v >= options.length) return false
    seen.add(key)
    counted[v]++
  }
  return counted.every((n, i) => n === tally[i])
}

function pollsView(records) {
  return records
    .map((record) => {
      const votes = record.votes.map(([key, v]) => ({ key, v }))
      const pairs = record.votes
      const view = {
        id: record.id,
        kind: record.kind,
        question: record.question,
        options: record.options,
        anon: record.anon,
        ref: record.ref,
        starter: record.starter,
        momentMs: record.momentMs,
        tally: record.tally,
        votes,
        at: record.at,
        by: b4a.toString(record.key, 'hex')
      }
      if (record.kind !== 'poll') view.spread = spreadOf(record.options, pairs)
      if (record.kind === 'fist') view.consensus = consensusOf(record.options, pairs)
      return view
    })
    .sort((a, b) => a.momentMs - b.momentMs || Number(a.id > b.id) - Number(a.id < b.id))
}

class Poll {
  constructor({
    me,
    onSend,
    onChange,
    onDone,
    random,
    now = () => performance.now(),
    beat = BEAT,
    settle = SETTLE,
    giveUp = GIVE_UP
  }) {
    this.me = me
    this.onSend = onSend
    this.onChange = onChange
    this.onDone = onDone
    this.random = random
    this.now = now
    this.settle = settle
    this.giveUp = giveUp
    this.def = null
    this.votes = new Map()
    this.opened = new Map()
    this.mine = null
    this.done = false
    this.closedAt = 0
    this.written = false
    this.keys = new Set()
    this.timers = []
    this.closed = false
    this.beat = setInterval(() => this._beat(), beat)
    this.beat.unref()
  }

  start(fields, ms) {
    const checked = fieldsOf(fields)
    if (this.def && !this.done) throw new Error('A poll is already on')
    const gen = (this.def ? this.def.gen : 0) + 1
    const def = {
      gen,
      seed: this.random(),
      ...checked,
      seal: checked.anon,
      by: this.me,
      ms: Math.max(0, Math.round(ms))
    }
    this._adopt(def)
    this._set()
  }

  vote(choice) {
    if (!this.def) throw new Error('There is no poll')
    if (this.done) throw new Error('The poll is closed')
    if (!Number.isInteger(choice) || choice < 0 || choice >= this.def.options.length) {
      throw new Error('Not one of the options')
    }
    const rev = (this.mine ? this.mine.rev : 0) + 1
    const nonce = sealed(this.def) ? this.random() + this.random() : ''
    this.mine = { rev, v: choice, n: nonce }
    this.votes.set(
      this.me,
      sealed(this.def)
        ? { rev, c: commitOf(this.def.seed, this.me, rev, choice, nonce) }
        : { rev, v: choice }
    )
    if (sealed(this.def)) this.opened.set(this.me, { rev, v: choice })
    this._set()
  }

  end() {
    if (!this.def) throw new Error('There is no poll')
    if (this.done) return
    this._close()
    this._set()
  }

  receive(from, value) {
    const wire = pollOf(value)
    if (!wire || typeof from !== 'string' || !KEY.test(from)) return
    let changed = false
    if (!this.def || compare(wire, this.def) > 0) {
      this._adopt(defOf(wire))
      changed = true
    } else if (compare(wire, this.def) < 0) {
      return
    }
    const have = this.votes.get(from)
    if (wire.vote && (have ? wire.vote.rev > have.rev : this.votes.size < MAX_VOTERS)) {
      this.votes.set(from, wire.vote)
      if (this.opened.get(from)?.rev !== wire.vote.rev) this.opened.delete(from)
      changed = true
    }
    const entry = this.votes.get(from)
    if (wire.open && entry && entry.rev === wire.open.rev && !this.opened.has(from)) {
      const { rev, v, n } = wire.open
      if (entry.c === commitOf(this.def.seed, from, rev, v, n)) {
        this.opened.set(from, { rev, v })
        changed = true
      }
    }
    if (wire.done && !this.done) {
      this._close()
      this.onChange(this.view)
      this.onSend(this.wire())
      this._check()
      return
    }
    if (changed) this.onChange(this.view)
    this._check()
  }

  roster(keys) {
    this.keys = new Set(keys)
    this._check()
  }

  close() {
    if (this.def && this.done && !this.written) {
      this.written = true
      this.onDone(this.result)
    }
    this.closed = true
    clearInterval(this.beat)
    for (const timer of this.timers) clearTimeout(timer)
    this.timers = []
    this.def = null
    this.votes.clear()
    this.opened.clear()
    this.mine = null
  }

  wire() {
    if (!this.def) return null
    const mine = this.votes.get(this.me) || null
    let open = null
    if (this.done && mine && this.mine && sealed(this.def) && this.mine.rev === mine.rev) {
      open = { rev: this.mine.rev, v: this.mine.v, n: this.mine.n }
    }
    return { ...this.def, vote: mine, done: this.done, open }
  }

  get view() {
    const def = this.def
    if (!def) return null
    const hidden = sealed(def)
    const shown = !hidden || this.done
    const values = []
    for (const [key, entry] of this.votes) {
      if (!hidden) values.push([key, entry.v])
      else if (this.done && this.opened.get(key)?.rev === entry.rev) {
        values.push([key, this.opened.get(key).v])
      }
    }
    values.sort((a, b) => (a[0] < b[0] ? -1 : 1))
    const counts = def.options.map(() => 0)
    for (const [, v] of values) counts[v]++
    const open = def.kind === 'poll' && def.anon
    const view = {
      ...def,
      id: def.seed,
      sealed: hidden,
      done: this.done,
      mine: this.mine ? this.mine.v : null,
      total: Math.max(this.keys.size, this.votes.size),
      voters: this.votes.size,
      voted: open ? [] : [...this.votes.keys()].sort(),
      counts: shown ? counts : null,
      votes: shown && !open ? values : null,
      pending: this.done && hidden ? this.votes.size - values.length : 0
    }
    if (this.done && def.kind === 'poker') view.spread = spreadOf(def.options, values)
    if (this.done && def.kind === 'fist') {
      view.spread = spreadOf(def.options, values)
      view.consensus = consensusOf(def.options, values)
    }
    return view
  }

  get result() {
    const view = this.view
    const votes = []
    for (const [key, v] of view.votes || []) votes.push([key, v])
    const counts = view.counts
    return { poll: this.def, counts, votes: this.def.anon ? [] : votes }
  }

  _settled() {
    if (!sealed(this.def)) return true
    for (const [key, entry] of this.votes) if (this.opened.get(key)?.rev !== entry.rev) return false
    return true
  }

  _adopt(def) {
    if (this.def && this.done && !this.written) {
      this.written = true
      this.onDone(this.result)
    }
    this.def = def
    this.votes = new Map()
    this.opened = new Map()
    this.mine = null
    this.done = false
    this.closedAt = 0
    this.written = false
    for (const timer of this.timers) clearTimeout(timer)
    this.timers = []
  }

  _close() {
    this.done = true
    this.closedAt = this.now()
    this._later(this.settle)
    this._later(this.giveUp)
  }

  // a timer can fire a ms before this clock agrees: wait the rest or the result is never written
  _later(ms, at = this.now() + ms) {
    const timer = setTimeout(() => {
      const rest = at - this.now()
      if (rest > 0) this._later(rest, at)
      else this._check()
    }, ms)
    timer.unref()
    this.timers.push(timer)
  }

  _set() {
    this.onChange(this.view)
    this.onSend(this.wire())
    this._check()
  }

  _beat() {
    if (this.def) this.onSend(this.wire())
  }

  _check() {
    const def = this.def
    if (!def || this.closed) return
    if (!this.done) {
      if (this.keys.has(this.me) && [...this.keys].every((key) => this.votes.has(key))) {
        this._close()
        this._set()
      }
      return
    }
    if (this.written) return
    const waited = this.now() - this.closedAt
    if (waited >= this.giveUp || (waited >= this.settle && this._settled())) {
      this.written = true
      this.onDone(this.result)
    }
  }
}

module.exports = {
  Poll,
  KINDS,
  DECKS,
  MIN_OPTIONS,
  MAX_OPTIONS,
  MAX_QUESTION,
  MAX_OPTION,
  MAX_VOTERS,
  MAX_POLLS,
  MAX_POLLS_PER_WRITER,
  MAX_MS,
  SETTLE,
  GIVE_UP,
  pollResultOk,
  pollsView,
  fieldsOf,
  defOf,
  pollOf,
  commitOf,
  compare,
  spreadOf,
  consensusOf,
  hides,
  sealed
}
