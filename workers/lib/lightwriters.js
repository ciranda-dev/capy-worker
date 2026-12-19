// A room's light writers, an Apple Watch's above all, taken in within about a second.
//
// A watch writes in a room as a light writer: blocks of its own single-signer core, no causal heads,
// appended through the watch's HTTPS gateway (the capy-watch repo's docs/LINK-WIRE.md §7).
// Autobase 7.28.2 closes a non-indexer writer once it has processed all it knew of it, and looks at
// it again only on a wakeup hint, which a writer's own device sends over protomux-wakeup: a watch
// can't (no UDP), and its gateway, which holds no room key, can't either. So the watch's block
// reached a member's replica and stayed out of the room (capy-watch docs/A1-STATUS.md: 5 of 5 runs
// still out at 60 s). A blind peer that keeps the watch's writer under the room does announce its
// new blocks (blind-peer's "Referrers and wakeups"; the worker's one protomux-wakeup carries it to
// each room's Autobase, main.js and blind.js), but only to a member that doesn't replicate that
// writer already, and a member's device that does then never looks at it (test/watch-wakeup.js);
// and Autobase sometimes doesn't take the writer in on one hint. So the room does it itself.
//
// Each device that holds the room open, with Autobase's public calls only:
// - which writers: `@capy/writers` entries (a signed join, add-writer) that no `@capy/claims` entry
//   claims, whose join still holds (room.members._joinSigned: no revoked lineage), that the room's system
//   has as a writer (not removed) and not as an indexer, and that this device doesn't refuse
//   (refuse.js). Every Capy app's own writer claims its device as soon as it can write (
//   account.roomOpen._claim), and a watch never claims (a claim by a device of the room's owner makes it an
//   indexer, which a light writer can't be: LINK-WIRE.md §7). A member's device can't tell a watch
//   by its platform: the `watchos` of devices.deviceLabel is in its person's account only, which no
//   other member reads, and the room keeps no platform; so the missing claim is the one signal every
//   member reads alike, with no new record or schema. A device of a person's that hasn't claimed
//   yet is taken too, until it does: harmless, it wakes its writer itself as well. At most MAX of
//   them a room and PER_PERSON of one person's, so nobody fills the list
// - keep its core open: a session of the room's Corestore (the store Autobase reads the writers
//   through), so it stays replicated and its 'append' event fires when a peer that holds it (a
//   blind peer, the gateway) says it grew, while Autobase has its own session closed
// - on each append (and once it is held): `base.hintWakeup` (Autobee's documented
//   `db.hintWakeup(wakeup)`, the same method on Autobase) with the core's length, again every
//   EVERY ms at most until the system has the writer at that length, TRIES times at most; then the
//   next append starts again
// - and on a device that is an indexer of the room (`base.isIndexer`), `base.ack()` after each
//   hint: a light writer's node has no heads, so the room orders it only once an indexer's node
//   names it, which Autobase's own ack timer does within its 10 s interval. Every indexer that
//   holds the room does it, no leader: an ack is idempotent (Autobase writes one only when there is
//   something to acknowledge), and one indexer's is enough for every member, whose Autobase follows
//   that indexer's writer as usual. A device that isn't an indexer only hints
//
// Measured (test/lightwriters.js and test/watch-wakeup.js, a room of two on a local testnet, the
// watch's core reached through a blind peer or a gateway no member connects to): applied at the
// owner's within 10 to 45 ms of the append and at the other member's within 60 ms, every run. Never
// in a secure room (it has no add-writer), and nothing once the room closes.
const { readRow } = require('./rows')
const b4a = require('b4a')

const EVERY = 200 // ms between two hints for one writer
const TRIES = 100 // hints for one catch-up at most (about 20 s), then none until its next append
const MAX = 32 // light writers held in one room
const PER_PERSON = 4 // of one identity's
const LOOK = 1000 // ms between two looks at the room's writers

const noop = () => {}
const hexOf = (key) => b4a.toString(key, 'hex')

