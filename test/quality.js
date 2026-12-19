const test = require('brittle')
const Link = require('../workers/lib/quality')

const { judge, verdict, reasons, worst, ofProbe, Stream } = Link

// Feeds frames into a link, one every 20 ms (a call's audio), skipping the ones the link
// loses. The sender numbers them all, lost or not: the gaps are what the other side sees
function feed(link, { count = 250, every = 20, at = 0, seq = 1, lost = () => false } = {}) {
  let time = at
  for (let i = 0; i < count; i++) {
    time += every
    if (!lost(i)) link.frame(seq, time, time) // sent as it arrives: a steady link
    seq++
  }
  return { seq, time }
}

test('should judge a connection by its delay, the frames it lost and how evenly they came', (t) => {
  t.is(judge(50, 0), 'good', 'a short delay and nothing lost')
  t.is(judge(349, 1.9), 'good')
  t.is(judge(350, 0), 'fair', '350 ms is not under 350')
  t.is(judge(0, 2), 'fair', '2% lost is not under 2%')
  t.is(judge(600, 0), 'fair', '600 ms is not over 600')
  t.is(judge(380, 0), 'fair', 'Vietnam to Brazil, direct: so-so, not red (1.0.10)')
  t.is(judge(0, 3), 'fair', '3% lost is not over 3%')
  t.is(judge(0, 3.1), 'poor', 'over 3% lost: a camera frame in nine never comes whole (16v)')
  t.is(judge(0, 5), 'poor', 'a 5% link is poor (16v; it was so-so up to 8%)')
  t.is(judge(601, 0), 'poor', 'over 600 ms is bad')
  t.is(judge(null, null), null, 'nothing known, nothing said')
  t.is(judge(null, null, null), null)
  t.is(judge(null, 0), 'good', 'only the frames are known')
  t.is(judge(50, null), 'good', 'only the delay is known')
  t.is(judge(700, 0), 'poor', 'a long delay is bad even with every frame')
  // The audio's jitter against the playback queue (60 ms to start, 200 at most)
  t.is(judge(50, 0, 40), 'good', 'up to 40 ms of jitter the queue holds it')
  t.is(judge(50, 0, 41), 'fair', 'past it the queue grows and voices lag')
  t.is(judge(50, 0, 100), 'fair')
  t.is(judge(50, 0, 101), 'poor', 'past 100 ms not even the longest queue holds it')
  t.is(judge(null, null, 10), 'good', 'only the jitter is known')
})

test('should give one verdict for a call and for the test before one (16v)', (t) => {
  t.is(verdict(), null, 'nothing known')
  t.is(verdict({ rtt: 40, lost: 0, jitter: 3 }), 'good', 'as judge() says, in a call')
  t.is(verdict({ rtt: 40, lost: 0, jitter: 3, holds: 'video' }), 'good', 'the camera at its best')
  t.is(verdict({ rtt: 40, lost: 0, jitter: 3, holds: 'lower' }), 'fair', 'only a lower quality')
  t.is(verdict({ rtt: 40, lost: 0, holds: 'voice' }), 'poor', 'only the voice gets through')
  t.is(verdict({ holds: 'none' }), 'poor', 'nothing gets through')
  t.is(verdict({ rtt: 40, lost: 5, holds: 'video' }), 'poor', 'the worse of the two')
  t.is(verdict({ rtt: 40, lost: 0, holds: 'something' }), 'good', 'a word it does not know')
})

test('should turn red on a lossy stream, and green again when it recovers', (t) => {
  const link = new Link()
  let { seq, time } = feed(link, { count: 250 })
  let reading = link.read(time, 50)
  t.is(reading.level, 'good', 'nothing lost, nothing to say')
  t.is(reading.lost, 0)
  t.is(reading.frames, 250)

  // A tenth of the frames never come
  ;({ seq, time } = feed(link, { count: 250, at: time, seq, lost: (i) => i % 10 === 0 }))
  reading = link.read(time, 50)
  t.ok(reading.lost > 8, 'more than 8% lost')
  t.is(reading.level, 'poor', 'red')
  t.ok(reading.reasons.includes('loss'), 'and it says the frames are being lost')

  // And they come again: green once it has held for a few seconds, not at the first read
  ;({ seq, time } = feed(link, { count: 250, at: time, seq }))
  reading = link.read(time, 50)
  t.is(reading.lost, 0, 'nothing lost in the last few seconds')
  t.is(reading.level, 'poor', 'still red a moment after it recovered')
  for (let second = 0; second < 5; second++) {
    ;({ seq, time } = feed(link, { count: 50, at: time, seq }))
    reading = link.read(time, 50)
  }
  t.is(reading.level, 'good', 'green again when it has held')
})

