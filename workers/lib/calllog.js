const { performance } = require('perf_hooks')

const EVERY = 50
const KEEP = 15 * 60
const KEEP_AFTER = 10 * 60 * 1000
const BUSY = ['asr', 'llm', 'nmt']
const MAX_RATE = 99999
const MAX_SPAN = 60000
const MAX_TTFT = 999999

class LagMeter {
  constructor({ every = EVERY, now = () => performance.now(), timers = globalThis } = {}) {
    this.every = every
    this.now = now
    this.timers = timers
    this.timer = null
    this.last = 0
    this.worst = 0
  }

  get running() {
    return this.timer !== null
  }

  start() {
    if (this.timer !== null) return
    this.last = this.now()
    this.worst = 0
    this.timer = this.timers.setInterval(() => this.beat(), this.every)
  }

  beat() {
    const now = this.now()
    const late = Math.max(0, now - this.last - this.every)
    if (late > this.worst) this.worst = late
    this.last = now
  }

  read() {
    if (this.timer === null) return null
    const now = this.now()
    const pending = Math.max(0, now - this.last - this.every)
    const out = Math.round(Math.max(this.worst, pending))
    this.worst = 0
    return out
  }

  stop() {
    if (this.timer === null) return
    this.timers.clearInterval(this.timer)
    this.timer = null
  }
}

class CallLog {
  constructor({ now = () => performance.now(), keep = KEEP, keepAfter = KEEP_AFTER } = {}) {
    this.now = now
    this.keep = keep
    this.keepAfter = keepAfter
    this.lines = []
    this.startedAt = null
    this.endedAt = null
    this.sent = null
    this.busy = { asr: false, llm: false, nmt: false }
    this.frames = null
    this.ai = null
  }

  start() {
    this.lines = []
    this.startedAt = this.now()
    this.endedAt = null
    this.sent = null
    this.frames = null
    this.ai = null
  }

  end() {
    if (this.startedAt !== null && this.endedAt === null) this.endedAt = this.now()
  }

  setBusy(busy = {}) {
    for (const kind of BUSY) this.busy[kind] = busy?.[kind] === true
  }

  setFrames({
    camera = null,
    screen = null,
    backdrop = null,
    hidden = false,
    minimized = false
  } = {}) {
    this.frames = {
      cam: ratesOf(camera),
      scr: ratesOf(screen),
      bg: effectOf(backdrop),
      hidden: hidden === true,
      minimized: minimized === true
    }
  }

  setAi({ catchUp = null } = {}) {
    const ms = catchUp?.ttftMs
    if (!Number.isInteger(ms) || ms < 0 || ms > MAX_TTFT) return
    this.ai = [ms, catchUp.primed === true ? 'primed' : 'cold']
  }

  add({ readings = [], sentBytes = null, lag = null } = {}) {
    if (this.startedAt === null || this.endedAt !== null) return null
    const now = this.now()
    const worst = worstOf(readings)
    const parts = [String(Math.max(0, Math.round((now - this.startedAt) / 1000)))]
    parts.push(worst ? (worst.relayed ? 'relay' : 'direct') : '-')
    parts.push(worst && worst.level ? worst.level : '-')
    if (worst) {
      measure(parts, 'rtt', worst.rtt, 0)
      measure(parts, 'lost', worst.lost, 1)
      measure(parts, 'video', videoLost(worst.video), 1)
      measure(parts, 'jitter', worst.jitter, 0)
    }
    if (Number.isFinite(sentBytes)) {
      if (this.sent !== null && now > this.sent.at && sentBytes >= this.sent.bytes) {
        const kbps = ((sentBytes - this.sent.bytes) * 8) / (now - this.sent.at)
        measure(parts, 'send', kbps, 0)
      }
      this.sent = { bytes: sentBytes, at: now }
    }
    measure(parts, 'lag', lag, 0)
    parts.push('links=' + readings.filter(Boolean).length)
    const frames = this.frames
    this.frames = null
    if (frames) {
      if (frames.cam) parts.push('cam=' + frames.cam.join('/'))
      if (frames.scr) parts.push('scr=' + frames.scr.join('/'))
      if (frames.bg) parts.push('bg=' + frames.bg.join('/'))
      if (frames.hidden) parts.push('hidden')
      if (frames.minimized) parts.push('minimized')
    }
    if (this.ai) parts.push('catchup=' + this.ai.join('/'))
    this.ai = null
    for (const kind of BUSY) if (this.busy[kind]) parts.push(kind)
    const line = parts.join(' ')
    this.lines.push(line)
    if (this.lines.length > this.keep) this.lines.splice(0, this.lines.length - this.keep)
    return line
  }

  summary() {
    if (this.startedAt === null || this.lines.length === 0) return null
    if (this.endedAt !== null && this.now() - this.endedAt > this.keepAfter) return null
    return { ongoing: this.endedAt === null, lines: [...this.lines] }
  }
}

function worstOf(readings) {
  let out = null
  for (const reading of readings) {
    if (!reading) continue
    if (out === null || rankOf(reading) > rankOf(out)) out = reading
  }
  return out
}

const RANK = { good: 0, fair: 1, poor: 2 }

function rankOf(reading) {
  const level = RANK[reading.level] ?? -1
  return level * 100000 + (Number.isFinite(reading.rtt) ? Math.min(reading.rtt, 99999) : 0)
}

function videoLost(video) {
  let out = null
  for (const track of Object.values(video || {})) {
    if (Number.isFinite(track?.lost)) out = out === null ? track.lost : Math.max(out, track.lost)
  }
  return out
}

function ratesOf(track) {
  if (!track || typeof track !== 'object') return null
  const { ms } = track
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_SPAN) return null
  const counts = [track.read, track.encoded, track.dropped]
  if (!counts.every((count) => Number.isInteger(count) && count >= 0)) return null
  return counts.map((count) => Math.min(MAX_RATE, Math.round((count * 1000) / ms)))
}

function effectOf(effect) {
  if (!effect || typeof effect !== 'object') return null
  const { p50, p95, level, dropped } = effect
  const ms = (value) => Number.isFinite(value) && value >= 0 && value < 100000
  if (!ms(p50) || !ms(p95)) return null
  if (!Number.isInteger(level) || level < 0 || level > 9) return null
  if (!Number.isInteger(dropped) || dropped < 0) return null
  return [Math.round(p50), Math.round(p95), level, Math.min(MAX_RATE, dropped)]
}

function measure(parts, name, value, digits) {
  if (!Number.isFinite(value) || value < 0) return
  const scale = 10 ** digits
  parts.push(name + '=' + Math.round(value * scale) / scale)
}

const LINE =
  /^\d{1,6} (direct|relay|-) (good|fair|poor|-)( (rtt|lost|video|jitter|send|lag|links)=\d{1,7}(\.\d)?)*( (cam|scr)=\d{1,5}\/\d{1,5}\/\d{1,5})*( bg=\d{1,5}\/\d{1,5}\/\d\/\d{1,5})?( hidden)?( minimized)?( catchup=\d{1,6}\/(primed|cold))?( (asr|llm|nmt))*$/

function isLine(line) {
  return typeof line === 'string' && line.length <= 240 && LINE.test(line)
}

module.exports = { CallLog, LagMeter, isLine, EVERY, KEEP, KEEP_AFTER }
