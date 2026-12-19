// The test before a call that looks like a call. The pure parts (the burst's shape, what a
// call needs, the tally, the reading) on numbers, then the test itself between two presences on a
// local testnet: a good link, a link that drops 5% of what goes each way, an app that doesn't take
// tests (before 1.0.12), someone whose online status is off, and echoes nobody sent.
const test = require('brittle')
const b4a = require('b4a')
const Presence = require('../workers/lib/presence')
const Link = require('../workers/lib/quality')
const probe = require('../workers/lib/probe')
const { Budget } = require('../workers/lib/budget')
const { TOPIC, createSwarms, waitFor, newIdentity } = require('./helpers')

const { shapeOf, scheduleOf, needOf, holdsOf, Tally, tallyOf, readingOf, SHAPE, LAYOUT } = probe
const ROOM = b4a.from(TOPIC, 'hex')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const SHORT = { ms: 1000 } // a test of one second, so the suite stays quick

test('should take the call’s shape from the window, within bounds', (t) => {
  t.alike(shapeOf(), SHAPE, 'the desktop call’s own rates by default')
  t.alike(shapeOf(null), SHAPE)
  const given = shapeOf({
    audio: 24000,
    video: 800000,
    start: 400000,
    min: 200000,
    fps: 30,
    ms: 2000
  })
  t.alike(given, { ms: 2000, audio: 24000, video: 800000, start: 400000, min: 200000, fps: 30 })
  const wild = shapeOf({ audio: 1e9, video: -5, fps: 0, ms: 1e9, start: 'a', min: NaN })
  t.is(wild.audio, 128000, 'clamped')
  t.is(wild.video, 0, 'no camera')
  t.is(wild.start, 0, 'the ladder kept under the camera’s best')
  t.is(wild.min, 0)
  t.is(wild.fps, 1)
  t.is(wild.ms, 6000)
})

test('should cut the burst as the call cuts its frames', (t) => {
  const shape = shapeOf()
  const items = scheduleOf(shape)
  const audio = items.filter((item) => item.stream === 0)
  const video = items.filter((item) => item.stream === 1)
  t.is(audio.length, 200, 'a frame of voice every 20 ms for 4 s')
  t.ok(
    audio.every((item) => item.size === LAYOUT.audio + 80),
    '80 bytes of Opus a frame at 32 kbit/s'
  )
  t.is(video.length, 96 * 4, '24 camera frames a second, four datagrams each')
  t.alike(
    video.slice(0, 4).map((item) => item.size),
    [1020, 1020, 1020, 181],
    'a frame of 3125 bytes cut into 991-byte pieces with their 29-byte header'
  )
  t.ok(
    items.every((item, i) => i === 0 || items[i - 1].at <= item.at),
    'in the order they go'
  )
  const tiny = scheduleOf(shapeOf({ audio: 6000, video: 0, ms: 1000 }))
  t.ok(
    tiny.every((item) => item.size === LAYOUT.audio + LAYOUT.body),
    'never smaller than a probe’s header and body'
  )
  const huge = scheduleOf(shapeOf({ video: 2500000, fps: 30, ms: 6000 }))
  t.ok(
    huge.length <= probe.MAX_DATAGRAMS,
    `the biggest shape is within a burst's most (${huge.length})`
  )
})

test('should say what a call needs and which of its qualities a rate carries', (t) => {
  const shape = shapeOf()
  t.is(needOf(shape), 662272, 'Opus and the camera at its best, in bits a second')
  t.is(needOf(shape, shape.min), 195520, 'the camera at its lowest')
  t.is(needOf(shape, 0), 40000, 'the voice alone')
  t.is(holdsOf(662272, shape), 'video')
  t.is(holdsOf(642500, shape), 'video', 'within the loss a call takes')
  t.is(holdsOf(642000, shape), 'lower', 'short of it: a lower quality')
  t.is(holdsOf(190000, shape), 'lower', 'the camera at its lowest fits')
  t.is(holdsOf(189000, shape), 'voice')
  t.is(holdsOf(38000, shape), 'none')
  t.is(holdsOf(null, shape), null, 'no rate, no word')
  t.is(holdsOf(100000, shapeOf({ video: 0 })), 'voice', 'a test with no camera')
})

