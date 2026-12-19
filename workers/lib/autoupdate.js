// An update that restarts by itself, the schedule. Pure: the main process
// (electron/autoupdate.js) feeds it what it sees and does what it says; it holds no timer of its
// own and reads no clock but the one it is given.
//
// The update has to be ready for READY_FOR of the app running (time asleep doesn't count: the
// clock given is the process's monotonic one, a gap longer than MAX_STEP between two looks is
// taken for sleep, and suspend() stops the count until resume()). Then it waits for a safe
// moment: no call and none ringing, no secure room on screen, no transfer and no recording, no
// quit and no apply under way, and the computer idle for IDLE_FOR or the window out of sight.
// Then a countdown of COUNTDOWN, fixed, that a call (or anything else that isn't safe but the
// person coming back) cancels without counting it, and Not now puts off to the next safe moment
// POSTPONE later, at most POSTPONES times. When it runs out, it asks for the apply: the same one
// Restart now runs.
//
// What "ready" means comes from the worker's update-status (workers/lib/updates.js): downloaded
// ('ready'), its files checked (staged), a place that can take it, nothing held, and no apply
// that failed in the last FAILED_WAIT. Never in dev, and never where the app can't relaunch by
// itself after the apply (Windows: the MSIX is registered when the app has quit, and it doesn't
// reopen, see electron/main.js's app:afterUpdate).

const READY_FOR = 2 * 60 * 60 * 1000
const IDLE_FOR = 3 * 60 // seconds, as powerMonitor.getSystemIdleTime() says them
const COUNTDOWN = 60 * 1000
const POSTPONE = 60 * 60 * 1000
const POSTPONES = 3
const MAX_STEP = 30 * 1000 // a look this late after the one before: the computer slept
const FAILED_WAIT = 60 * 60 * 1000

// Why it isn't a safe moment, the first that applies; null when it is
function unsafe(facts = {}) {
  if (facts.quitting) return 'quitting'
  if (facts.applying) return 'applying'
  if (facts.call) return 'call'
  if (facts.ringing) return 'ringing'
  if (facts.secure) return 'secure'
  if (facts.transfer) return 'transfer'
  if (facts.recording) return 'recording'
  return null
}

// The person away: idle long enough, or the window out of sight (hidden, minimised, closed to the
// tray or the menu bar)
function away(facts = {}, idleFor = IDLE_FOR) {
  return !!facts.hidden || (Number(facts.idle) || 0) >= idleFor
}

// Whether the worker's update-status is an update that may restart by itself, else why not
function readiness(status, { platform, wall = Date.now(), failedWait = FAILED_WAIT } = {}) {
  if (platform === 'win32') return 'windows'
  if (!status || status.state !== 'ready') return 'not-ready'
  const place = status.place
  if (!place || place.kind === 'dev') return 'dev'
  if (!place.writable) return 'place'
  if (status.held) return 'held'
  if (status.staged !== true) return 'staged'
  const error = status.error
  if (error?.during === 'apply' && wall - (Number(error.at) || 0) < failedWait) return 'failed'
  return null
}

// A launch right after an update, into a version that still isn't the newest, applies the
// newest at once, on the splash (workers/lib/updates.js, the chain): its download is there and
// whole and nothing else stops it. No two hours, no countdown and no safe moment to wait for:
// nothing is open yet, and the window holds its splash until it is done
function chainDue(status, { platform, wall = Date.now(), failedWait = FAILED_WAIT } = {}) {
  if (status?.chain?.state !== 'ready') return false
  return readiness(status, { platform, wall, failedWait }) === null
}

class AutoUpdate {
  constructor({
    now,
    platform,
    readyFor = READY_FOR,
    idleFor = IDLE_FOR,
    countdown = COUNTDOWN,
    postpone = POSTPONE,
    postpones = POSTPONES,
    maxStep = MAX_STEP,
    failedWait = FAILED_WAIT
  }) {
    this.now = now
    this.platform = platform
    this.opts = { readyFor, idleFor, countdown, postpone, postpones, maxStep, failedWait }
    this.phase = 'off' // 'off' | 'waiting' | 'due' | 'countdown' | 'applying'
    this.why = 'not-ready' // why it's off
    this.version = null
    this.readyFor = 0 // awake ms the update has been ready for
    this.postponed = 0
    this.notBefore = 0 // awake ms (readyFor) before which a countdown doesn't start
    this.left = 0 // the countdown's ms left
    this.facts = {}
    this.suspended = false
    this.last = now()
  }

