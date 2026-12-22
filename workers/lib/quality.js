const { performance } = require('perf_hooks')

const WINDOW = 5000
const GOOD = { rtt: 350, lost: 2, jitter: 40 }
const POOR = { rtt: 600, lost: 3, jitter: 100 }
const UNEVEN = GOOD.jitter
const HOLDS = { video: 'good', lower: 'fair', voice: 'poor', none: 'poor' }
const RESTART = 50
const RESTART_PACKETS = 4096
const RESTART_FRAMES = 1000
const MAX_SAMPLES = 16384
const HOLD = 4000
const LEVELS = { good: 0, fair: 1, poor: 2 }
const TRACKS = ['camera', 'screen']

class Stream {
  constructor({ restart = RESTART } = {}) {
    this.restart = restart
    this.samples = []
    this.seen = new Set()
    this.seq = null
    this.last = null
    this.jitter = 0
    this.doubled = 0
  }

  packet(seq, at, sent = null) {
    seq = seq >>> 0
    if (this.seen.has(seq)) {
      this.doubled++
      return 'double'
    }
    let expected = 1
    let said = 'new'
    if (this.seq !== null) {
      const step = (seq - this.seq) | 0
      if (step === 0) {
        this.doubled++
        return 'double'
      }
      if (step < 0 && step >= -this.restart) {
        expected = 0
        said = 'late'
      } else if (step > this.restart || step < -this.restart) {
        this.samples = []
        this.seen.clear()
        this.last = null
        this.jitter = 0
        said = 'restart'
      } else {
        expected += step - 1
      }
    }
    if (said !== 'late') this.seq = seq
    if (sent !== null && this.last !== null && this.last.sent !== null) {
      const transit = at - this.last.at - ((sent - this.last.sent) | 0)
      this.jitter += (Math.abs(transit) - this.jitter) / 16
    }
    // a frame recovered from a later datagram has no send time to measure jitter against
    if (sent !== null) this.last = { at, sent: sent >>> 0 }
    this.samples.push({ seq, at, expected, late: said === 'late' })
    this.seen.add(seq)
    this._prune(at)
    return said
  }

  read(now) {
    this._prune(now)
    let expected = 0
    let late = 0
    for (const sample of this.samples) {
      expected += sample.expected
      if (sample.late) late++
    }
    const packets = this.samples.length
    const missing = Math.max(0, expected - packets)
    return {
      expected,
      packets,
      lost: expected > 0 ? round((missing / expected) * 100) : null,
      late,
      jitter: Math.round(this.jitter)
    }
  }

  _prune(now) {
    while (
      this.samples.length > MAX_SAMPLES ||
      (this.samples.length > 0 && now - this.samples[0].at > WINDOW)
    ) {
      this.seen.delete(this.samples.shift().seq)
    }
  }
}

class Link {
  constructor(now = () => performance.now()) {
    this.now = now
    this.audio = new Stream()
    this.datagrams = new Stream()
    this.tracks = new Map()
    this.shown = null
    this.betterSince = null
  }

  frame(seq, at = this.now(), sent = null) {
    return this.audio.packet(seq, at, sent)
  }

  datagram(seq, at = this.now()) {
    return this.datagrams.packet(seq, at)
  }

  packet(track, seq, at = this.now(), sent = null) {
    return this._track(track).packets.packet(seq, at, sent)
  }

  whole(track, seq, at = this.now()) {
    return this._track(track).frames.packet(seq, at)
  }

  forget(track) {
    this.tracks.delete(track)
  }

  _track(track) {
    let streams = this.tracks.get(track)
    if (!streams) {
      streams = {
        packets: new Stream({ restart: RESTART_PACKETS }),
        frames: new Stream({ restart: RESTART_FRAMES })
      }
      this.tracks.set(track, streams)
    }
    return streams
  }

  read(now = this.now(), rtt = null, relayed = false) {
    const audio = this.audio.read(now)
    let video = null
    for (const track of TRACKS) {
      const streams = this.tracks.get(track)
      if (!streams) continue
      const packets = streams.packets.read(now)
      const frames = streams.frames.read(now)
      const numbered = packets.packets > 0
      video = video || {}
      video[track] = {
        lost: packets.lost,
        late: numbered ? packets.late : null,
        jitter: numbered ? packets.jitter : null,
        packets: packets.packets,
        frames: frames.packets,
        dropped: Math.max(0, frames.expected - frames.packets)
      }
    }
    const videoLost = worstLoss(video)
    const jitter = audio.packets > 1 ? audio.jitter : null
    const datagramsLost = this.datagrams.read(now).lost
    let level = verdict({ rtt, lost: worse(audio.lost, videoLost), jitter })
    // the voice came through whole from the frames that ride along, but the network is losing a lot
    if (level === 'good' && over(datagramsLost, POOR.lost)) level = 'fair'
    const reading = {
      level: this._settle(level, now),
      rtt,
      lost: audio.lost,
      late: audio.late,
      jitter: audio.jitter,
      frames: audio.packets,
      datagramsLost,
      relayed: relayed === true,
      video
    }
    reading.reasons = reasons(reading)
    return reading
  }