test('should count each datagram that came once, with its jitter', (t) => {
  const tally = new Tally()
  t.ok(tally.take(0, 1, 100, 0, 100))
  t.ok(tally.take(0, 2, 120, 20, 100))
  t.absent(tally.take(0, 2, 125, 20, 100), 'a double counts once')
  t.ok(tally.take(1, 1, 130, 0, 1020))
  t.absent(tally.take(2, 1, 130, 0, 1020), 'a stream that does not exist')
  t.absent(tally.take(-1, 1, 130, 0, 1020))
  tally.echo(0, 100)
  const read = tally.read()
  t.alike(read.packets, [2, 1])
  t.alike(read.echoed, [1, 0])
  t.is(read.bytes, 1220)
  t.is(read.returned, 100, 'the bytes sent back')
  t.is(read.span, 50, 'from the first to the last, and the last one’s slot')
  t.is(read.jitter, 0, 'even')
  t.is(new Tally().span, 0, 'nothing came')
})

test('should read a tally only when it is numbers it can use', (t) => {
  const good = {
    packets: [200, 384],
    echoed: [200, 384],
    jitter: 3,
    bytes: 331000,
    returned: 331000,
    span: 4000
  }
  t.alike(tallyOf(good), good)
  t.is(tallyOf({ ...good, jitter: 9e6 }).jitter, 60000, 'a jitter past belief is cut')
  t.is(tallyOf(null), null)
  t.is(tallyOf('a'), null)
  t.is(tallyOf({ ...good, packets: [1] }), null, 'two streams')
  t.is(tallyOf({ ...good, echoed: [1, -1] }), null, 'counts')
  t.is(tallyOf({ ...good, bytes: 1.5 }), null)
  t.is(tallyOf({ ...good, span: 2 ** 33 }), null)
  t.is(tallyOf({ ...good, returned: undefined }), null, 'what it sent back is said too')
})

// What came of a burst sent whole, with `upLoss` of it lost on the way there and `downLoss` of
// the echoes on the way back (every nth), as a Tally on each side would count it
function simulate({ shape = shapeOf(), upEvery = 0, downEvery = 0, span = 4000 } = {}) {
  const items = scheduleOf(shape)
  const sent = { packets: [0, 0], bytes: 0, span }
  const there = new Tally()
  const back = new Tally()
  const seqs = [0, 0]
  items.forEach((item, i) => {
    const seq = ++seqs[item.stream]
    sent.packets[item.stream]++
    sent.bytes += item.size
    if (upEvery && i % upEvery === upEvery - 1) return
    there.take(item.stream, seq, item.at + 20, item.at, item.size)
    there.echo(item.stream, item.size)
    if (downEvery && (i + 7) % downEvery === 0) return // others than the ones lost there
    back.take(item.stream, seq, item.at + 40, item.at + 20, item.size)
  })
  return { shape, sent, tally: tallyOf(there.read()), back }
}

test('should read both ways of a path from what each side counted', (t) => {
  const whole = readingOf({ ...simulate(), rtt: 40, relayed: false })
  t.is(whole.lost, 0)
  t.is(whole.jitter, 0)
  t.is(whole.rate, 662272, 'all of it, at the pace it went')
  t.is(whole.need, 662272)
  t.is(whole.holds, 'video')
  t.is(whole.rtt, 40)
  t.is(whole.relayed, false)
  t.is(whole.up.lost, 0)
  t.is(whole.down.lost, 0)
  t.is(Link.verdict(whole), 'good')

  // One in twenty lost each way: 5% there and 5% back
  const lossy = readingOf({ ...simulate({ upEvery: 20, downEvery: 20 }), rtt: 40 })
  t.ok(lossy.up.lost >= 4.5 && lossy.up.lost <= 5.5, `5% lost there (${lossy.up.lost})`)
  t.ok(lossy.down.lost >= 4.5 && lossy.down.lost <= 5.5, `5% lost back (${lossy.down.lost})`)
  t.is(lossy.lost, Math.max(lossy.up.lost, lossy.down.lost), 'the worse way speaks')
  t.ok(lossy.rate < 662272 * 0.96, 'less got through')
  t.is(Link.verdict(lossy), 'poor', 'a 5% link is poor')

  // Only the way back loses
  const back = readingOf({ ...simulate({ downEvery: 10 }) })
  t.is(back.up.lost, 0, 'all of it got there')
  t.ok(back.down.lost >= 9.5, `a tenth lost on the way back (${back.down.lost})`)
  t.is(back.rtt, null, 'no round trip known')

  // A burst that went late on this side is not the network's doing
  const late = readingOf({ ...simulate({ span: 4400 }) })
  t.ok(late.rate < 662272 * 0.95, 'the rate is what came over the time it took')
  t.is(late.holds, 'video', 'but all of what went got through')
})

