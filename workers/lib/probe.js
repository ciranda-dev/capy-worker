// A test before a call that looks like a call. The lobby's "Your connection" used to time a
// few pings to the DHT's nodes, spread over the world, and judge that round trip: a good line far
// from those nodes read "So-so", and nothing of what a call sends had gone anywhere. Now the test
// sends what a call sends, for a few seconds, to the people of the room who are online, and counts
// what comes back:
// - the burst: the call's own datagrams, at its own rates. One audio frame every 20 ms at the
//   voice's bitrate (renderer/js/media/voice.js: 32 kbit/s of Opus) and the camera's frames at its
//   best (renderer/js/media/camera.js CAMERA: 600 kbit/s, 24 frames a second), each frame cut into
//   datagrams the way presence-datagrams.js cuts a frame of video (991 bytes of frame and 29 of
//   header each). The window says the rates it sends with (test-connection's `shape`), clamped
//   here, and these are the defaults
// - each person who takes the test sends every datagram back as it came (an echo, stamped with its
//   own clock), and at the end says how many of each stream it got, how many it sent back and how
//   unevenly they came. So both ways of the path are counted: what went from here
//   to them (their count against what was sent) and what came back (the echoes here against what
//   they sent)
// - loss: the datagrams that never came, each way, the worse way speaking; jitter: RFC 3550's of
//   the audio, from the sender's clock in each datagram against the receiver's, as a call reads
//   it (quality.js Stream); the rate that got through: the bytes that came over the time they took
//   (never less than the time the burst ran)
// Every datagram carries 8 random bytes this device made for it, which its echo must carry back:
// someone can only send back what they really got, never make up one that was lost. What they say
// of their own side is held to what this side counts (they can't have got fewer than they sent
// back, nor more than were sent), and the round trip is this device's own count either way.
//
// Nothing here is a guess: with nobody to send to, nothing is measured, and the lobby says so
// (quality.js ofProbe). Pure: presence.js puts the datagrams on the wire and hands back what comes.

const { Stream, POOR } = require('./quality')

const AUDIO_EVERY = 20 // ms: one Opus frame
// The call's shape (the window passes its own): how long the burst runs, the voice's bitrate, the
// camera's at its best, at the start and at its lowest (adapt.js's ladder), and its frames a second
const SHAPE = { ms: 4000, audio: 32000, video: 600000, start: 300000, min: 150000, fps: 24 }
const BOUNDS = {
  ms: [1000, 6000],
  audio: [6000, 128000],
  video: [0, 2500000], // a shared screen's best (camera.js SCREEN) at most
  start: [0, 2500000],
  min: [0, 2500000],
  fps: [1, 30]
}
// The datagrams' layout (presence-datagrams.js): a 20-byte header on audio, 29 on a numbered
// datagram of video, which carries up to 991 bytes of a frame; a probe's body needs 17 bytes after
// the header
const LAYOUT = { audio: 20, video: 29, fragment: 991, body: 17 }
const MAX_DATAGRAMS = 4096 // in one burst, whatever the shape says
const STREAMS = 2 // 0: audio, 1: video
const MAX_JITTER = 60000 // ms: more than anyone could say of a burst of seconds

// The shape a test runs with: the window's, each field a finite number within its bounds, else the
// default. The ladder's rungs are kept in order (min <= start <= video)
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

// The datagrams of a burst, in the order they go: [{ at (ms from the start), stream, size }]. Audio
// every 20 ms; a camera frame every 1000 / fps ms, cut as presence-datagrams.js cuts one. `video`:
// the camera's bitrate (the shape's best by default, a rung of the ladder to price it)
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

// A datagram is never smaller than a probe's header and body
function sized(size) {
  return Math.max(LAYOUT.audio + LAYOUT.body, size)
}

// What a call of this shape sends a second, in bits of datagrams, with the camera at `video`
function needOf(shape, video = shape.video) {
  const one = { ...shape, ms: 1000 }
  return scheduleOf(one, video).reduce((sum, item) => sum + item.size, 0) * 8
}

