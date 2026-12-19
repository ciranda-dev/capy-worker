const READY_FOR = 2 * 60 * 60 * 1000
const IDLE_FOR = 3 * 60
const COUNTDOWN = 60 * 1000
const POSTPONE = 60 * 60 * 1000
const POSTPONES = 3
const MAX_STEP = 30 * 1000
const FAILED_WAIT = 60 * 60 * 1000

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

function away(facts = {}, idleFor = IDLE_FOR) {
  return !!facts.hidden || (Number(facts.idle) || 0) >= idleFor
}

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
    this.phase = 'off'
    this.why = 'not-ready'
    this.version = null
    this.readyFor = 0
    this.postponed = 0
    this.notBefore = 0
    this.left = 0
    this.facts = {}
    this.suspended = false
    this.last = now()
  }

  status(status, wall = Date.now()) {
    const why = readiness(status, {
      platform: this.platform,
      wall,
      failedWait: this.opts.failedWait
    })
    if (why) {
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
    if (bad || this.readyFor < this.notBefore || !away(this.facts, this.opts.idleFor)) return null
    this.phase = 'countdown'
    this.left = this.opts.countdown
    return 'countdown'
  }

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

  applying() {
    this.phase = 'applying'
    this.left = 0
  }

  failed() {
    this.phase = 'off'
    this.why = 'failed'
    this.left = 0
  }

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
