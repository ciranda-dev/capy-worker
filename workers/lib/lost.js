// What this device wrote in a base (a room's, the account's) and its own copy no longer holds.
// Each device signs its own writer core; the base's system records how much of each
// writer it has applied. When a device's storage loses its last writes after they were sent (the
// system under it stopped before they reached the disk: a power cut, the OS going down, an
// emulator or a virtual machine killed), the base still says this device's writer is at N while
// its core here holds fewer. A plain kill of the app (a force-stop, the OS ending it, a crash)
// never does this: what the store wrote is in the system's cache and reaches the disk anyway.
//
// Autobase 7.28.2 can't write from there: an append waits for this device's writer to be "idle"
// (its length, as the system says it, equal to its core's), which it never is again, and
// `_appendBatch` bumps its drain until the append is flushed with nothing that ever waits on I/O:
// a loop of microtasks that never ends. The worker sat at ~96% CPU, answered nothing and never
// said 'identity' or 'booted' (the phone's dev identity, 2026-10-25: the room's system had this
// device's writer at 48, its core 47, after an emulator killed under the app). And the base's
// record can also move back to what this device holds (a fast-forward to an older signed state, a
// tip it can't replay): an append then signs other blocks where its peers already hold the first
// ones, a fork of its own core, which Hypercore reports as a conflict on every peer that meets it.
//
// So every base the account and its rooms open is a `Base`: the same Autobase, whose append first
// asks whether this device's writer is behind what is known of it, and refuses at once instead
// (an Error with the base's own sentence: a room's is "Waiting for a member to let this device
// in", the account's "Still waiting for your other devices"), never entering that loop nor writing
// over what it lost. What is known: the base's record of the writer, and the furthest this device
// ever saw that record go past its core, kept in the core's own user data ('capy/written') so a
// record that moves back, in this run or at the next start, never lets it write there again. The
// base keeps the count (`lost`, 'lost' when it changes, `canWrite`), which the room and the account
// read so that what they write by themselves is skipped and the list says the room waits:
// everything else opens, and the history reads as before. The blocks it lost are signed by this
// device and verifiable, so they are asked back from whoever holds them (the core's own download
// from its peers), once per run, and the base writes nothing more in that run (`held`): Autobase
// took in its writer's length when it opened, and a core that grew under it by a download is only
// read right at the next start. A core that lost only its last blocks takes them back and writes
// again from there, from the next start on. One that wrote over them before 1.0.12 (a fork) can't:
// Hypercore reports the conflict, and this device's writer there stays out of use until the room is
// left and joined again (a new writer). What it lost before anything here ever saw more of it (its
// own record went down with it, and no peer was heard yet) is not known here: that needs a peer.
//
// What this relies on, of the installed versions and not of the docs: `base.system` (Autobase's
// own getter of its system view, a non-underscored API) and its `get(key)` that says a writer's
// `length` there; `base.local` and `base.appending` (the documented local core, and Autobase's
// getter for an append on its way); that Autobase's own acks go through `append` (so the guard
// sees them too); Hypercore's user data, which Autobase keeps its own keys in too ('referrer',
// 'autobase/…'), and its `download({ start, end })` on a writable core, which takes the missing
// blocks from a peer that has them. No module under autobase/lib is loaded, and no field of
// Autobase's is set. `autobase` stays pinned to exactly 7.28.2 (refuse.js); test/lost.js fails if
// the loop comes back or the guard lets it through.
const Autobase = require('autobase')
const c = require('compact-encoding')

const WRITTEN = 'capy/written' // the furthest this device saw its writer here go past its core
const LOOKUP_MS = 2000 // a lookup in the system that waits on a block this device doesn't have yet

// How far `base`'s system records this device's own writer: 0 while it has no writer there or it
// can't tell (not open, closing, a lookup that timed out)
async function recordedLength(base) {
  if (!base.opened || base.closing || !base.system || !base.local) return 0
  let info = null
  try {
    info = await base.system.get(base.local.key, { timeout: LOOKUP_MS })
  } catch {
    return 0
  }
  return info && Number.isSafeInteger(info.length) ? info.length : 0
}

// The furthest this device saw its writer go past the core it holds, from the core's user data
async function writtenOf(core) {
  try {
    const value = await core.getUserData(WRITTEN)
    return value ? c.decode(c.uint, value) : 0
  } catch {
    return 0 // none, or one that doesn't read: what the record says goes
  }
}

class Base extends Autobase {
  constructor(store, bootstrap, handlers) {
    super(store, bootstrap, handlers)
    this.lost = 0 // this device's blocks known here that its core doesn't hold, as last counted
    // The sentence an append refused for it rejects with: the room and the account set theirs
    this.lostMessage = 'This device misses what it last wrote here'
    this._written = -1 // as writtenOf read it, once
    this.held = false // whether this run saw blocks of its writer missing here: it writes no more
    this._askedBack = false // whether this run asked its peers for them
    // Counted again after each update, one count at a time (and once more for updates meanwhile)
    this._counting = null
    this._recount = false
    this.on('update', () => this._afterUpdate())
  }

  _afterUpdate() {
    if (this._counting) {
      this._recount = true
      return
    }
    this._counting = this.checkLost()
      .catch(noop)
      .then(() => {
        this._counting = null
        if (!this._recount) return
        this._recount = false
        this._afterUpdate()
      })
  }

  // Whether this device writes here now: a writer whose core holds all it wrote, in a run that
  // never saw any of it missing
  get canWrite() {
    return this.writable && !this.held
  }

  // Counts again, says it when it changed ('lost', count) and asks the peers for what's missing.
  // While an append of this device's is on its way, its blocks are applied before they reach its
  // core: the count then is the one before it
  async checkLost() {
    if (this.appending || !this.opened || this.closing || this.local.closing) return this.lost
    if (this._written === -1) this._written = await writtenOf(this.local)
    const recorded = await recordedLength(this)
    if (recorded > this._written && recorded > this.local.length) {
      this._written = recorded
      await this.local.setUserData(WRITTEN, c.encode(c.uint, recorded)).catch(noop)
    }
    const lost = Math.max(0, Math.max(recorded, this._written) - this.local.length)
    if (lost > 0) this.held = true
    if (lost !== this.lost) {
      this.lost = lost
      this.emit('lost', lost)
    }
    if (lost > 0) this._askBack()
    return lost
  }

  // Once a run: this device's own blocks, from whoever holds them. A core that only lost its last
  // ones takes them back; one that wrote over them gets Hypercore's conflict instead
  _askBack() {
    if (this._askedBack) return
    this._askedBack = true
    const start = this.local.length
    try {
      // counted again as they come in: once all are here, 'lost' says 0, and the next start writes
      this.local.on('append', () => this._afterUpdate())
      this.local
        .download({ start, end: start + this.lost })
        .done()
        .catch(noop)
    } catch {} // a core closing under it
  }

  async append(value, opts) {
    if (this.opened === false) await this.ready()
    await this.checkLost()
    if (this.held || this.local.closing) throw new Error(this.lostMessage)
    return super.append(value, opts)
  }
}

function noop() {}

module.exports = { Base, recordedLength, writtenOf, WRITTEN }
