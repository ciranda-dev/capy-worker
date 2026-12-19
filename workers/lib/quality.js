// How good a connection in a call is. Measured on this device, from what is already
// there: the round-trip time of the connection's UDX stream (stream.rtt, in ms) and the
// numbered packets presence.js reads off the connection. Every audio frame, and since 1.0.8
// every video datagram (a fragment of a frame), carries a sequence number of its own stream,
// so the receiver knows which ones came, which never came (the gaps), which came late (after a
// later one) and which came twice; and the sender's clock in ms, so jitter is RFC 3550's: how
// much the time between two arrivals differs from the time between their sending. The two
// clocks are never compared with each other, only each one's steps, so no delay is read from
// them. Video frames are counted too: the ones handed whole to the decoder and the ones dropped
// (a fragment never came, or the frame was too late to use). Nothing is sent for it: no message,
// nothing in the room's log, so a secure room is unaffected.
//
// The thresholds (verdict(), one function for a link in a call, the lobby's test and the Test
// button), set by what this app's call needs:
// - loss, the audio frames' or the video datagrams', whichever is worse: good under 2%, poor over
//   3%. The voice has no in-band FEC (renderer/js/media/voice.js), so every lost frame is a gap
//   the decoder fills; and a camera frame at its best is four datagrams, so at 3% one frame in
//   nine never comes whole and the picture freezes until the next keyframe (asked for at most every
//   2 s, adapt.js). Past that the camera has to go: poor. (It was poor over 8% until 1.0.12.)
// - jitter, RFC 3550's of the audio: good up to 40 ms, poor over 100. Playback starts with 60 ms
//   of audio queued (renderer/js/media/worklets/playback.js) and grows the queue to 200 ms when
//   the voice comes late: up to 40 ms the start holds it, past 100 ms not even the longest queue
//   does, and voices cut out. (40 ms was already when the call said the audio is uneven.)
// - the round trip, a minor input: green under 350 ms, red over 600. set for real
//   distances (Vietnam to Brazil direct is some 300-380 ms, which a call carries fine: it was red
//   over 400 and so-so from 150), so a long way alone is never worse than so-so until it is so long
//   that people talk over each other.
// - before a call, the rate that got through (probe.js holdsOf): the camera at its best, so-so when
//   only a lower quality fits, poor when not even the camera at its lowest does.
const WINDOW = 5000 // ms: the last few seconds
const GOOD = { rtt: 350, lost: 2, jitter: 40 } // under these (the jitter: up to it): good
const POOR = { rtt: 600, lost: 3, jitter: 100 } // over these: poor
const UNEVEN = GOOD.jitter // ms of audio jitter: the frames arrive unevenly
// What the rate that got through before a call says (probe.js holdsOf)
const HOLDS = { video: 'good', lower: 'fair', voice: 'poor', none: 'poor' }
// A jump of more than this in the sequence numbers: the sender started over (a new call, a
// new device in it), so nothing was lost. Audio frames come 50 a second; a video keyframe can
// be a thousand datagrams, and a camera that stops for a while numbers its frames on from
// where it was
const RESTART = 50
const RESTART_PACKETS = 4096
const RESTART_FRAMES = 1000
// Packets kept per stream at most, whatever comes in the window: a screen's frames at their
// biggest are a few thousand datagrams a second, and a modified app flooding numbered
// datagrams keeps this much memory and no more
const MAX_SAMPLES = 16384
// A link that was judged worse stays so until it has read better for this long (ms), so the
// signal doesn't flap between two colours on a link that sits on the line between them
const HOLD = 4000
const LEVELS = { good: 0, fair: 1, poor: 2 }
const TRACKS = ['camera', 'screen']

// One stream of numbered packets from one sender: what came of it in the window, and how
// unevenly. Pure: the clock is passed in, so brittle runs it in milliseconds
class Stream {
  constructor({ restart = RESTART } = {}) {
    this.restart = restart
    this.samples = [] // { seq, at, expected, late } of the packets in the window, as they came
    this.seen = new Set() // their sequence numbers, to know one that comes twice
    this.seq = null // the highest sequence number so far
    this.last = null // { at, sent } of the last packet that came, for the jitter
    this.jitter = 0 // RFC 3550: how unevenly the packets arrive against how they were sent, ms
    this.doubled = 0 // packets that came twice, ever
  }

  // A packet arrived: its sequence number, when it got here on this device's clock, and when it
  // was sent on the sender's (u32 ms, or null when the sender doesn't say). Returns 'new',
  // 'late' (after a later one), 'double' or 'restart'
  packet(seq, at, sent = null) {
    seq = seq >>> 0
    if (this.seen.has(seq)) {
      this.doubled++
      return 'double'
    }
    let expected = 1
    let said = 'new'
    if (this.seq !== null) {
      // Signed: the packets come over unordered messages, so one can arrive after the next
      const step = (seq - this.seq) | 0
      if (step === 0) {
        // The last one again, after the window let go of it
        this.doubled++
        return 'double'
      }
      if (step < 0 && step >= -this.restart) {
        // A late one: it was counted as missing when the next came, and it is here after all
        expected = 0
        said = 'late'
      } else if (step > this.restart || step < -this.restart) {
        // The sender started over: nothing is lost, and the old packets don't count
        this.samples = []
        this.seen.clear()
        this.last = null
        this.jitter = 0
        said = 'restart'
      } else {
        expected += step - 1 // the packets that never came
      }
    }
    if (said !== 'late') this.seq = seq
    if (sent !== null && this.last !== null && this.last.sent !== null) {
      const transit = at - this.last.at - ((sent - this.last.sent) | 0)
      this.jitter += (Math.abs(transit) - this.jitter) / 16
    }
    this.last = { at, sent: sent === null ? null : sent >>> 0 }
    this.samples.push({ seq, at, expected, late: said === 'late' })
    this.seen.add(seq)
    this._prune(at)
    return said
  }