// Which of the call's qualities the rate that got through carries (adapt.js's ladder): 'video' (the
// camera at its best), 'lower' (at least at its lowest), 'voice' (the voice alone), or 'none'. A
// call takes the loss quality.js calls poor before it falls apart, so a rate that short of the
// need still carries it
function holdsOf(rate, shape) {
  if (!Number.isFinite(rate)) return null
  const fits = (video) => rate >= needOf(shape, video) * (1 - POOR.lost / 100)
  if (shape.video > 0 && fits(shape.video)) return 'video'
  if (shape.video > 0 && fits(shape.min)) return 'lower'
  if (fits(0)) return 'voice'
  return 'none'
}

// What one side of a test counted of the datagrams that came to it, stream by stream. The person
// who takes the test keeps one of what came from the tester (their count goes back in the tally);
// the tester keeps one per person of the echoes that came back. Each datagram is counted once,
// whatever the window of a call's reading (quality.js keeps five seconds: a test runs longer)
class Tally {
  constructor() {
    this.streams = [new Stream(), new Stream({ restart: 4096 })] // for the jitter
    this.seen = [new Set(), new Set()]
    this.packets = [0, 0]
    this.echoed = [0, 0] // what this side sent back (the person who takes the test)
    this.bytes = 0
    this.returned = 0 // and its bytes
    this.first = null // when the first and the last one came, on this device's clock
    this.last = null
  }

  // A datagram came: its stream, its number, when it got here and the sender's clock. Returns
  // false when it came before (it counts once)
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

  // One more of a stream sent back, of `size` bytes
  echo(stream, size) {
    this.echoed[stream]++
    this.returned += size
  }

  // RFC 3550's jitter of the audio, ms
  get jitter() {
    return Math.round(this.streams[0].jitter)
  }

  // How long the datagrams took to come, ms (one frame's time on top: the last one's slot)
  get span() {
    return this.first === null ? 0 : this.last - this.first + AUDIO_EVERY
  }

  // What the person who took the test says at the end of it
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

// A tally a peer sent, as numbers this side can use, or null: packets and echoed, two counts each;
// jitter, bytes, returned (the bytes sent back) and span, a number each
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

// What a test says of one person's path, from what was sent (`sent`: { packets, bytes, span }), what
// they said they got and sent back (`tally`, tallyOf's, or null when it never came) and the echoes
// that came back (`back`, a Tally). Their word is held to what this side counts: they got at least
// what came back, at most what was sent, and sent back at least what came. → { lost, jitter, rate,
// need, holds, rtt, relayed, up, down }: lost in %, jitter in ms, rates in bits a second (`rate`
// the slower way's, `need` what the call sends); `up` is from here to them, `down` from them to
// here (null without their tally: the round trip alone)
function readingOf({ shape, sent, tally = null, back, rtt = null, relayed = false }) {
  const need = needOf(shape)
  const sendSpan = Math.max(sent.span, AUDIO_EVERY)
  const rateOf = (bytes, span) => Math.round((bytes * 8 * 1000) / Math.max(sendSpan, span))
  // The share of what went one way that got there, at the pace it went (a burst this device sent
  // late, a busy worker, is late at the other end too: not the network's doing)
  const shareOf = (bytes, of, span) =>
    of > 0 ? Math.min(1, bytes / of) * (sendSpan / Math.max(sendSpan, span)) : 0
  let up = null
  let down = null
  let lost
  let jitter = back.packets[0] > 1 ? back.jitter : null
  let rate
  let share
  // The loss of a way is of all its datagrams, audio and video together: they take the same path,
  // and a few hundred counted as one say more than two smaller counts would (a 1% link would
  // read 2% in one of them by chance)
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
    // Each way carries its own share: the way back only had what got there to send
    share = Math.min(
      shareOf(bytes, sent.bytes, tally.span),
      shareOf(back.bytes, returned, back.span)
    )
  } else {
    // Only the round trip is known: what came back of what was sent
    lost = percent(sum(sent.packets) - came, sum(sent.packets))
    rate = rateOf(back.bytes, back.span)
    share = shareOf(back.bytes, sent.bytes, back.span)
  }
  return {
    lost,
    jitter,
    rate,
    need,
    // Which of the call's qualities fits: what the call needs, at the share the slower way carried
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

// % of `total`, to a tenth, or null when nothing was there to lose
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