test('should not flap between two colours on a link that sits on the line', (t) => {
  const link = new Link()
  let seq = 1
  let time = 0
  const levels = []
  // Every second the delay is 200 ms, then 100 ms, then 200 ms again: fair, good, fair...
  for (let second = 0; second < 12; second++) {
    ;({ seq, time } = feed(link, { count: 50, at: time, seq }))
    levels.push(link.read(time, second % 2 === 0 ? 400 : 100).level)
  }
  t.alike(new Set(levels), new Set(['fair']), 'it stays so-so, it does not blink green')

  // A worse reading is said at once
  ;({ seq, time } = feed(link, { count: 50, at: time, seq }))
  t.is(link.read(time, 700).level, 'poor', 'a bad link is red at once')
  // and one good second does not undo it
  ;({ seq, time } = feed(link, { count: 50, at: time, seq }))
  t.is(link.read(time, 50).level, 'poor', 'a good second is not enough')
  // a worse one in the middle of the climb starts it over
  for (let second = 0; second < 3; second++) {
    ;({ seq, time } = feed(link, { count: 50, at: time, seq }))
    link.read(time, 50)
  }
  ;({ seq, time } = feed(link, { count: 50, at: time, seq }))
  t.is(link.read(time, 700).level, 'poor', 'still red')
  ;({ seq, time } = feed(link, { count: 50, at: time, seq }))
  t.is(link.read(time, 50).level, 'poor', 'and the climb began again')
})

test('should not count a frame that came late as lost, nor as a restart', (t) => {
  const link = new Link()
  // 1, 2, 4, 3, 5: the third came after the fourth, as unordered messages can
  for (const [seq, at] of [
    [1, 20],
    [2, 40],
    [4, 80],
    [3, 90],
    [5, 100]
  ]) {
    link.frame(seq, at)
  }
  const reading = link.read(100, 50)
  t.is(reading.frames, 5, 'every frame is in the window')
  t.is(reading.lost, 0, 'none of them was lost')

  // The same one twice changes nothing; a sender that starts over does not count as loss
  link.frame(5, 110)
  t.is(link.read(110, 50).frames, 5, 'a repeat is not a frame')
  const wrapping = new Link()
  ;[2 ** 32 - 2, 2 ** 32 - 1, 0, 1].forEach((seq, i) => wrapping.frame(seq, 20 * (i + 1)))
  t.is(wrapping.read(80, 50).lost, 0, 'a number that wraps around is the next one')
  link.frame(900, 620)
  t.is(link.read(620, 50).frames, 1, 'a sender that started over begins a new window')
  link.frame(40, 640)
  t.is(link.read(640, 50).frames, 1, 'one that restarted lower does too')
})

test('should say how unevenly the frames arrive, against when they were sent', (t) => {
  const link = new Link()
  const steady = feed(link, { count: 250 })
  t.is(link.read(steady.time).jitter, 0, 'frames that come every 20 ms are even')

  // Sent every 20 ms, they arrive 0 or 100 ms after: RFC 3550's jitter tends to 100 ms
  const uneven = new Link()
  let seq = 1
  let time = 0
  for (let i = 0; i < 250; i++) {
    time = i * 20 + (i % 2 === 0 ? 0 : 100)
    uneven.frame(seq++, time, i * 20)
  }
  const reading = uneven.read(time)
  t.ok(reading.jitter > 40, 'the audio is uneven')
  t.ok(reading.reasons.includes('jitter'), 'and it says so')

  // A clock far from this one, steady: the two clocks are never compared, so it is even
  const far = new Link()
  for (let i = 0; i < 100; i++) far.frame(i + 1, 5000 + i * 20, (2 ** 32 - 1000 + i * 20) >>> 0)
  t.is(far.read(7000).jitter, 0, 'an offset clock, even one that wraps, is not jitter')

  // A sender that says no clock adds nothing to the jitter
  const silent = new Link()
  for (let i = 0; i < 10; i++) silent.frame(i + 1, i * (i % 2 === 0 ? 5 : 90))
  t.is(silent.read(900).jitter, 0)
})