  // What came in the window: { expected, packets, lost (%, or null), late, jitter }
  read(now) {
    this._prune(now)
    let expected = 0
    let late = 0
    for (const sample of this.samples) {
      expected += sample.expected
      if (sample.late) late++
    }
    const packets = this.samples.length
    // A late one whose gap was counted before the window began can make more come than were
    // missed: that is none lost, not fewer than none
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

// One connection to one person in the call: their audio, the datagrams of each video track
// and that track's frames
class Link {
  constructor(now = Date.now) {
    this.now = now
    this.audio = new Stream()
    this.tracks = new Map() // 'camera' | 'screen' -> { packets: Stream, frames: Stream }
    this.shown = null // the level this link says, which is slower to improve than to worsen
    this.betterSince = null // since when the reading has been better than the one shown
  }

  // A frame of audio arrived: its sequence number, when it got here and the sender's clock
  frame(seq, at = this.now(), sent = null) {
    return this.audio.packet(seq, at, sent)
  }

  // A datagram of a video track arrived, with its own sequence number (1.0.8 senders only:
  // older ones number the frames, not the datagrams)
  packet(track, seq, at = this.now(), sent = null) {
    return this._track(track).packets.packet(seq, at, sent)
  }

  // A video frame was put back together whole and handed on to be decoded; the frame numbers
  // that never get here are the frames dropped
  whole(track, seq, at = this.now()) {
    return this._track(track).frames.packet(seq, at)
  }

  // This side stopped taking that video track (presence-media.js takeVideo): what came of it is
  // forgotten, so the numbers the sender went on with meanwhile are a start, never a loss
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

  // What this link is like now: { level, rtt, lost, late, jitter, frames, relayed, video,
  // reasons }. level is 'good', 'fair', 'poor', or null when nothing is known of it yet; lost,
  // late, jitter and frames are the audio's; video is { camera, screen } (a track only once
  // some of it came): { lost, late, jitter, packets, frames, dropped }, where lost, late and
  // jitter are null from a sender that doesn't number its datagrams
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
    // The audio's jitter counts once some of it came in the window (a muted mic sends none)
    const jitter = audio.packets > 1 ? audio.jitter : null
    const reading = {
      level: this._settle(verdict({ rtt, lost: worse(audio.lost, videoLost), jitter }), now),
      rtt,
      lost: audio.lost,
      late: audio.late,
      jitter: audio.jitter,
      frames: audio.packets,
      relayed: relayed === true,
      video
    }
    reading.reasons = reasons(reading)
    return reading
  }

  // The level to say: a worse one at once, a better one only after it has held for a while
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

// Green under 350 ms, 2% lost and up to 40 ms of jitter; red over 600 ms, 3% lost or 100 ms of
// jitter; so-so in between. What isn't known (null) doesn't count against it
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

// The one verdict: of a link in a call (Link#read: its round trip, loss and jitter) and of
// the test before one (ofProbe: the same, and which of the call's qualities the rate that got
// through carries, probe.js holdsOf). The worse of the two
function verdict({ rtt = null, lost = null, jitter = null, holds = null } = {}) {
  const level = judge(rtt, lost, jitter)
  const rate = Object.hasOwn(HOLDS, holds) ? HOLDS[holds] : null
  return rank(rate) > rank(level) ? rate : level
}

// Why a link is like this, in codes the view words: 'rtt' (a long round trip), 'loss' (audio
// frames lost; before a call, what the test sent), 'video' (video datagrams lost), 'jitter'
// (audio arriving unevenly), 'rate' (before a call: the camera at its best didn't get through)
// and 'relay'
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

// The most lost of a reading's video tracks, or null when none is numbered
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

// The worst of some readings: the one that decides how the call is going for this device
function worst(readings) {
  let out = null
  for (const reading of readings) {
    if (!reading) continue
    if (out === null || rank(reading.level) > rank(out.level)) out = reading
  }
  return out
}

// What the lobby, its Test button and the call's card while you're alone in it say,
// from a test that looks like a call (probe.js, presence-probe.js `probe`): `probe` is { online
// (people of the room online, not you), asked, answered, refused, readings: [readingOf's, one per
// person who took the test], links: [{ rtt, relayed }] of the people asked }, or null when it
// couldn't run; `status` and `nat` are the network's own words (network.js).
// - With readings: each is judged by verdict(), the same as a link in a call, and the worst one
//   speaks, as your own card in a call is the worst of your links. source 'peers'
// - Without: nothing was counted, so there is no level (source 'none'), unless the network itself
//   is offline, which is poor. The reasons say why: 'offline', nobody online, 'old' (people here
//   whose app didn't answer the test: before 1.0.12) or 'busy' (it said no). What is known still
//   is: the round trip and the route of the connections to the people asked (their UDX streams,
//   as a call reads them), else whether this device's NAT may need a relay (route 'maybe')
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
