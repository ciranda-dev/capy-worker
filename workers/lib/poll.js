// Quick polls, planning poker and a fist of five in a call. Anyone in the call starts one
// and nobody hosts it: every device keeps the same small state and says it to the others over the
// call's presence, a vote is changed by its owner alone until the poll is closed, and a poll is
// closed by anyone (End, or Reveal for the two that hide their votes) or by the last person
// voting. Closing is a flag only ever turned on, so devices that hear it in any order agree.
// The live state dies with the call; what is kept is the result, one signed record under the call
// (room-calls.js `@capy/set-poll`), written by every device once the poll is closed and settled:
// the first copy of the poll's id wins.
//
// Three kinds:
//   poll    a question with 2 to 6 options. Votes go in the clear, so the counts are live. With
//           `anon` (a hidden poll) they are sealed as poker's are (`seal`): what anyone
//           chose is nobody's to read until the poll closes, a modified app's included; then each
//           voter opens theirs to the people in the call, so the counts can be made, and Capy
//           shows and keeps only the counts (and that N of M voted). An anonymous poll an app
//           before 1.0.12 started has no `seal`: its votes go in the clear, as it sends them
//   poker   a card of the board or a task: a deck of cards, the votes hidden until everyone voted
//           or anyone reveals, and then shown together with their spread
//   fist    a fist of five (0 to 5 fingers) to read consensus, hidden and revealed like poker
// A hidden vote is a commitment (a hash of the poll, the voter, the vote's number, the choice and
// a nonce only the voter has): it says that someone voted and nothing else, even to a modified
// app. When the poll closes each voter opens theirs (the choice and the nonce); a device only
// takes an opening that matches the commitment it holds, so nobody changes a vote after it saw
// the others, and a vote that never opens is not counted.
//
// A poll is { gen, seed, kind, question, options, anon, seal, ref, by, ms }: which poll of the call it
// is (a new one is the one after the latest this device knows; two started at once have the same
// gen and the smaller seed wins, a draw with no clock), what it asks, the poll's link to a task
// or a card ('' for none), who started it and when in the call's own clock. What a device says is
// that, plus its own vote ({ rev, v } or { rev, c }), whether the poll is closed, and its opening.
const crypto = require('hypercore-crypto')
const b4a = require('b4a')

const KINDS = ['poll', 'poker', 'fist']
// The cards are the app's: a poll of these kinds carries exactly them
const DECKS = {
  poker: ['0', '1', '2', '3', '5', '8', '13', '21', '?', '☕'],
  fist: ['0', '1', '2', '3', '4', '5']
}
const { TEXT, COUNT } = require('./limits') // every limit's number, in one place

const MIN_OPTIONS = COUNT.pollOptionsMin
const MAX_OPTIONS = COUNT.pollOptionsMax
const MAX_QUESTION = TEXT.pollQuestion.max
const MAX_OPTION = TEXT.pollOption.max
const MAX_REF = 80
const MAX_VOTERS = COUNT.pollVoters // people in a poll
const MAX_COUNT = 1000000 // gen and rev
const MAX_MS = 7 * 24 * 60 * 60 * 1000 // ms into a call
const MAX_POLLS = COUNT.pollsPerCall // results a call keeps
const MAX_POLLS_PER_WRITER = COUNT.pollsPerWriter // and of them one person's devices may write
const BEAT = 10000 // ms between a device saying its state again, to heal a message that was lost
const SETTLE = 800 // ms after a poll closes before its result is written, for votes in flight
const GIVE_UP = 4000 // ms after it closes the result is written with the openings that came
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

// Whether a poll's votes go sealed: poker's and fist's, and a hidden poll's that says so
function sealed(def) {
  return hides(def.kind) || def.seal === true
}

// A poll as the view asks to start it, checked: { kind, question, options, anon, ref }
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

// The poll part of what a peer sent, or null. Any peer may run a modified app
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

// What a peer sent, as { ...def, vote, done, open }, or null if it isn't one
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

// A hidden vote's commitment: nothing but the voter can make it, and it fixes what they chose
function commitOf(seed, key, rev, v, nonce) {
  return b4a.toString(
    crypto.hash(b4a.from(`capy/ballot\n${seed}\n${key}\n${rev}\n${v}\n${nonce}`)),
    'hex'
  )
}

// Positive when poll `a` outranks `b`, negative when `b` outranks `a`, 0 for the same poll
function compare(a, b) {
  if (a.gen !== b.gen) return a.gen - b.gen
  if (a.seed !== b.seed) return a.seed < b.seed ? 1 : -1
  return 0
}

// How a closed poker round or fist of five stands, from the votes [[key, index]]: the numbers
// the cards are (a '?' or a coffee has none), their spread, who is at each end, and whether all
// of them chose the same card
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

// A fist of five read as consensus: 'strong' (everyone at 4 or 5), 'agree' (everyone at 3 or
// more), 'concerns' (someone at 2 or less) or 'not-yet' (everyone at 2 or less); null for none
function consensusOf(options, votes) {
  const fingers = votes.map(([, v]) => Number(options[v]))
  if (fingers.length === 0) return null
  const low = Math.min(...fingers)
  if (low >= 4) return 'strong'
  if (low >= 3) return 'agree'
  return Math.max(...fingers) <= 2 ? 'not-yet' : 'concerns'
}