test('should count each numbered packet once: lost, late, doubled and restarted', (t) => {
  const stream = new Stream()
  const said = [1, 2, 4, 3, 3, 6, 2].map((seq, i) => stream.packet(seq, 10 * (i + 1), 10 * i))
  t.alike(said, ['new', 'new', 'new', 'late', 'double', 'new', 'double'])
  let read = stream.read(70)
  t.is(read.packets, 5, 'five of them came')
  t.is(read.expected, 6, 'of six sent')
  t.is(read.lost, 16.7, 'the fifth never came')
  t.is(read.late, 1, 'the third came after the fourth')
  t.is(stream.doubled, 2)

  // The last one again once the window let go of it is still a double, not a packet
  t.is(stream.read(6000).packets, 0, 'the window let go of them')
  t.is(stream.packet(6, 6000, 6000), 'double')
  t.is(stream.doubled, 3)

  // A flood keeps no more than so many packets, however fast it comes
  const flood = new Stream({ restart: 2 ** 30 })
  for (let seq = 1; seq <= Link.MAX_SAMPLES + 10; seq++) flood.packet(seq, 0)
  t.is(flood.read(0).packets, Link.MAX_SAMPLES)
  // A late one whose gap is out of the window is none lost, not fewer than none
  const old = new Stream()
  old.packet(1, 0, 0)
  old.packet(3, 10, 20)
  old.packet(4, 5020, 5020)
  t.is(old.packet(2, 5025, 10), 'late')
  read = old.read(5025)
  t.is(read.lost, 0)
  t.is(read.packets, 2)

  // A jump of more than the stream's restart is the sender starting over
  const video = new Stream({ restart: 4096 })
  video.packet(1, 0)
  t.is(video.packet(2001, 10), 'new', 'a whole keyframe lost is a gap, not a restart')
  t.is(video.read(10).lost, 99.9)
  t.is(video.packet(9000, 20), 'restart', 'a jump past it is a sender that started over')
  t.is(video.read(20).packets, 1)
})

test('should read the video of a link: datagrams lost, frames dropped, and the level (1.0.8)', (t) => {
  const link = new Link()
  // Audio and camera, 10 frames of 5 datagrams; a tenth of the datagrams never come, so
  // every other frame is dropped
  let packet = 0
  for (let frame = 1; frame <= 50; frame++) {
    const at = frame * 33
    link.frame(frame, at, at)
    let whole = true
    for (let index = 0; index < 5; index++) {
      packet++
      if (packet % 10 === 3) whole = false
      else link.packet('camera', packet, at + index, at)
    }
    if (whole) link.whole('camera', frame, at)
  }
  let reading = link.read(50 * 33, 30)
  t.is(reading.lost, 0, 'the audio came whole')
  t.is(reading.video.camera.lost, 10, 'a tenth of the datagrams never came')
  t.is(reading.video.camera.frames, 25, 'half the frames came whole')
  t.is(reading.video.camera.dropped, 24, 'and the others were dropped, after the first whole one')
  t.is(reading.video.camera.late, 0)
  t.ok(reading.video.camera.jitter >= 0)
  t.absent(reading.video.screen, 'no screen was shared')
  t.is(reading.level, 'poor', 'video lost counts toward the link')
  t.alike(reading.reasons, ['video'], 'and it says the video is lost, not the audio')

  // From an app before 1.0.8: frames only, the datagrams aren't numbered
  const older = new Link()
  for (const frame of [1, 2, 4]) older.whole('screen', frame, frame * 100)
  reading = older.read(400, 30)
  t.is(reading.video.screen.lost, null, 'no datagram loss is said without their numbers')
  t.is(reading.video.screen.late, null)
  t.is(reading.video.screen.jitter, null)
  t.is(reading.video.screen.dropped, 1, 'the frame that never came is a dropped one')
  t.is(reading.level, 'good', 'and the level is the round trip alone')
  t.is(older.packet('screen', 1, 410), 'new', 'the default clock is the link’s')
})

