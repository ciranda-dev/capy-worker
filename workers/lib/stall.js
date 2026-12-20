const { performance } = require('perf_hooks')
const logged = require('./logged')

const STALL_MS = 2 * 60 * 1000
const STEP_MS = 90 * 1000
const TICK_MS = 10 * 1000
const SLEPT_MS = 30 * 1000
const STEPS = ['peers', 'updater', 'restart']
const ROUND_BACKOFF = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000, 60 * 60 * 1000]

const noop = () => {}

class Watchdog {
  constructor({
    sample,
    recover,
    online = () => true,
    now = Date.now,
    mono = () => performance.now(),
    timers = { setTimeout, clearTimeout },
    onchange = noop,
    onreport = noop,
    stallMs = STALL_MS,
    stepMs = STEP_MS,
    tickMs = TICK_MS
  }) {
    this.sample = sample
    this.recover = recover
    this.online = online
    this.now = now
    this.mono = mono
    this.timers = timers
    this.onchange = onchange
    this.onreport = onreport
    this.stallMs = stallMs
    this.stepMs = stepMs
    this.tickMs = tickMs
    this.armed = false
    this.stall = null
    this.last = null
    this.quietSince = 0
    this.quietAt = 0
    this.lookedAt = 0
    this.lookedWall = 0
    this.seen = null
    this.busy = false
    this.closed = false
    this._timer = null
  }

  arm() {
    if (this.armed || this.closed) return
    this.armed = true
    this.lookedAt = this.mono()
    this.lookedWall = this.now()
    this._quietFrom(this.lookedAt)
    this.seen = null
    this._next()
  }

  disarm({ done = false } = {}) {
    this.timers.clearTimeout(this._timer)
    this._timer = null
    this.armed = false
    if (this.stall) {
      if (done) this._ended(this.stall.peers, this.stall.bytes)
      else this.stall = null
      this.onchange(this.status())
    }
  }

  woke() {
    if (this.armed) this._woke(this.mono())
  }

  close() {
    this.disarm()
    this.closed = true
  }

  _next() {
    this.timers.clearTimeout(this._timer)
    // a throw here would be an unhandled timer rejection that stops the worker
    this._timer = this.timers.setTimeout(
      () => this.look().catch(logged('update watchdog')),
      this.tickMs
    )
  }

  async look() {
    if (!this.armed || this.closed) return
    if (this.busy) return this._next()
    const at = this.mono()
    const wall = this.now()
    const ran = at - this.lookedAt
    // macOS and Linux stop the monotonic clock in sleep; the wall clock running ahead only restarts a wait
    const slept = ran > this.tickMs + SLEPT_MS || wall - this.lookedWall - ran > SLEPT_MS
    this.lookedAt = at
    this.lookedWall = wall
    if (slept) {
      this._woke(at)
      return this._next()
    }
    if (!this.online()) {
      this._waitAgain(at)
      return this._next()
    }
    let s = null
    try {
      s = await this.sample()
    } catch {
      s = null
    }
    if (!this.armed || this.closed) return
    if (s) {
      const came = !!this.seen && (s.got > this.seen.got || s.disk > this.seen.disk)
      this.seen = s
      if (came) {
        this._quietFrom(at)
        if (this.stall) {
          this._ended(s.peers, s.bytes)
          this.onchange(this.status())
        }
        return this._next()
      }
    }
    await this._quiet(at, s)
    if (this.armed && !this.closed) this._next()
  }

  _quiet(at, s) {
    const stall = this.stall
    if (!stall) {
      if (at - this.quietSince < this.stallMs) return
      this.stall = {
        since: this.quietAt,
        quietSince: this.quietSince,
        step: null,
        stepAt: at,
        tried: [],
        round: 0,
        retryAt: null,
        peers: s?.peers ?? 0,
        bytes: s?.bytes ?? 0,
        reported: false
      }
      return this._step(0, at)
    }
    if (stall.retryAt !== null) {
      if (at >= stall.retryAt) return this._step(0, at)
      return
    }
    if (at - stall.stepAt < this.stepMs) return
    const i = STEPS.indexOf(stall.step) + 1
    if (i < STEPS.length) return this._step(i, at)
    stall.round++
    stall.retryAt = at + backoff(stall.round)
    stall.step = null
    if (s) {
      stall.peers = s.peers
      stall.bytes = s.bytes
    }
    this._report(at, null)
    this.onchange(this.status())
  }

  async _step(i, at) {
    const stall = this.stall
    stall.step = STEPS[i]
    stall.stepAt = at
    stall.retryAt = null
    stall.tried.push(STEPS[i])
    this.onchange(this.status())
    this.busy = true
    try {
      await this.recover(STEPS[i])
    } catch {}
    this.busy = false
    if (this.stall === stall) stall.stepAt = this.mono()
  }

  _ended(peers, bytes) {
    const at = this.mono()
    const stall = this.stall
    stall.peers = peers ?? stall.peers
    stall.bytes = bytes ?? stall.bytes
    this._report(at, stall.step || stall.tried[stall.tried.length - 1] || null)
    this.last = {
      at: this.now(),
      since: stall.since,
      seconds: Math.round((at - stall.quietSince) / 1000),
      worked: stall.step || stall.tried[stall.tried.length - 1] || null
    }
    this.stall = null
  }

  _report(at, worked) {
    const stall = this.stall
    if (stall.reported) return
    stall.reported = true
    this.onreport({
      at: this.now(),
      seconds: Math.round((at - stall.quietSince) / 1000),
      peers: stall.peers,
      bytes: stall.bytes,
      steps: stall.tried.slice(),
      rounds: stall.round,
      worked
    })
  }

  _waitAgain(at) {
    this._quietFrom(at)
    if (this.stall) this.stall.stepAt = at
  }

  _woke(at) {
    this.lookedAt = at
    this.lookedWall = this.now()
    this._waitAgain(at)
    const stall = this.stall
    if (!stall) return
    stall.since = this.quietAt
    stall.quietSince = at
    if (stall.retryAt !== null) stall.retryAt = at + backoff(stall.round)
    this.onchange(this.status())
  }

  _quietFrom(at) {
    this.quietSince = at
    this.quietAt = this.now()
  }

  status() {
    const stall = this.stall
    return {
      stalled: !!stall,
      since: stall?.since ?? null,
      step: stall?.step ?? null,
      retryAt:
        stall && stall.retryAt !== null
          ? Math.round(this.now() + stall.retryAt - this.mono())
          : null,
      round: stall?.round ?? 0,
      last: this.last
    }
  }
}

function backoff(round) {
  return ROUND_BACKOFF[Math.min(round, ROUND_BACKOFF.length) - 1]
}

function stuckStreams(cores) {
  const streams = new Set()
  for (const core of cores) {
    for (const peer of core?.peers || []) {
      if (peer.inflight > 0 && peer.stream && !peer.stream.destroyed) streams.add(peer.stream)
    }
  }
  return [...streams]
}

module.exports = {
  STALL_MS,
  STEP_MS,
  TICK_MS,
  SLEPT_MS,
  STEPS,
  ROUND_BACKOFF,
  Watchdog,
  stuckStreams
}