// Whether a result record from the room's log is one this app could have written: apply takes
// nothing else, whoever signed it (a peer may run a modified app). The tally is the number of
// votes for each option, and for a poll that says who voted it is what `votes` add up to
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

// The call's poll results as the view reads them, in the order they were started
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

// This device's copy of the call's poll. `onSend(wire)` hands a state to the other people in the
// call; `onChange(view)` hands the view the new one (null: no poll); `onDone(result)` is called
// once per poll, when it is closed and settled, with what to keep. `roster(keys)` says who is in
// the call, this device's person included.
class Poll {
  constructor({
    me,
    onSend,
    onChange,
    onDone,
    random,
    now = Date.now,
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
    this.votes = new Map() // identity key -> { rev, v } or { rev, c }
    this.opened = new Map() // identity key -> { rev, v }, a hidden vote that was opened and checked
    this.mine = null // this person's vote: { rev, v, n }
    this.done = false
    this.closedAt = 0
    this.written = false
    this.keys = new Set() // who is in the call
    this.timers = []
    this.closed = false
    this.beat = setInterval(() => this._beat(), beat)
    this.beat.unref() // a poll never keeps the worker alive
  }

  // Starts a poll: fields as fieldsOf checks them, `ms` into the call. One at a time: the last
  // one has to be closed first
  start(fields, ms) {
    const checked = fieldsOf(fields)
    if (this.def && !this.done) throw new Error('A poll is already on')
    const gen = (this.def ? this.def.gen : 0) + 1
    const def = {
      gen,
      seed: this.random(),
      ...checked,
      seal: checked.anon, // a hidden poll this app starts seals its votes
      by: this.me,
      ms: Math.max(0, Math.round(ms))
    }
    this._adopt(def)
    this._set()
  }

  // This person's vote, or a new one until the poll closes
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
    // your own vote is open to you (it is only read once the poll closes)
    if (sealed(this.def)) this.opened.set(this.me, { rev, v: choice })
    this._set()
  }

  // Anyone closes the poll (End, or Reveal when the votes are hidden)
  end() {
    if (!this.def) throw new Error('There is no poll')
    if (this.done) return
    this._close()
    this._set()
  }

  // What someone in the call said (`from` is who the connection proved it is). Its poll is the
  // one this device holds if it outranks it (compare), else it is ignored; their vote replaces
  // theirs when it is a later one of theirs, and anyone's closing closes it here too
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
      this.onSend(this.wire()) // with this person's opening
      this._check()
      return
    }
    if (changed) this.onChange(this.view)
    this._check()
  }

  // Who is in the call now (this device's person too)
  roster(keys) {
    this.keys = new Set(keys)
    this._check()
  }

  // This device left the call
  close() {
    // leaving right after a poll closed still keeps it, with what is known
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

  // The state as a message to the people in the call, or null
  wire() {
    if (!this.def) return null
    const mine = this.votes.get(this.me) || null
    let open = null
    if (this.done && mine && this.mine && sealed(this.def) && this.mine.rev === mine.rev) {
      open = { rev: this.mine.rev, v: this.mine.v, n: this.mine.n }
    }
    return { ...this.def, vote: mine, done: this.done, open }
  }

  // The poll as the view draws it, or null
  get view() {
    const def = this.def
    if (!def) return null
    const hidden = sealed(def)
    const shown = !hidden || this.done
    const values = [] // [key, index] of the votes that can be read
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
      // who has voted, never what (and for an anonymous poll, not even who)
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

  // What is kept of a closed poll: { poll, counts, votes } with `votes` [[key, index]] (none
  // for an anonymous poll)
  get result() {
    const view = this.view
    const votes = []
    for (const [key, v] of view.votes || []) votes.push([key, v])
    const counts = view.counts
    return { poll: this.def, counts, votes: this.def.anon ? [] : votes }
  }

  // Every vote that will be read is in: all the hidden ones opened
  _settled() {
    if (!sealed(this.def)) return true
    for (const [key, entry] of this.votes) if (this.opened.get(key)?.rev !== entry.rev) return false
    return true
  }

  // The poll starts being the one this device holds
  _adopt(def) {
    // a poll that closed and has not been kept yet is kept as it stands: the next one can't wait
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

  // A look at the poll `ms` from now by `now`, the clock _check reads: a timer counts on the event
  // loop's own clock, which can say the time went by a millisecond before Date.now does, so one
  // that fires before that waits the rest (else the result is never written)
  _later(ms, at = this.now() + ms) {
    const timer = setTimeout(() => {
      const rest = at - this.now()
      if (rest > 0) this._later(rest, at)
      else this._check()
    }, ms)
    timer.unref()
    this.timers.push(timer)
  }

  // A new state, from here or from someone else's: shown, said to the others and looked at
  _set() {
    this.onChange(this.view)
    this.onSend(this.wire())
    this._check()
  }

  _beat() {
    if (this.def) this.onSend(this.wire())
  }

  // Closes the poll once everyone in the call has voted, and writes its result once it is closed
  // and settled (or the wait is over)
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