test('should hold what the other side says to what this side counts', (t) => {
  const run = simulate({ downEvery: 4 })
  // They say they got everything twice over and sent back none: neither can be
  const lying = readingOf({
    ...run,
    tally: { ...run.tally, packets: [9999, 9999], echoed: [0, 0], bytes: 1e9, jitter: 0 }
  })
  t.is(lying.up.lost, 0, 'never more than was sent')
  t.ok(lying.down.lost === 0, 'never fewer sent back than came back')
  t.ok(lying.up.rate <= 662272 * 1.01, 'never more bytes than went')
  // They say they got nothing: at least what came back got there
  const modest = readingOf({ ...run, tally: { ...run.tally, packets: [0, 0], echoed: [0, 0] } })
  t.ok(modest.up.lost <= 25.1, `what came back got there (${modest.up.lost})`)
  // Without their tally, only the round trip is known
  const round = readingOf({ ...run, tally: null })
  t.is(round.up, null)
  t.is(round.down, null)
  t.ok(round.lost >= 24.5 && round.lost <= 25.5, `a quarter never came back (${round.lost})`)
  t.is(round.jitter, 0, 'the way back’s jitter is this side’s own')
  // One frame of voice got there and none came back: no jitter is said of either way
  const one = new Tally()
  one.take(1, 1, 10, 0, 1020)
  const thin = readingOf({
    ...run,
    tally: { ...run.tally, packets: [1, run.tally.packets[1]] },
    back: one
  })
  t.is(thin.up.jitter, null, 'one frame has no jitter')
  t.is(thin.jitter, null)
  const back = new Tally()
  back.take(0, 1, 10, 0, 100)
  back.take(0, 2, 30, 20, 100)
  const halfKnown = readingOf({ ...run, tally: { ...run.tally, packets: [1, 1] }, back })
  t.is(halfKnown.jitter, 0, 'the way back’s jitter alone')
  // They got some and sent none back, and none came: the way back is not known
  const oneWay = readingOf({ ...run, tally: { ...run.tally, echoed: [0, 0] }, back: new Tally() })
  t.is(oneWay.down.lost, null, 'nothing was sent back to lose')
  t.is(oneWay.lost, oneWay.up.lost, 'the way there speaks')
  const nothing = readingOf({
    shape: shapeOf(),
    sent: { packets: [0, 0], bytes: 0, span: 0 },
    back: new Tally()
  })
  t.is(nothing.lost, null, 'nothing sent, nothing lost')
  t.is(nothing.holds, 'none')
})

// ---- The test between two presences

function createPresence(t, swarm, opts) {
  const presence = new Presence(swarm, opts)
  t.teardown(() => presence.close())
  return presence
}

async function connect(a, b, topic = ROOM) {
  const connected = Promise.all([waitFor(a, 'connection'), waitFor(b, 'connection')])
  await a.join(topic, { client: true, server: true }).flushed()
  await b.join(topic, { client: true, server: true }).flushed()
  await connected
}

const onlineHas = (key) => (online) => online.has(key)

// Two people of a room, each named by the other
async function meet(t, opts = {}) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = createPresence(t, swarmA, { identity: idA })
  const b = createPresence(t, swarmB, { identity: idB, ...opts })
  a.open(ROOM)
  b.open(ROOM)
  await connect(swarmA, swarmB)
  if (opts.visible !== false && !a.online.has(idB.hex)) {
    await waitFor(a, 'online', onlineHas(idB.hex))
  }
  if (!b.online.has(idA.hex)) await waitFor(b, 'online', onlineHas(idA.hex))
  return { swarmA, swarmB, idA, idB, a, b }
}

// Drops every nth of the test's datagrams a swarm's connections send, as a bad link drops them
function lossy(swarm, every) {
  for (const socket of swarm.connections) {
    const send = socket.trySend.bind(socket)
    let count = 0
    socket.trySend = (datagram) => {
      const kind = datagram[3]
      if ((kind === 4 || kind === 5) && ++count % every === 0) return
      send(datagram)
    }
  }
}

