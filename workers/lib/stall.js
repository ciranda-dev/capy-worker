// An update's download that stops starts again by itself. pear-runtime-updater mirrors the
// update's drive into `pear-runtime/next` with mirror-drive, which first asks for every block it
// lacks (a hypercore download range per file) and waits for all of them, with no timeout: a
// block asked of a peer whose connection went half-open (a NAT that forgot it, a relay that
// stopped forwarding) never comes, and the download stays at its last percent for good. Nothing
// in the updater notices, and a new check queues behind the one that hangs.
//
// The watchdog: while a download is under way it looks every few seconds at what came (the
// updater's bytes and files, and the bytes in the folder it writes), and when nothing came for
// STALL_MS it recovers step by step, giving each step STEP_MS to bring anything:
// 1. 'peers': the connections that were asked for blocks and served none are dropped (Hyperswarm
//    connects again to whoever is still on the update's topic) and the swarm is asked again
//    for the update's peers;
// 2. 'updater': a new updater on the same store, the hung one stopped: the blocks already in the
//    store stay, so it goes on from where it stopped;
// 3. 'restart': the partial download dropped (its blocks cleared) and started over.
// When the three fail it waits (1, 5, 15, then 60 minutes) and goes through them again. Time the
// computer slept, or spent offline, never counts. One report per stall, numbers only
const logged = require('./logged')

const STALL_MS = 2 * 60 * 1000 // nothing at all for this long while downloading: stalled
const STEP_MS = 90 * 1000 // what each step gets to bring a byte
const TICK_MS = 10 * 1000
const SLEPT_MS = 30 * 1000 // a look this late means the computer slept (timers stop asleep)
const STEPS = ['peers', 'updater', 'restart']
const ROUND_BACKOFF = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000, 60 * 60 * 1000]

const noop = () => {}

class Watchdog {
  // sample(): { got, disk, peers, bytes } — got only grows while bytes come, disk is what the
  // folder holds; recover(step): runs one step. Both may throw: the watchdog goes on
  constructor({
    sample,
    recover,
    online = () => true,
    now = Date.now,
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
    this.timers = timers
    this.onchange = onchange
    this.onreport = onreport
    this.stallMs = stallMs
    this.stepMs = stepMs
    this.tickMs = tickMs
    this.armed = false
    this.stall = null // the stall under way
    this.last = null // the last stall and how it ended, for Settings → About
    this.quietSince = 0
    this.lookedAt = 0
    this.seen = null
    this.busy = false
    this.closed = false
    this._timer = null
  }

  // A download is under way (again): watch it. Arming twice changes nothing
  arm() {
    if (this.armed || this.closed) return
    this.armed = true
    this.quietSince = this.lookedAt = this.now()
    this.seen = null
    this._next()
  }

  // The download is over: done (it landed) ends a stall as recovered by its last step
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

  close() {
    this.disarm()
    this.closed = true
  }

  _next() {
    this.timers.clearTimeout(this._timer)
    // A look that throws (a callback of the updater's that fails) is said, not thrown: a timer's
    // rejection nobody handles stops the worker
    this._timer = this.timers.setTimeout(
      () => this.look().catch(logged('update watchdog')),
      this.tickMs
    )
  }

  async look() {
    if (!this.armed || this.closed) return
    if (this.busy) return this._next()
    const at = this.now()
    const slept = at - this.lookedAt > this.tickMs + SLEPT_MS
    this.lookedAt = at
    // Asleep or offline: nothing could come, so the wait starts again from now
    if (slept || !this.online()) {
      this.quietSince = at
      if (this.stall) this.stall.stepAt = at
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
      // The first look is what the others compare with: the quiet still counts from arm()
      const came = !!this.seen && (s.got > this.seen.got || s.disk > this.seen.disk)
      this.seen = s
      if (came) {
        this.quietSince = at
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

  // A promise when it runs a step
  _quiet(at, s) {
    const stall = this.stall
    if (!stall) {
      if (at - this.quietSince < this.stallMs) return
      this.stall = {
        since: this.quietSince,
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
    // The three did nothing: report once, wait longer each round, then go through them again
    stall.round++
    stall.retryAt = at + ROUND_BACKOFF[Math.min(stall.round, ROUND_BACKOFF.length) - 1]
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
    } catch {
      // The step's own failure: the next one comes when this one's time is up
    }
    this.busy = false
    // The step may take a while (a new updater opens): its time starts when it's done
    if (this.stall === stall) stall.stepAt = this.now()
  }

  _ended(peers, bytes) {
    const at = this.now()
    const stall = this.stall
    stall.peers = peers ?? stall.peers
    stall.bytes = bytes ?? stall.bytes
    this._report(at, stall.step || stall.tried[stall.tried.length - 1] || null)
    this.last = {
      at,
      since: stall.since,
      seconds: Math.round((at - stall.since) / 1000),
      worked: stall.step || stall.tried[stall.tried.length - 1] || null
    }
    this.stall = null
  }

  _report(at, worked) {
    const stall = this.stall
    if (stall.reported) return
    stall.reported = true
    this.onreport({
      at,
      seconds: Math.round((at - stall.since) / 1000),
      peers: stall.peers,
      bytes: stall.bytes,
      steps: stall.tried.slice(),
      rounds: stall.round,
      worked
    })
  }

  // For the card and Settings → About
  status() {
    const stall = this.stall
    return {
      stalled: !!stall,
      since: stall?.since ?? null,
      step: stall?.step ?? null,
      retryAt: stall?.retryAt ?? null,
      round: stall?.round ?? 0,
      last: this.last
    }
  }
}

// What a stalled download is waiting on: the connections of the update's cores that were asked
// for blocks and served none since the stall began. Dropping them makes Hyperswarm connect again
// to whoever is still on a topic; a peer with nothing asked of it is left alone (it may carry a
// room or a call)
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
