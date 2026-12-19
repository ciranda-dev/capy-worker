// A call's diagnostics on this device: once a second while you're in a call, one line
// with what this device measured then, for a bug report about a call that went badly. Kept in
// memory only, for the call going on or the last one (KEEP_AFTER after it ended), and never
// sent: Help & feedback's preview shows it inside the network's summary, and it leaves this
// device only in a report the person sends (feedback.js checks every line again). Nothing in
// it says who or where: no key, no name, no address, only words and numbers.
//
// Each line: seconds since you joined, the route of the worst link ('direct', 'relay' or '-'
// with nobody connected), its level ('good', 'fair', 'poor' or '-'), and then the measures
// that are known, each as name=value: rtt (ms, the UDX stream's own round trip), lost (% of
// the audio frames), video (% of the video datagrams, the worst track), jitter (ms, RFC 3550,
// the audio's), send (kbps of media this device handed to its connections), lag (ms: the
// longest this worker's event loop was late in that second) and links (connections in the
// call); then what the window said of its own camera and shared screen that
// second, cam= and scr= as frames read/encoded/dropped per second (read from the track, put out
// by the encoder, and left out because the encoder was behind or refused one; the frames a big
// call or nobody watching leaves out on purpose are neither), and `hidden` when the page was
// hidden (Chromium throttles it) and `minimized` when its window was minimized or hidden away,
// as main says; a second the window said nothing has none of them, which is itself the sign of a
// window that stalls; then (7B) catchup=<ms>/<primed|cold> once, when a "Catch me up"
// card wrote in that second: the time from asking the model to its first token, measured in the
// AI worker (workers/qvac.js), and whether the call's transcript had been read ahead into its cache
// before you joined; then the words of the AI jobs the window had waiting or running: asr, llm,
// nmt. Every one of them is measured where it says: quality.js, presence.js's own count of the
// bytes it sent, LagMeter below, the window's capture loop (renderer/js/media/camera.js), the AI
// worker and the window's AI client (renderer/js/ai.js).
const EVERY = 50 // ms between the lag meter's beats
const KEEP = 15 * 60 // lines kept: the last 15 minutes of a call
const KEEP_AFTER = 10 * 60 * 1000 // ms a call's log stays after it ended, for a report
const BUSY = ['asr', 'llm', 'nmt']
const MAX_RATE = 99999 // frames a second a line may say
const MAX_SPAN = 60000 // ms a window's count may cover
const MAX_TTFT = 999999 // ms to a first token a line may say

// How late this thread's event loop runs: a timer set for every EVERY ms, and how much later
// than that it fires. read() says the most it was late since the last read, and starts over
class LagMeter {
  constructor({ every = EVERY, now = Date.now, timers = globalThis } = {}) {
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

  // The most it was late since the last read, in ms, or null when it isn't running. The beat
  // that is late now counts too: a loop stuck at this moment is late already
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
  constructor({ now = Date.now, keep = KEEP, keepAfter = KEEP_AFTER } = {}) {
    this.now = now
    this.keep = keep
    this.keepAfter = keepAfter
    this.lines = []
    this.startedAt = null
    this.endedAt = null
    this.sent = null // { bytes, at } of the last line, for the send rate
    this.busy = { asr: false, llm: false, nmt: false }
    this.frames = null // what the window said of its video since the last line
    this.ai = null // a catch-up's first token since the last line, [ms, 'primed' | 'cold']
  }

  // A call begins: the log of the one before goes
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

  // What the window's AI client has waiting or running ({ asr, llm, nmt }, booleans)
  setBusy(busy = {}) {
    for (const kind of BUSY) this.busy[kind] = busy?.[kind] === true
  }

  // What the window says of its video: `camera` and `screen`, each { read, encoded,
  // dropped, ms } counted over its last `ms` (null: that track is off), `hidden` (the page) and
  // `minimized` (its window). The next line says it, once
  // `backdrop`, the background effect on the camera: { p50, p95 } ms a frame (measured,
  // the GPU waited for), its quality level 0-3 and the frames it dropped since it started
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

  // (7B): a "Catch me up" card wrote: `catchUp` { ttftMs, primed }, the AI worker's measure
  // of its first token and whether it started from the transcript read ahead. The next line says it
  setAi({ catchUp = null } = {}) {
    const ms = catchUp?.ttftMs
    if (!Number.isInteger(ms) || ms < 0 || ms > MAX_TTFT) return
    this.ai = [ms, catchUp.primed === true ? 'primed' : 'cold']
  }

  // One second of the call: `readings`, quality.js's of each link in it; `sentBytes`, the
  // media bytes presence.js handed to its connections so far; `lag`, LagMeter's read()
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

  // For a report: { ongoing, lines } of the call going on or just ended, else null
  summary() {
    if (this.startedAt === null || this.lines.length === 0) return null
    if (this.endedAt !== null && this.now() - this.endedAt > this.keepAfter) return null
    return { ongoing: this.endedAt === null, lines: [...this.lines] }
  }
}

// The reading that says how the call goes: the worst level, and the longer round trip on a tie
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

// A track's counts as frames a second, [read, encoded, dropped], or null for one that says nothing
function ratesOf(track) {
  if (!track || typeof track !== 'object') return null
  const { ms } = track
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_SPAN) return null
  const counts = [track.read, track.encoded, track.dropped]
  if (!counts.every((count) => Number.isInteger(count) && count >= 0)) return null
  return counts.map((count) => Math.min(MAX_RATE, Math.round((count * 1000) / ms)))
}

// The effect's numbers as [p50, p95, level, dropped], or null for one that says nothing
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

// A line as a report may carry it (feedback.js): this file's words and numbers, nothing else
const LINE =
  /^\d{1,6} (direct|relay|-) (good|fair|poor|-)( (rtt|lost|video|jitter|send|lag|links)=\d{1,7}(\.\d)?)*( (cam|scr)=\d{1,5}\/\d{1,5}\/\d{1,5})*( bg=\d{1,5}\/\d{1,5}\/\d\/\d{1,5})?( hidden)?( minimized)?( catchup=\d{1,6}\/(primed|cold))?( (asr|llm|nmt))*$/

function isLine(line) {
  return typeof line === 'string' && line.length <= 240 && LINE.test(line)
}

module.exports = { CallLog, LagMeter, isLine, EVERY, KEEP, KEEP_AFTER }