test('should test a good link with the people of the room and say Good (16v)', async (t) => {
  const { a, swarmA } = await meet(t)
  // Loopback's round trip is a millisecond: this one says 30 ms, as a real link would
  const say = (rtt) => (socket) => Object.defineProperty(socket.rawStream, 'rtt', { value: rtt })
  swarmA.connections.forEach(say(30))
  const result = await a.prober.probe({ shape: SHORT })
  t.is(result.online, 1, 'one person online')
  t.is(result.asked, 1)
  t.is(result.answered, 1, 'who took the test')
  t.is(result.readings.length, 1)
  const [reading] = result.readings
  t.is(reading.lost, 0, 'nothing lost on loopback')
  t.is(reading.up.lost, 0)
  t.is(reading.down.lost, 0)
  t.is(reading.holds, 'video', 'the camera at its best got through')
  t.ok(reading.rate > 0)
  t.is(reading.rtt, 30, 'the connection’s round trip')
  const said = Link.ofProbe({ probe: result, status: 'good', nat: 'consistent' })
  t.is(said.source, 'peers')
  t.is(said.level, 'good', 'the lobby says Good')
  t.is(said.route, 'direct')
  t.is(a._probes.size, 0, 'nothing of the test stays')
})

test('should say Poor on a link that drops 5% each way (16v)', async (t) => {
  const { a, swarmA, swarmB } = await meet(t)
  // A stream that knows no round trip yet: the last echoes are waited for the least time
  for (const socket of swarmA.connections) {
    Object.defineProperty(socket.rawStream, 'rtt', { value: 0 })
  }
  lossy(swarmA, 20) // one in twenty of the test's datagrams there
  lossy(swarmB, 20) // and of the echoes back
  const result = await a.prober.probe({ shape: SHORT })
  const [reading] = result.readings
  t.ok(reading.up.lost >= 3.5, `lost on the way there (${reading.up.lost}%)`)
  t.ok(reading.down.lost >= 3.5, `lost on the way back (${reading.down.lost}%)`)
  const said = Link.ofProbe({ probe: result, status: 'good', nat: 'consistent' })
  t.is(said.level, 'poor', 'the lobby says Poor')
  t.ok(said.reasons.includes('loss'), 'because of what got lost')
})

test('should count nobody who doesn’t take tests, as an app before 1.0.12 (16v)', async (t) => {
  const { a, b } = await meet(t)
  b.prober._onprobe = () => {} // an app with no seventeenth message: Protomux skips it
  const result = await a.prober.probe({ shape: SHORT, wait: 300 })
  t.is(result.online, 1)
  t.is(result.asked, 1)
  t.is(result.answered, 0, 'nobody answered')
  t.alike(result.readings, [])
  t.is(result.links.length, 1, 'what the connection says is still there')
  const said = Link.ofProbe({ probe: result })
  t.is(said.level, null, 'and nothing is judged')
  t.alike(said.reasons, ['old'])
})

test('should test nobody whose online status is off, and nobody tests them (16v)', async (t) => {
  const { a, b } = await meet(t, { visible: false })
  const result = await a.prober.probe({ shape: SHORT })
  t.is(result.online, 0, 'someone hidden is not online to the test')
  t.is(result.asked, 0)
  // A tester that asks them anyway hears no
  const [channel] = a.channels
  const answer = await a.prober._ask(channel, { ask: 7, ms: 1000 }, 'ok', 2000)
  t.is(answer, 'no', 'a hidden person takes no test')
  t.is(b._echoes.size, 0)
})

test('should take no more tests than it can, nor from someone asking again and again (16v)', async (t) => {
  const { a, b } = await meet(t)
  const [channel] = a.channels
  const { ECHO_ASKS } = Presence.probing
  const answers = []
  for (let i = 1; i <= ECHO_ASKS.count + 1; i++) {
    answers.push(await a.prober._ask(channel, { ask: i, ms: 1000 }, 'ok', 2000))
    await b.prober._endProbe([...b.channels][0], i) // each one ended at once
  }
  t.alike(answers.slice(0, ECHO_ASKS.count), new Array(ECHO_ASKS.count).fill('ok'))
  t.is(answers[ECHO_ASKS.count], 'no', 'past what one person may ask in a minute')
  t.is(
    await a.prober._ask(channel, { ask: 99, ms: 'long' }, 'ok', 2000),
    'no',
    'a test with no length'
  )
  const blocking = await meet(t)
  blocking.b.setBlocked(new Set([blocking.idA.hex]))
  const [toBlocker] = blocking.a.channels
  t.is(
    await blocking.a.prober._ask(toBlocker, { ask: 3, ms: 1000 }, 'ok', 2000),
    'no',
    'someone who blocked you takes no test of yours'
  )

  // Two tests already running here: a third person is told no
  const other = { id: 1, until: Date.now() + 10000 }
  const fresh = await meet(t)
  fresh.b._echoes.set({}, other)
  fresh.b._echoes.set({ x: 1 }, other)
  const [channelB] = fresh.a.channels
  t.is(await fresh.a.prober._ask(channelB, { ask: 5, ms: 1000 }, 'ok', 2000), 'no', 'busy')
})