  _settle(level, now) {
    if (level === null || this.shown === null || rank(level) > rank(this.shown)) {
      this.betterSince = null
      this.shown = level
    } else if (rank(level) < rank(this.shown)) {
      if (this.betterSince === null) this.betterSince = now
      if (now - this.betterSince >= HOLD) {
        this.betterSince = null
        this.shown = level
      }
    } else {
      this.betterSince = null
    }
    return this.shown
  }
}

function judge(rtt, lost, jitter = null) {
  if (rtt === null && lost === null && jitter === null) return null
  if (over(rtt, POOR.rtt) || over(lost, POOR.lost) || over(jitter, POOR.jitter)) return 'poor'
  const good =
    (rtt === null || rtt < GOOD.rtt) &&
    (lost === null || lost < GOOD.lost) &&
    !over(jitter, GOOD.jitter)
  return good ? 'good' : 'fair'
}

function over(value, limit) {
  return value !== null && value > limit
}

function verdict({ rtt = null, lost = null, jitter = null, holds = null } = {}) {
  const level = judge(rtt, lost, jitter)
  const rate = Object.hasOwn(HOLDS, holds) ? HOLDS[holds] : null
  return rank(rate) > rank(level) ? rate : level
}

function reasons(reading) {
  if (!reading) return []
  const out = []
  if (reading.rtt !== null && reading.rtt !== undefined && reading.rtt > GOOD.rtt) out.push('rtt')
  if (reading.lost !== null && reading.lost !== undefined && reading.lost >= GOOD.lost) {
    out.push('loss')
  }
  const videoLost = worstLoss(reading.video)
  if (videoLost !== null && videoLost >= GOOD.lost) out.push('video')
  if (reading.jitter > UNEVEN) out.push('jitter')
  if (Object.hasOwn(HOLDS, reading.holds ?? '') && reading.holds !== 'video') out.push('rate')
  if (reading.relayed) out.push('relay')
  return out
}

function worstLoss(video) {
  let out = null
  for (const track of Object.values(video || {})) out = worse(out, track.lost)
  return out
}

function worse(a, b) {
  if (a === null) return b
  if (b === null) return a
  return Math.max(a, b)
}

function worst(readings) {
  let out = null
  for (const reading of readings) {
    if (!reading) continue
    if (out === null || rank(reading.level) > rank(out.level)) out = reading
  }
  return out
}

function ofProbe({ probe = null, status = 'good', nat = null } = {}) {
  const readings = (probe?.readings || []).map((reading) => ({
    ...reading,
    level: verdict(reading)
  }))
  const links = probe?.links || []
  const online = probe?.online || 0
  const asked = probe?.asked || 0
  const answered = probe?.answered || 0
  const refused = probe?.refused || 0
  const tested = readings.length
  const worstOne = worst(readings)
  const relayedCount = tested > 0 ? readings.filter((reading) => reading.relayed).length : 0
  let route = null
  let rtt = null
  if (tested > 0) {
    route = relayedCount === 0 ? 'direct' : relayedCount === tested ? 'relay' : 'mixed'
    rtt = worstOne.rtt
  } else if (links.length > 0) {
    const relayed = links.filter((link) => link.relayed === true).length
    route = relayed === 0 ? 'direct' : relayed === links.length ? 'relay' : 'mixed'
    const known = links.map((link) => link.rtt).filter((value) => Number.isFinite(value))
    if (known.length > 0) rtt = Math.max(...known)
  } else if (nat === 'random') {
    route = 'maybe'
  }
  const offline = status === 'offline'
  const reading = {
    source: tested > 0 ? 'peers' : 'none',
    level: worstOne ? worstOne.level : offline ? 'poor' : null,
    tested,
    online,
    asked,
    answered,
    lost: worstOne ? worstOne.lost : null,
    jitter: worstOne ? worstOne.jitter : null,
    rate: worstOne ? worstOne.rate : null,
    need: worstOne ? worstOne.need : null,
    holds: worstOne ? worstOne.holds : null,
    rtt,
    route,
    relayed: relayedCount,
    status,
    nat
  }
  const why = worstOne ? reasons({ ...worstOne, relayed: false }) : []
  if (route === 'relay' || route === 'mixed') why.push('relay')
  if (offline) why.push('offline')
  if (tested === 0 && asked > 0) why.push(answered + refused < asked ? 'old' : 'busy')
  reading.reasons = why
  return reading
}

function rank(level) {
  return level === null || level === undefined ? -1 : LEVELS[level]
}

function round(value) {
  return Math.round(value * 10) / 10
}

module.exports = Link
module.exports.Stream = Stream
module.exports.MAX_SAMPLES = MAX_SAMPLES
module.exports.judge = judge
module.exports.verdict = verdict
module.exports.ofProbe = ofProbe
module.exports.reasons = reasons
module.exports.worst = worst
module.exports.rank = rank
module.exports.HOLD = HOLD
module.exports.WINDOW = WINDOW
module.exports.GOOD = GOOD
module.exports.POOR = POOR
module.exports.UNEVEN = UNEVEN
module.exports.HOLDS = HOLDS