test('should say why a connection is like this', (t) => {
  t.alike(reasons({ rtt: 100, lost: 0, jitter: 0, relayed: false }), [], 'all is well')
  t.alike(reasons({ rtt: 400, lost: 0, jitter: 0, relayed: false }), ['rtt'], 'a long round trip')
  t.alike(
    reasons({
      rtt: 100,
      lost: 0,
      jitter: 0,
      video: { camera: { lost: 5 }, screen: { lost: null } }
    }),
    ['video'],
    'video datagrams lost'
  )
  t.alike(reasons({ rtt: 100, lost: 5, jitter: 0, relayed: false }), ['loss'], 'lost frames')
  t.alike(
    reasons({ rtt: 100, lost: 0, jitter: 0, relayed: true }),
    ['relay'],
    'through a relay, which is not bad by itself'
  )
  t.alike(
    reasons({ rtt: 500, lost: 10, jitter: 60, relayed: true }),
    ['rtt', 'loss', 'jitter', 'relay'],
    'all of it at once'
  )
  t.alike(reasons(null), [], 'nothing known')
})

test('should take the worst of some readings', (t) => {
  const good = { level: 'good', rtt: 30, lost: 0, jitter: 1, relayed: false }
  const fair = { level: 'fair', rtt: 200, lost: 0, jitter: 1, relayed: false }
  const poor = { level: 'poor', rtt: 600, lost: 20, jitter: 90, relayed: false }
  t.is(worst([good, fair, poor]), poor, 'the worst one decides')
  t.is(worst([good, fair]), fair)
  t.is(worst([good, good]), good)
  t.is(worst([]), null, 'none at all')
  t.is(worst([null, good]), good)
  t.is(Link.rank(undefined), -1, 'a reading with no level is below every level')
})

test('should forget the frames that are older than the window', (t) => {
  const link = new Link()
  const { seq, time } = feed(link, { count: 250 })
  t.is(link.read(time).frames, 250, 'the last few seconds are kept')
  t.is(link.read(time + 6000).frames, 0, 'and the older ones are let go')
  t.is(link.read(time + 6000).lost, null, 'nothing to lose when nothing comes')
  t.ok(seq > 0)
})

// Readings of the test before a call (probe.js readingOf), as a test of each kind counted
// them: the numbers a burst of the call's own rates gives on such a link
const NEED = 662272 // bits a second of the call's datagrams: Opus at 32 kbit/s, the camera at 600
const RECORDED = {
  // A good line (another meeting app's network check says Good): nothing lost, even, all of it
  good: { lost: 0, jitter: 3, rate: 662000, need: NEED, holds: 'video', rtt: 38, relayed: false },
  // Wi-Fi in another room: a few datagrams lost, a little uneven
  wifi: {
    lost: 0.4,
    jitter: 12,
    rate: 659400,
    need: NEED,
    holds: 'video',
    rtt: 61,
    relayed: false
  },
  // A link conditioner dropping 5% each way
  lossy: {
    lost: 5.1,
    jitter: 4,
    rate: 628500,
    need: NEED,
    holds: 'video',
    rtt: 40,
    relayed: false
  },
  // Vietnam to Brazil, direct: long, but every datagram came
  far: { lost: 0, jitter: 6, rate: 661900, need: NEED, holds: 'video', rtt: 380, relayed: false },
  // An upload that carries 400 kbit/s: the camera's best doesn't fit, its lowest does
  narrow: {
    lost: 1.5,
    jitter: 30,
    rate: 400000,
    need: NEED,
    holds: 'lower',
    rtt: 90,
    relayed: true
  },
  // A mobile link that delivers the voice and little else
  thin: { lost: 2.5, jitter: 70, rate: 90000, need: NEED, holds: 'voice', rtt: 140, relayed: false }
}

const probeOf = (readings, more = {}) => ({
  online: readings.length,
  asked: readings.length,
  answered: readings.length,
  refused: 0,
  readings,
  links: readings.map(({ rtt, relayed }) => ({ rtt, relayed })),
  ...more
})

