// The seats of a call: a room has no member limit, and since 1.0.15 its call has none
// that anyone meets either: CALL_LIMIT is a technical bound, far over what a call without a server
// carries (a secure room: its own capacity, 2 to 16). People are counted, not devices: a seat is
// an identity key, so a second device of someone in the call takes none.
//
// Why 64, and not more: every device of a call sends its voice to every other one (a full mesh,
// no server), about 68 kbit/s each with the headers, so at 64 people an unmuted device uploads
// some 4.3 Mbit/s of voice alone, past what a home uplink keeps; and whom a device seats rides its
// voice state (`seats`, 64 keys of 64 hex characters, about 4.3 KB, under MAX_VOICE in
// presence.js). 1.0.15 measured the call on one Mac running every person's app at once (the e2e
// `call-crowd`): smooth with 6, the Mac itself out of CPU at 8, where the call kept its voices
// and lost next to nothing once each window decoded only the page it showed. Each person's own
// computer carries only its own app, and what a device sends and decodes no longer grows with the
// call (presence.js, the window's stage pages), so the bound is the network's, not the call's.
//
// Apps from 1.0.10 to 1.0.14 hold 16 (OLDER_LIMIT): they seat the first 16 they saw, exchange
// media only with them, and say "This call is full · 16 of 16" when 16 others are in. Whom they
// seat is in their `seats`, so a newer app knows whether such an app hears it (presence.js
// `_media`), and their bound is said too (`holds`: an app before 1.0.15 says none).
//
// Each device works out who has a seat from what it sees itself, never from what a peer says
// of itself, so a peer that claims it joined long ago gains nothing: people are seated in the
// order this device first saw them in the call (its own clock), ties by identity key, while
// seats are free, and a seat once given is kept until that person is gone from the call (nobody
// is bumped). The device then exchanges the call's media and live state only with the people
// it seats (presence.js) and drops whatever anyone else sends, so an app that joins past the
// limit is heard by nobody and hears nobody.
//
// Devices can disagree only about people who joined at the same moment for the last seat:
// each of them saw itself first. Someone who just joined settles it with the people who were
// in before them: each device in the call says whom it seats (`seats`, its voice state), and
// the newcomer goes by the one of those with the smallest identity key that holds the same
// bound (the same one for every newcomer of that moment). If that list is full without the
// newcomer, it leaves ("The call filled up just before you"); once the list names it, or after
// SETTLE, it stays for good. The ones who seated the newcomer that left free its seat at once,
// and seat the next in line, so everyone ends on the same people.
const CALL_LIMIT = 64
const OLDER_LIMIT = 16 // what apps from 1.0.10 to 1.0.14 seat, and the most they read in `seats`
const SETTLE = 15000 // ms after joining that a newcomer may still find the call was full
const KEY = /^[0-9a-f]{64}$/

let limit = CALL_LIMIT
let forced = false

// The limit of an open room's call. Only the e2e lowers it (main's 'call-limit', from
// CAPY_E2E_CALL_LIMIT): 2 people at least, never more than CALL_LIMIT
function callLimit() {
  return limit
}

// `force`: this app plays one that ignores the limit (the e2e's CAPY_E2E_FORCE_CALL), joining a
// full call and staying, so a scenario sees the others give it nothing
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
    this._seen = new Map() // identity key -> when this device first saw them in the call
    this._seated = new Set() // identity keys with a seat, in the order they got it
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

  // Who is in the call now (identity keys, this device's own included while it's in) at `now`:
  // the ones gone lose their seat, the new ones are seen now, and free seats go to the ones
  // waiting, first seen first, ties by key. Returns the seated keys
  update(keys, max, now = Date.now()) {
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

// Whether someone who joined at `joinedAt` stays: 'stay', 'leave' or 'wait'. `seats` is this
// device's Seats, `before` the people it seated as it joined, `said` the lists the others in the
// call say (identity key -> keys). Past SETTLE, or once the referee's list names them, they
// stay; a referee's list that is full without them, or a seat this device itself couldn't give
// them, means the call filled up just before them
function verdict({ me, joinedAt, before, seats, said, max, now = Date.now() }) {
  if (!seats.has(me)) return 'leave'
  if (now - joinedAt > SETTLE) return 'stay'
  const referees = [...before].filter((key) => seats.has(key) && said.has(key)).sort()
  if (referees.length === 0) return 'stay'
  // Only the ones still in the call count: a list said before someone left names them still
  const list = said.get(referees[0]).filter((key) => key === me || seats.seenAt(key) !== null)
  if (list.includes(me)) return 'stay'
  return list.length >= max ? 'leave' : 'wait'
}

// The seats a peer says it gives, or null when it says none (apps before 1.0.10) or what it
// says is broken
function seatsOf(value) {
  if (!Array.isArray(value) || value.length > CALL_LIMIT) return null
  if (!value.every((key) => typeof key === 'string' && KEY.test(key))) return null
  return value
}

// The bound a peer says it seats a call to (`holds` in its voice state): an app before
// says none, and holds OLDER_LIMIT if it says whom it seats (1.0.10 to 1.0.14), else no bound
// at all (null: it seats everyone, as apps did before 1.0.10)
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