  // The worker's update-status. `wall` is the time it was read at, for its error's time
  status(status, wall = Date.now()) {
    const why = readiness(status, {
      platform: this.platform,
      wall,
      failedWait: this.opts.failedWait
    })
    if (why) {
      // An apply under way says 'applying' first: that one is ours, it ends in a relaunch or a
      // failure (failed() then)
      if (this.phase === 'applying' && status?.state === 'applying') return this.view()
      if (this.phase !== 'off' || this.why !== why) {
        this.phase = 'off'
        this.why = why
        this.readyFor = 0
        this.postponed = 0
        this.notBefore = 0
        this.left = 0
      }
      return this.view()
    }
    // Another version than the one counted: it counts from now
    if (this.phase !== 'off' && status.next && this.version && status.next !== this.version) {
      this.readyFor = 0
      this.postponed = 0
      this.notBefore = 0
      this.phase = 'off'
    }
    this.version = status.next || this.version
    this.why = null
    if (this.phase === 'off') this.phase = 'waiting'
    return this.view()
  }

  // What the window and main see: calls, rings, secure rooms, transfers, idle, hidden…
  see(facts) {
    this.facts = { ...this.facts, ...facts }
  }

  suspend() {
    this.suspended = true
  }

  resume() {
    this.suspended = false
    this.last = this.now()
  }

  // A look: the count moves on, and the answer is what to do: null, 'countdown' (one starts),
  // 'cancel' (one stopped), 'apply'
  tick() {
    const at = this.now()
    const step = at - this.last
    this.last = at
    const awake = this.suspended || step < 0 || step > this.opts.maxStep ? 0 : step
    if (this.phase === 'off' || this.phase === 'applying') return null
    this.readyFor += awake
    if (this.phase === 'waiting') {
      if (this.readyFor < this.opts.readyFor) return null
      this.phase = 'due'
    }
    const bad = unsafe(this.facts)
    if (this.phase === 'countdown') {
      // A call that starts, or a ring, a secure room, a transfer: it waits for the next safe
      // moment, and that isn't a Not now. The person coming back doesn't stop it
      if (bad) {
        this.phase = 'due'
        this.left = 0
        return 'cancel'
      }
      this.left -= awake
      if (this.left > 0) return null
      this.left = 0
      this.phase = 'applying'
      return 'apply'
    }
    // due
    if (bad || this.readyFor < this.notBefore || !away(this.facts, this.opts.idleFor)) return null
    this.phase = 'countdown'
    this.left = this.opts.countdown
    return 'countdown'
  }

  // Not now: to the next safe moment an hour on, while there are some left. False when it
  // can't (no countdown, or none left)
  postpone() {
    if (this.phase !== 'countdown' || !this.canPostpone()) return false
    this.postponed++
    this.phase = 'due'
    this.left = 0
    this.notBefore = this.readyFor + this.opts.postpone
    return true
  }

  canPostpone() {
    return this.postponed < this.opts.postpones
  }

  // Restart now was pressed (in the card or About), or the apply this asked for began
  applying() {
    this.phase = 'applying'
    this.left = 0
  }

  // The apply didn't go in: off until the worker says the update is ready again
  failed() {
    this.phase = 'off'
    this.why = 'failed'
    this.left = 0
  }

  // What the window shows. dueIn: awake ms until the earliest moment it may count down (0: now,
  // it waits for a safe moment)
  view() {
    const dueIn =
      this.phase === 'waiting'
        ? this.opts.readyFor - this.readyFor
        : this.phase === 'due'
          ? Math.max(0, this.notBefore - this.readyFor)
          : null
    return {
      phase: this.phase,
      why: this.phase === 'off' ? this.why : null,
      version: this.version,
      dueIn,
      left: this.phase === 'countdown' ? this.left : null,
      total: this.opts.countdown,
      canPostpone: this.canPostpone(),
      postponed: this.postponed,
      postponesLeft: Math.max(0, this.opts.postpones - this.postponed),
      waitingFor: this.phase === 'due' ? unsafe(this.facts) : null
    }
  }
}

module.exports = {
  READY_FOR,
  IDLE_FOR,
  COUNTDOWN,
  POSTPONE,
  POSTPONES,
  MAX_STEP,
  FAILED_WAIT,
  unsafe,
  away,
  readiness,
  chainDue,
  AutoUpdate
}
