// Asking the members' devices for the message keys this device misses, in rounds.
// A member's device looks up at most KEY_JOBS batches of one connection's wants at a time (128 ids
// each, presence-keys.js) and drops the rest (budget.js), and takes at most 64 key messages of one
// connection in 10 s: asking for every missing key at once, as a device that restored its account
// did, opened a few hundred of the oldest messages and left the rest locked, and nothing asked
// again while the connection stayed open. So a round asks for at most ROUND keys, the newest first
// (what the view shows), the ones the view shows locked before those; the next round goes once the
// answers stopped coming, or WAIT after it went, never sooner than GAP after the last one. A key
// nobody answered waits longer each round (WAIT, then twice that, and so on), and after TRIES
// rounds it isn't asked for again until a member's device connects (reset) or the view shows it
// locked again (want). What a member's device serves stays its own rule (room.messageKeys.keysFor: never a
// deleted message's key, and only to a member that proved the room's key and isn't kept out)
const logged = require('./logged')
const { Serial } = require('./budget')

const KEY_JOBS = 4 // message-key batches of one connection waiting to be looked up
const ROUND = KEY_JOBS * 128 // keys asked for in one round: what a member looks up at once
const GAP = 2000 // ms at least between two rounds: 4 of a member's 64 key messages in 10 s
const WAIT = 10000 // ms a round waits for its answers, and a key nobody answered for its next try
const QUIET = 1000 // ms without a new answer after which a round's answers are all in
const TRIES = 6 // rounds a key is asked for in before it waits for a new member's device
const SEEN = 30000 // ms before a key the view shows locked is asked for again

const noop = () => {}

class KeyRounds {
  constructor({
    missing,
    ask,
    round = ROUND,
    gap = GAP,
    wait = WAIT,
    quiet = QUIET,
    tries = TRIES,
    seen = SEEN
  }) {
    this.missing = missing // () => the ids of the keys this device misses
    this.ask = ask // (ids) => how many members' connections the wants went to
    this.round = round
    this.gap = gap
    this.wait = wait
    this.quiet = quiet
    this.tries = tries
    this.seen = seen
    this.rounds = 0 // rounds that went to a member, for the tests
    this.closed = false
    this._tried = new Map() // id -> { tries, next }: keys asked for that nobody answered yet
    this._asked = new Set() // what the last round asked for
    this._askedAt = new Map() // id -> when a round last asked for it
    this._first = new Set() // keys the view shows locked: first in the next round
    this._last = -Infinity // when the last round went
    this._timer = null
    this._at = Infinity // when the timer fires
  }

  // Something new is missing: a round soon
  kick() {
    this._schedule(this._last + this.gap)
  }

  // A member's device connected: every key is asked for again, from the first try
  reset() {
    this._tried.clear()
    this._asked.clear()
    this.kick()
  }

  // The view shows these messages locked: each one no round asked for in `seen` goes first in the
  // next round, however many times it was tried
  want(ids) {
    const missing = new Set(this.missing())
    const now = Date.now()
    for (const id of ids) {
      if (!missing.has(id) || now - (this._askedAt.get(id) ?? -Infinity) < this.seen) continue
      this._first.add(id)
    }
    if (this._first.size > 0) this.kick()
  }

  // Keys came: once they stop coming, the next round, sooner than `wait`
  answered(ids) {
    if (!ids.some((id) => this._asked.has(id))) return
    this._schedule(Math.max(this._last + this.gap, Date.now() + this.quiet), true)
  }

  close() {
    this.closed = true
    clearTimeout(this._timer)
    this._timer = null
  }

  // A round at `at`; a timer due sooner stays, unless `later` (answers are still coming)
  _schedule(at, later = false) {
    if (this.closed || (this._timer !== null && !later && this._at <= at)) return
    clearTimeout(this._timer)
    this._at = at
    this._timer = setTimeout(() => this._run(), Math.max(0, at - Date.now()))
    this._timer.unref()
  }

  _run() {
    this._timer = null
    this._at = Infinity
    const now = Date.now()
    const missing = this.missing()
    const still = new Set(missing)
    // What the last round asked for and nobody answered waits longer each time
    for (const id of this._asked) {
      if (!still.has(id)) continue
      const tries = (this._tried.get(id)?.tries ?? 0) + 1
      this._tried.set(id, { tries, next: now + this.wait * 2 ** (tries - 1) })
    }
    this._asked.clear()
    for (const known of [this._tried, this._askedAt, this._first]) {
      for (const id of known.keys()) if (!still.has(id)) known.delete(id)
    }
    const picked = [...this._first].slice(0, this.round)
    const taken = new Set(picked)
    let soonest = Infinity
    for (const id of missing.sort().reverse()) {
      if (picked.length >= this.round) break
      const tried = this._tried.get(id)
      if (taken.has(id) || (tried && tried.tries >= this.tries)) continue
      if (tried && tried.next > now) soonest = Math.min(soonest, tried.next)
      else picked.push(id)
    }
    if (picked.length === 0) {
      if (soonest < Infinity) this._schedule(soonest)
      return
    }
    if (this.ask(picked) === 0) return // no member's device here: the next one to connect resets
    this.rounds++
    for (const id of picked) {
      this._first.delete(id)
      this._asked.add(id)
      this._askedAt.set(id, now)
    }
    this._last = now
    this._schedule(now + this.wait)
  }
}

// A room's message keys over its presence, as the account wires them: this device's go to
// the members online, what a member's connection asks for and sends is looked up one batch at a
// time, a few waiting at most (what comes faster is dropped, never queued), and what this
// device misses is asked for in rounds. Returns the rounds
function wireKeys(room, presence, options = {}) {
  const rounds = new KeyRounds({
    missing: () => room.messageKeys.missingKeys(),
    ask: (ids) => presence.keys.askKeys(ids),
    ...options
  })
  const serials = new WeakMap() // connection -> Serial
  const serialOf = (peer) => {
    let serial = serials.get(peer)
    if (!serial) serials.set(peer, (serial = new Serial(KEY_JOBS)))
    return serial
  }
  presence.on('keys-peer', () => rounds.reset())
  presence.on('keys-want', (ids, peer) => {
    serialOf(peer).run(() =>
      room.messageKeys
        .keysFor(ids)
        .then((found) => presence.keys.sendKeys(found, peer), noop)
        .catch(logged('message keys'))
    )
  })
  presence.on('keys', (entries, peer) => {
    serialOf(peer).run(() => room.messageKeys.addKeys(entries).catch(noop))
  })
  presence.once('close', () => rounds.close())
  room.on('keys', (entries) => presence.keys.sendKeys(entries))
  room.on('missing', () => rounds.kick())
  room.on('unlocked', (ids) => rounds.answered(ids))
  return rounds
}

module.exports = { KeyRounds, wireKeys, KEY_JOBS, ROUND, GAP, WAIT, QUIET, TRIES, SEEN }
