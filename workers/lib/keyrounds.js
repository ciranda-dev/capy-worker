// asking for all keys at once left most locked: a member serves 64 key messages per 10 s
const { performance } = require('perf_hooks')
const logged = require('./logged')
const { Serial } = require('./budget')

const KEY_JOBS = 4
const ROUND = KEY_JOBS * 128
const GAP = 2000
const WAIT = 10000
const QUIET = 1000
const TRIES = 6
const SEEN = 30000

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
    this.missing = missing
    this.ask = ask
    this.round = round
    this.gap = gap
    this.wait = wait
    this.quiet = quiet
    this.tries = tries
    this.seen = seen
    this.rounds = 0
    this.closed = false
    this._tried = new Map()
    this._asked = new Set()
    this._askedAt = new Map()
    this._first = new Set()
    this._last = -Infinity
    this._timer = null
    this._at = Infinity
  }

  kick() {
    this._schedule(this._last + this.gap)
  }

  reset() {
    this._tried.clear()
    this._asked.clear()
    this.kick()
  }

  want(ids) {
    const missing = new Set(this.missing())
    const now = performance.now()
    for (const id of ids) {
      if (!missing.has(id) || now - (this._askedAt.get(id) ?? -Infinity) < this.seen) continue
      this._first.add(id)
    }
    if (this._first.size > 0) this.kick()
  }

  answered(ids) {
    if (!ids.some((id) => this._asked.has(id))) return
    this._schedule(Math.max(this._last + this.gap, performance.now() + this.quiet), true)
  }

  close() {
    this.closed = true
    clearTimeout(this._timer)
    this._timer = null
  }

  _schedule(at, later = false) {
    if (this.closed || (this._timer !== null && !later && this._at <= at)) return
    clearTimeout(this._timer)
    this._at = at
    this._timer = setTimeout(() => this._run(), Math.max(0, at - performance.now()))
    this._timer.unref()
  }

  _run() {
    this._timer = null
    this._at = Infinity
    const now = performance.now()
    const missing = this.missing()
    const still = new Set(missing)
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
    if (this.ask(picked) === 0) return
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

function wireKeys(room, presence, options = {}) {
  const rounds = new KeyRounds({
    missing: () => room.messageKeys.missingKeys(),
    ask: (ids) => presence.keys.askKeys(ids),
    ...options
  })
  const serials = new WeakMap()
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
