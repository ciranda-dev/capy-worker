const { Stream, POOR } = require('./quality')

const AUDIO_EVERY = 20
const SHAPE = { ms: 4000, audio: 32000, video: 600000, start: 300000, min: 150000, fps: 24 }
const BOUNDS = {
  ms: [1000, 6000],
  audio: [6000, 128000],
  video: [0, 2500000],
  start: [0, 2500000],
  min: [0, 2500000],
  fps: [1, 30]
}
const LAYOUT = { audio: 20, video: 29, fragment: 991, body: 17 }
const MAX_DATAGRAMS = 4096
const STREAMS = 2
const MAX_JITTER = 60000

function shapeOf(given = null) {
  const out = { ...SHAPE }
  for (const field of Object.keys(SHAPE)) {
    const value = given && given[field]
    if (!Number.isFinite(value)) continue
    const [low, high] = BOUNDS[field]
    out[field] = Math.round(Math.min(high, Math.max(low, value)))
  }
  out.start = Math.min(out.start, out.video)
  out.min = Math.min(out.min, out.start)
  return out
}

function scheduleOf(shape, video = shape.video) {
  const out = []
  const audioBytes = Math.round(shape.audio / 8 / (1000 / AUDIO_EVERY))
  for (let at = 0; at < shape.ms; at += AUDIO_EVERY) {
    out.push({ at, stream: 0, size: sized(LAYOUT.audio + audioBytes) })
  }
  if (video > 0) {
    const frame = Math.round(video / 8 / shape.fps)
    const every = 1000 / shape.fps
    for (let i = 0; i * every < shape.ms; i++) {
      const at = Math.round(i * every)
      for (let left = frame; left > 0; left -= LAYOUT.fragment) {
        out.push({ at, stream: 1, size: sized(LAYOUT.video + Math.min(left, LAYOUT.fragment)) })
      }
    }
  }
  out.sort((a, b) => a.at - b.at || a.stream - b.stream)
  return out.slice(0, MAX_DATAGRAMS)
}

function sized(size) {
  return Math.max(LAYOUT.audio + LAYOUT.body, size)
}

function needOf(shape, video = shape.video) {
  const one = { ...shape, ms: 1000 }
  return scheduleOf(one, video).reduce((sum, item) => sum + item.size, 0) * 8
}

function holdsOf(rate, shape) {
  if (!Number.isFinite(rate)) return null
  const fits = (video) => rate >= needOf(shape, video) * (1 - POOR.lost / 100)
  if (shape.video > 0 && fits(shape.video)) return 'video'
  if (shape.video > 0 && fits(shape.min)) return 'lower'
  if (fits(0)) return 'voice'
  return 'none'
}

class Tally {
  constructor() {
    this.streams = [new Stream(), new Stream({ restart: 4096 })]
    this.seen = [new Set(), new Set()]
    this.packets = [0, 0]
    this.echoed = [0, 0]
    this.bytes = 0
    this.returned = 0
    this.first = null
    this.last = null
  }

  take(stream, seq, at, sent, size) {
    if (stream < 0 || stream >= STREAMS || this.seen[stream].has(seq)) return false
    this.seen[stream].add(seq)
    this.streams[stream].packet(seq, at, sent)
    this.packets[stream]++
    this.bytes += size
    if (this.first === null) this.first = at
    this.last = at
    return true
  }

  echo(stream, size) {
    this.echoed[stream]++
    this.returned += size
  }

  get jitter() {
    return Math.round(this.streams[0].jitter)
  }

  get span() {
    return this.first === null ? 0 : this.last - this.first + AUDIO_EVERY
  }

  read() {
    return {
      packets: [...this.packets],
      echoed: [...this.echoed],
      jitter: this.jitter,
      bytes: this.bytes,
      returned: this.returned,
      span: this.span
    }
  }
}

function tallyOf(message) {
  if (!message || typeof message !== 'object') return null
  const counts = (list) =>
    Array.isArray(list) && list.length === STREAMS && list.every(isCount) ? list : null
  const packets = counts(message.packets)
  const echoed = counts(message.echoed)
  if (!packets || !echoed) return null
  if (![message.jitter, message.bytes, message.returned, message.span].every(isCount)) return null
  return {
    packets,
    echoed,
    jitter: Math.min(MAX_JITTER, message.jitter),
    bytes: message.bytes,
    returned: message.returned,
    span: message.span
  }
}

function isCount(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff
}

function readingOf({ shape, sent, tally = null, back, rtt = null, relayed = false }) {
  const need = needOf(shape)
  const sendSpan = Math.max(sent.span, AUDIO_EVERY)
  const rateOf = (bytes, span) => Math.round((bytes * 8 * 1000) / Math.max(sendSpan, span))
  const shareOf = (bytes, of, span) =>
    of > 0 ? Math.min(1, bytes / of) * (sendSpan / Math.max(sendSpan, span)) : 0
  let up = null
  let down = null
  let lost
  let jitter = back.packets[0] > 1 ? back.jitter : null
  let rate
  let share
  const came = sum(back.packets)
  if (tally) {
    const got = tally.packets.map((count, s) => clamp(count, back.packets[s], sent.packets[s]))
    const echoed = tally.echoed.map((count, s) => clamp(count, back.packets[s], got[s]))
    const bytes = clamp(tally.bytes, back.bytes, sent.bytes)
    const returned = clamp(tally.returned, back.bytes, bytes)
    up = {
      lost: percent(sum(sent.packets) - sum(got), sum(sent.packets)),
      jitter: got[0] > 1 ? tally.jitter : null,
      rate: rateOf(bytes, tally.span)
    }
    down = {
      lost: percent(sum(echoed) - came, sum(echoed)),
      jitter,
      rate: rateOf(back.bytes, back.span)
    }
    lost = worse(up.lost, down.lost)
    jitter = worse(up.jitter, jitter)
    rate = Math.min(up.rate, down.rate)
    share = Math.min(
      shareOf(bytes, sent.bytes, tally.span),
      shareOf(back.bytes, returned, back.span)
    )
  } else {
    lost = percent(sum(sent.packets) - came, sum(sent.packets))
    rate = rateOf(back.bytes, back.span)
    share = shareOf(back.bytes, sent.bytes, back.span)
  }
  return {
    lost,
    jitter,
    rate,
    need,
    holds: holdsOf(need * share, shape),
    rtt: Number.isFinite(rtt) ? rtt : null,
    relayed: relayed === true,
    up,
    down
  }
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value))
}

function percent(missing, total) {
  if (!(total > 0)) return null
  return Math.round((Math.max(0, missing) / total) * 1000) / 10
}

function worse(a, b) {
  if (a === null) return b
  if (b === null) return a
  return Math.max(a, b)
}

function sum(values) {
  return values.reduce((total, value) => total + value, 0)
}

module.exports = {
  SHAPE,
  BOUNDS,
  LAYOUT,
  AUDIO_EVERY,
  MAX_DATAGRAMS,
  shapeOf,
  scheduleOf,
  needOf,
  holdsOf,
  Tally,
  tallyOf,
  readingOf
}