test('should count only echoes that carry back what was sent (16v)', async (t) => {
  const { a, swarmB } = await meet(t)
  const [socketB] = swarmB.connections
  const { encodeProbe, echoOf } = Presence.datagrams
  // B sends back what it got, and makes up echoes of datagrams it never got
  const send = socketB.trySend.bind(socketB)
  socketB.trySend = (datagram) => {
    send(datagram)
    if (datagram[3] !== 5) return
    const view = new DataView(datagram.buffer, datagram.byteOffset, datagram.byteLength)
    const seq = view.getUint32(12)
    const id = view.getUint32(20)
    const made = encodeProbe(
      ROOM,
      id,
      { stream: datagram[24], seq: seq + 1000, size: 200, tag: b4a.alloc(8) },
      1
    )
    send(echoOf(made, 1))
  }
  const result = await a.prober.probe({ shape: SHORT })
  const [reading] = result.readings
  t.is(reading.lost, 0, 'every real one came')
  t.ok(reading.down.rate <= reading.up.rate * 1.01, 'and none made up counted')
})

test('should keep a test to the people asked, and end at once when the presence closes (16v)', async (t) => {
  const { a } = await meet(t)
  const running = a.prober.probe({ shape: { ms: 3000 } })
  t.is(a.prober.probe({ shape: SHORT }), running, 'one test at a time')
  while (a._burstStop === null) await sleep(50) // the burst is going (however busy the computer)
  t.ok(a._probes.size === 1, 'to the one person asked')
  const closing = a.close()
  const result = await running
  await closing
  t.ok(result.readings.length <= 1, 'it ended')
  t.is(a._probes.size, 0)
})

test('should let go of an answer it waits for when the presence closes (16v)', async (t) => {
  const { a, b } = await meet(t)
  b.prober._onprobe = () => {} // nobody answers
  const [channel] = a.channels
  const waiting = a.prober._ask(channel, { ask: 1, ms: 1000 }, 'ok', 30000)
  await a.close()
  t.is(await waiting, null, 'no answer, at once')
  t.is(a._answers.size, 0)
})

test('should lay its datagrams out so an older app drops them (16v)', (t) => {
  const { encodeProbe, echoOf, decode, HEADER, NUMBERED_HEADER, NUMBERED_FRAGMENT, PROBE_BODY } =
    Presence.datagrams
  t.is(LAYOUT.audio, HEADER, 'probe.js reads the same layout as presence.js')
  t.is(LAYOUT.video, NUMBERED_HEADER)
  t.is(LAYOUT.fragment, NUMBERED_FRAGMENT)
  t.is(LAYOUT.body, PROBE_BODY)
  const tag = b4a.from('01234567')
  const datagram = encodeProbe(ROOM, 42, { stream: 1, seq: 9, size: 300, tag }, 123)
  t.is(datagram.byteLength, 300)
  const read = decode(datagram)
  t.is(read.kind, 'probe')
  t.is(read.id, 42)
  t.is(read.stream, 1)
  t.is(read.seq, 9)
  t.is(read.at, 123)
  t.is(read.clock, 0)
  t.alike(read.check, tag)
  t.is(read.size, 300)
  const echo = decode(echoOf(datagram, 456))
  t.is(echo.kind, 'echo')
  t.is(echo.clock, 456)
  t.is(echo.at, 123, 'the tester’s own clock comes back')
  t.is(decode(datagram.subarray(0, HEADER + PROBE_BODY - 1)), null, 'too short for its body')
  // An app before 1.0.12 reads a kind it doesn't know as nothing: a probe is kind 4, an echo 5
  t.is(datagram[3], 4)
  t.is(echoOf(datagram, 1)[3], 5)
})