test('should judge recorded tests before a call the way a call would (16v)', (t) => {
  const good = ofProbe({ probe: probeOf([RECORDED.good]), status: 'good', nat: 'consistent' })
  t.is(good.source, 'peers', 'counted with the people of the room')
  t.is(good.level, 'good', 'a good line says Good')
  t.is(good.tested, 1)
  t.is(good.lost, 0)
  t.is(good.jitter, 3)
  t.is(good.rate, 662000, 'the rate that got through')
  t.is(good.need, NEED, 'of what the call sends')
  t.is(good.holds, 'video')
  t.is(good.route, 'direct')
  t.alike(good.reasons, [], 'nothing to say against it')

  t.is(ofProbe({ probe: probeOf([RECORDED.wifi]) }).level, 'good', 'a little loss is still good')

  const lossy = ofProbe({ probe: probeOf([RECORDED.lossy]) })
  t.is(lossy.level, 'poor', 'a link that drops 5% says Poor')
  t.alike(lossy.reasons, ['loss'])

  const far = ofProbe({ probe: probeOf([RECORDED.far]) })
  t.is(far.level, 'fair', 'a long way is so-so at worst')
  t.alike(far.reasons, ['rtt'])

  const narrow = ofProbe({ probe: probeOf([RECORDED.narrow]) })
  t.is(narrow.level, 'fair', 'only a lower quality of video fits')
  t.alike(narrow.reasons, ['rate', 'relay'], 'and it went through a relay')
  t.is(narrow.route, 'relay')

  const thin = ofProbe({ probe: probeOf([RECORDED.thin]) })
  t.is(thin.level, 'poor', 'only the voice gets through')
  t.alike(thin.reasons, ['loss', 'jitter', 'rate'])

  // Several people: the worst link speaks, as your card does in a call
  const two = ofProbe({ probe: probeOf([RECORDED.good, RECORDED.narrow]) })
  t.is(two.level, 'fair')
  t.is(two.tested, 2)
  t.is(two.rate, 400000, 'the numbers are the worst link’s')
  t.is(two.route, 'mixed', 'one of two links goes through a relay')
  t.is(two.relayed, 1)
})

test('should say nothing it did not measure before a call (16v)', (t) => {
  // Nobody to test with: no level, whatever the network's own state
  const alone = ofProbe({ probe: probeOf([]), status: 'good', nat: 'consistent' })
  t.is(alone.source, 'none')
  t.is(alone.level, null, 'no verdict without anything counted')
  t.is(alone.tested, 0)
  t.is(alone.lost, null)
  t.is(alone.jitter, null)
  t.is(alone.rate, null)
  t.is(alone.rtt, null, 'the DHT nodes’ round trip is no call’s')
  t.is(alone.route, null)
  t.is(alone.nat, 'consistent', 'what the network knows of its NAT is said as it is')
  t.alike(alone.reasons, [])
  t.is(ofProbe({ probe: null, nat: 'random' }).route, 'maybe', 'a NAT that may need a relay')
  t.is(ofProbe().level, null, 'no arguments at all')

  // Offline: that is known, and poor
  const offline = ofProbe({ probe: null, status: 'offline' })
  t.is(offline.level, 'poor')
  t.alike(offline.reasons, ['offline'])

  // People online whose app never answered (before 1.0.12): only what their connections say
  const old = ofProbe({
    probe: probeOf([], {
      online: 2,
      asked: 2,
      answered: 0,
      links: [
        { rtt: 30, relayed: false },
        { rtt: 90, relayed: true }
      ]
    })
  })
  t.is(old.source, 'none')
  t.is(old.level, null, 'a round trip alone is no verdict')
  t.is(old.online, 2)
  t.is(old.rtt, 90, 'the longest of the round trips their connections measure')
  t.is(old.route, 'mixed')
  t.alike(old.reasons, ['relay', 'old'])
  const unknownRtt = ofProbe({ probe: probeOf([], { asked: 1, links: [{ rtt: null }] }) })
  t.is(unknownRtt.rtt, null)
  t.is(unknownRtt.route, 'direct')

  // People who said no (they run tests for others already)
  const busy = ofProbe({ probe: probeOf([], { asked: 1, refused: 1, links: [{ rtt: 20 }] }) })
  t.alike(busy.reasons, ['busy'])
})