class LightWriters {
  // base: the room's Autobase; store: the Corestore session it reads the writers through;
  // signed(view, record): whether a `@capy/writers` record's join still holds;
  // refused(hex): whether this device reads that writer no further
  constructor(
    base,
    store,
    {
      signed,
      refused = () => false,
      every = EVERY,
      tries = TRIES,
      max = MAX,
      perPerson = PER_PERSON,
      look = LOOK
    }
  ) {
    this.base = base
    this.store = store
    this.signed = signed
    this.refused = refused
    this.every = every
    this.tries = tries
    this.max = max
    this.perPerson = perPerson
    this.look = look
    this.held = new Map() // writer (hex) -> { key, hex, core, waking, last, onappend }
    this.closed = false
    this.hints = 0 // what this device did, for its tests and the measures
    this.acks = 0
    this._looking = false
    this._dirty = false
    this._lastLook = 0
    this._timer = null
    this._sleeps = new Set()
  }

  // The room changed: look at its writers again, at most once every LOOK ms
  update() {
    if (this.closed || this._timer) return
    const wait = Math.max(0, this._lastLook + this.look - Date.now())
    this._timer = setTimeout(() => {
      this._timer = null
      this._look().catch(noop) // the view closing under it: the next look, or none
    }, wait)
    if (this._timer.unref) this._timer.unref()
  }

  // The writers (hex) held now
  keys() {
    return [...this.held.keys()]
  }

  async _look() {
    if (this._looking) {
      this._dirty = true
      return
    }
    this._looking = true
    this._lastLook = Date.now()
    try {
      const want = await this.candidates()
      for (const hex of this.keys()) if (!want.has(hex)) await this._drop(hex)
      for (const [hex, key] of want) if (!this.closed && !this.held.has(hex)) this._hold(hex, key)
    } finally {
      this._looking = false
      if (this._dirty) {
        this._dirty = false
        this.update()
      }
    }
  }

  // Map(hex -> key) of the room's light writers now (the module's comment says which)
  async candidates() {
    const want = new Map()
    if (this.closed) return want
    const { base } = this
    const view = base.view
    const own = base.local.key
    const people = new Map() // identity (hex) -> how many of theirs
    for await (const writer of view.find('@capy/writers', {})) {
      if (want.size >= this.max) break
      if (!writer.identity || b4a.equals(writer.key, own)) continue
      const hex = hexOf(writer.key)
      const person = hexOf(writer.identity)
      const theirs = people.get(person) || 0
      if (theirs >= this.perPerson || this.refused(hex)) continue
      if (await readRow(view, '@capy/claims', { key: writer.key })) continue
      const info = await base.system.get(writer.key)
      if (!info || info.isRemoved || info.isIndexer) continue
      if (!(await this.signed(view, writer))) continue
      people.set(person, theirs + 1)
      want.set(hex, writer.key)
    }
    return want
  }

  _hold(hex, key) {
    const core = this.store.get({ key })
    const entry = { key, hex, core, waking: false, last: 0, onappend: null }
    entry.onappend = () => this._wake(entry).catch(noop)
    core.on('append', entry.onappend)
    this.held.set(hex, entry)
    core.ready().then(entry.onappend, noop) // what came before it was held
  }

  async _drop(hex) {
    const entry = this.held.get(hex)
    this.held.delete(hex)
    entry.core.removeListener('append', entry.onappend)
    await entry.core.close()
  }

  _holds(entry) {
    return !this.closed && this.held.get(entry.hex) === entry && !this.refused(entry.hex)
  }

  // Hints the writer until the room's system has it at the length its core has here, one hint
  // every EVERY ms at most, and acks after each one on an indexer
  async _wake(entry) {
    if (entry.waking) return
    entry.waking = true
    try {
      for (let i = 0; i < this.tries; i++) {
        const wait = entry.last + this.every - Date.now()
        if (wait > 0) await this._sleep(wait)
        if (!this._holds(entry)) return
        const info = await this.base.system.get(entry.key)
        // the core's length read after the wait: an append meanwhile is in it
        const length = entry.core.length
        if (!this._holds(entry) || !info || info.isRemoved || info.length >= length) return
        entry.last = Date.now()
        this.base.hintWakeup([{ key: entry.key, length }])
        this.hints++
        if (!this.base.isIndexer) continue
        await this.base.ack()
        this.acks++
      }
    } finally {
      entry.waking = false
    }
  }

  _sleep(ms) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this._sleeps.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      if (timer.unref) timer.unref()
      this._sleeps.add(done)
    })
  }

  async close() {
    this.closed = true
    clearTimeout(this._timer)
    this._timer = null
    for (const done of [...this._sleeps]) done()
    for (const hex of this.keys()) await this._drop(hex)
  }
}

module.exports = { LightWriters, EVERY, TRIES, MAX, PER_PERSON, LOOK }