test('should drop what doesn’t belong to a test (16v)', async (t) => {
  const { a, b, swarmA, swarmB } = await meet(t)
  const [channelA] = a.channels
  const [channelB] = b.channels
  const [socketA] = swarmA.connections
  const [socketB] = swarmB.connections
  const { encodeProbe, echoOf, decode } = Presence.datagrams
  const tag = b4a.alloc(8, 1)
  const datagram = encodeProbe(ROOM, 9, { stream: 0, seq: 1, size: 100, tag }, 5)
  const read = decode(datagram)

  // Messages that aren't the test's, or answers nobody waits for
  a.prober._onprobe(null, channelA)
  a.prober._onprobe('text', channelA)
  a.prober._onprobe({ ok: 9 }, channelA)
  t.is(a._answers.size, 0, 'nothing waits')
  const waiting = a.prober._ask(channelA, { ask: 9, ms: 1000 }, 'ok', 200)
  b.prober._onprobe = () => {} // B answers nothing; A hears what this test sends it
  a.prober._onprobe({ tally: 9 }, channelA) // not what it waits for
  a.prober._onprobe({ ok: 8 }, channelA) // another test's
  t.is(a._answers.size, 1, 'still waiting')
  a.prober._onprobe({ no: 9 }, channelA)
  t.is(await waiting, 'no')
  const tallying = a.prober._ask(channelA, { done: 9 }, 'tally', 200)
  a.prober._onprobe({ tally: 8 }, channelA)
  t.is(await tallying, null, 'another test’s tally is not this one’s')

  // Datagrams of a test this side doesn't take
  b.prober._onprobedatagram({}, read, datagram) // a connection that isn't the room's
  b.prober._onprobedatagram(socketB, read, datagram) // no test taken
  b._echoes.set(channelB, { id: 8, until: Date.now() + 1000, tally: new Tally(), left: 10 })
  b.prober._onprobedatagram(socketB, read, datagram) // another test's
  const sent = []
  const send = socketB.trySend.bind(socketB)
  socketB.trySend = (d) => sent.push(d) && send(d)
  const take = (fields) =>
    b._echoes.set(channelB, {
      id: 9,
      tally: new Tally(),
      rate: new Budget({ count: 1, window: 1000 }),
      left: 10,
      until: Date.now() + 1000,
      ...fields
    })
  take({ until: Date.now() - 1 })
  b.prober._onprobedatagram(socketB, read, datagram)
  take({ left: 0 })
  b.prober._onprobedatagram(socketB, read, datagram)
  t.is(sent.length, 0, 'over, or nothing left to send back')
  take()
  b.prober._onprobedatagram(socketB, read, datagram)
  b.prober._onprobedatagram(socketB, read, datagram) // past the second's budget
  t.is(sent.length, 1, 'one sent back, within the second’s budget')
  take({ rate: new Budget({ count: 9, window: 1000 }) })
  b.prober._onprobedatagram(socketB, read, datagram)
  b.prober._onprobedatagram(socketB, read, datagram) // the same one again
  t.is(sent.length, 2, 'a double is sent back once')
  b.prober._endProbe(channelB, 8) // another test's end
  t.ok(b._echoes.has(channelB), 'the test goes on')

  // Echoes of a test this side doesn't run, or that don't carry its bytes back
  const echo = decode(echoOf(datagram, 7))
  a.prober._onecho({}, echo)
  a.prober._onecho(socketA, echo)
  const back = new Tally()
  a._probes.set(channelA, { id: 8, tags: [[tag], []], back })
  a.prober._onecho(socketA, echo) // another test's
  a._probes.set(channelA, { id: 9, tags: [[b4a.alloc(8, 2)], []], back })
  a.prober._onecho(socketA, echo) // not the bytes it went with
  a.prober._onecho(socketA, { ...echo, stream: 7 }) // a stream that doesn't exist
  a.prober._onecho(socketA, { ...echo, seq: 2 }) // a datagram never sent
  t.is(back.packets[0], 0, 'none counted')
  a._probes.set(channelA, { id: 9, tags: [[tag], []], back })
  a.prober._onecho(socketA, echo)
  t.is(back.packets[0], 1, 'the real one is')
  a._probes.clear()
})

test('should say the route of people who never took the test, from their connections (16v)', (t) => {
  const relayed = Link.ofProbe({
    probe: { online: 1, asked: 1, answered: 0, links: [{ rtt: 50, relayed: true }] }
  })
  t.is(relayed.route, 'relay')
  t.alike(relayed.reasons, ['relay', 'old'])
})
