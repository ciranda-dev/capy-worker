const test = require('brittle')
const b4a = require('b4a')
const Presence = require('../workers/lib/presence')
const { createSwarms, waitFor, newIdentity } = require('./helpers')
const {
  ROOM,
  sleep,
  createPresence,
  meet,
  onlineHas,
  datagram,
  callHas,
  inCall
} = require('./helpers/presence')

// One fragment of a video frame, as a datagram: the audio header (kind 2), then index,
// count and flags
function videoDatagram({ seq, index, count, flags = 0, data = b4a.from('part'), room = ROOM }) {
  const head = b4a.alloc(25)
  head[0] = 0x43
  head[1] = 0x41
  head[2] = 1
  head[3] = 2
  head.set(room.subarray(0, 8), 4)
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength)
  view.setUint32(12, seq)
  view.setUint32(16, 5)
  view.setUint16(20, index)
  view.setUint16(22, count)
  head[24] = flags
  return b4a.concat([head, data])
}

// 1.0.7's datagrams, as that app cuts and reads them (presence.js before 1.0.8, verbatim in
// what it does), to check that 1.0.8 and 1.0.7 still hear and see each other
const V107 = {
  encodeVideo(topic, seq, at, flags, data) {
    const count = Math.ceil(data.byteLength / 995)
    const datagrams = []
    for (let index = 0; index < count; index++) {
      const fragment = data.subarray(index * 995, (index + 1) * 995)
      const datagram = b4a.alloc(25 + fragment.byteLength)
      datagram[0] = 0x43
      datagram[1] = 0x41
      datagram[2] = 1
      datagram[3] = 2
      datagram.set(topic.subarray(0, 8), 4)
      const view = new DataView(datagram.buffer, datagram.byteOffset, datagram.byteLength)
      view.setUint32(12, seq >>> 0)
      view.setUint32(16, at >>> 0)
      view.setUint16(20, index)
      view.setUint16(22, count)
      datagram[24] = flags
      datagram.set(fragment, 25)
      datagrams.push(datagram)
    }
    return datagrams
  },
  decode(datagram) {
    const kind = datagram[3]
    if (datagram.byteLength <= (kind === 2 ? 25 : 20)) return null
    if (datagram[0] !== 0x43 || datagram[1] !== 0x41) return null
    if (datagram[2] !== 1 || (kind !== 1 && kind !== 2)) return null // a newer Capy
    const view = new DataView(datagram.buffer, datagram.byteOffset, datagram.byteLength)
    const out = { seq: view.getUint32(12), at: view.getUint32(16) }
    if (kind === 1) return { ...out, data: datagram.subarray(20) }
    const count = view.getUint16(22)
    if (count === 0 || count > Math.ceil((1024 * 1024) / 995)) return null
    if (datagram.byteLength - 25 > 995) return null
    return {
      ...out,
      index: view.getUint16(20),
      count,
      flags: datagram[24],
      fragment: datagram.subarray(25)
    }
  }
}

test('should carry a big video frame in fragments, whole and once', async (t) => {
  const { a, b, idA } = await inCall(t)
  const frame = b4a.alloc(100 * 1024)
  for (let i = 0; i < frame.length; i++) frame[i] = (i * 31 + 7) & 0xff

  const seen = []
  b.on('video', (got) => seen.push(got))
  const heard = waitFor(b, 'video')
  t.is(
    a.streams.sendVideo(frame, { seq: 5, at: 77, key: true }),
    1,
    'to the one person in the call'
  )
  const got = await heard
  t.is(got.from, idA.hex)
  t.is(got.seq, 5)
  t.is(got.at, 77)
  t.ok(got.key, 'a keyframe')
  t.alike(got.data, frame, 'every byte, in order')

  const small = waitFor(b, 'video')
  a.streams.sendVideo(b4a.from('a delta frame'), { seq: 6, at: 78 })
  const delta = await small
  t.absent(delta.key, 'not a keyframe')
  t.alike(delta.data, b4a.from('a delta frame'))
  await sleep(100)
  t.is(seen.length, 2, 'each frame once')
})

test('should put fragments back together in order and drop what it cannot use', async (t) => {
  const { swarmA, b, idA } = await inCall(t)
  const [socket] = swarmA.connections
  const seen = []
  b.on('video', (got) => seen.push(got))
  const send = (...datagrams) => {
    for (const datagram of datagrams) socket.trySend(datagram)
  }
  const part = (seq, index, count, text, flags) =>
    videoDatagram({ seq, index, count, flags, data: b4a.from(text) })

  // Out of order, with a double
  send(part(10, 2, 3, 'C'), part(10, 0, 3, 'A'), part(10, 0, 3, 'A'), part(10, 1, 3, 'B'))
  // Missing its last fragment until a newer frame is whole: then it's too late
  send(part(11, 0, 3, 'x'), part(11, 1, 3, 'y'))
  await sleep(150)
  send(part(12, 0, 1, 'whole'))
  await sleep(150)
  send(part(11, 2, 3, 'z'), part(10, 0, 3, 'A'))
  // Broken headers: no fragments, an index past the count, too many fragments, nothing after
  // the header, and a fragment that disagrees on how many there are
  send(
    part(13, 0, 0, 'n'),
    part(13, 3, 3, 'n'),
    part(13, 0, 0xffff, 'n'),
    videoDatagram({ seq: 13, index: 0, count: 1, data: b4a.alloc(0) }),
    part(13, 0, 2, 'one'),
    part(13, 1, 3, 'odd')
  )
  await sleep(150)
  send(part(13, 1, 2, 'two'))
  // The keyframe flag on any fragment makes the frame a keyframe
  send(part(14, 0, 2, 'k1'), part(14, 1, 2, 'k2', 1))
  await sleep(300)

  t.alike(
    seen.map((got) => [got.seq, b4a.toString(got.data), got.key]),
    [
      [10, 'ABC', false],
      [12, 'whole', false],
      [13, 'onetwo', false],
      [14, 'k1k2', true]
    ],
    'whole frames, once, in fragment order'
  )
  t.ok(seen.every((got) => got.from === idA.hex))
})

test('should cut and read datagrams that 1.0.7 and 1.0.8 both understand', (t) => {
  const { encodeAudio, encodeVideo, decode, MEDIA } = Presence.datagrams
  t.is(MEDIA, 2, 'the newest layout this app reads: numbered video')
  const frame = b4a.alloc(1024 * 1024)
  for (let i = 0; i < frame.length; i++) frame[i] = (i * 7 + 3) & 0xff

  // To someone on 1.0.7: byte for byte what 1.0.7 sends, which 1.0.7 reads whole
  const plain = encodeVideo(ROOM, 41, 9000, 1, frame)
  t.alike(plain, V107.encodeVideo(ROOM, 41, 9000, 1, frame), 'the same bytes as 1.0.7 cuts')
  const old = plain.map(V107.decode)
  t.ok(old.every(Boolean), '1.0.7 reads every one, a frame of the biggest size too')
  t.alike(b4a.concat(old.map((read) => read.fragment)), frame)
  t.ok(
    plain.every((datagram) => datagram.byteLength <= 1020),
    'each fits one UDP packet'
  )

  // Numbered (1.0.8): 4 bytes more of header, still the same size of datagram at most
  const numbered = encodeVideo(ROOM, 41, 9000, 3, frame, 2 ** 32 - 2)
  t.ok(numbered.every((datagram) => datagram.byteLength <= 1020))
  t.ok(numbered.length > plain.length, '4 bytes fewer of the frame in each')
  t.alike(
    numbered.map(V107.decode),
    numbered.map(() => null),
    '1.0.7 drops them unread'
  )
  const read = numbered.map(decode)
  t.alike(
    read.slice(0, 3).map((one) => one.packet),
    [2 ** 32 - 2, 2 ** 32 - 1, 0],
    'each datagram has a number of its own, which wraps around'
  )
  t.ok(read.every((one) => one.kind === 'video' && one.seq === 41 && one.at === 9000))
  t.ok(read.every((one) => one.key && one.track === 'screen' && one.count === numbered.length))
  t.alike(b4a.concat(read.map((one) => one.fragment)), frame, 'and the frame whole, in order')

  // And 1.0.8 reads what 1.0.7 sends: video with no numbers, audio as it always was
  const fromOld = decode(V107.encodeVideo(ROOM, 7, 8, 0, b4a.from('face'))[0])
  t.is(fromOld.packet, null, 'no number from an app before 1.0.8')
  t.is(fromOld.track, 'camera')
  t.alike(fromOld.fragment, b4a.from('face'))
  const audio = encodeAudio(ROOM, 5, 6, b4a.from('opus'))
  t.alike(decode(audio), {
    tag: b4a.toString(ROOM, 'hex', 0, 8),
    kind: 'audio',
    seq: 5,
    at: 6,
    data: b4a.from('opus')
  })
  t.alike(V107.decode(audio), { seq: 5, at: 6, data: b4a.from('opus') }, 'audio did not change')

  // What neither reads
  const header = b4a.from(numbered[0].subarray(0, 29))
  t.is(decode(header), null, 'a numbered header and nothing else')
  const unknown = b4a.from(audio)
  unknown[3] = 9
  t.is(decode(unknown), null, 'a kind this app does not know')
  const newer = b4a.from(audio)
  newer[2] = 2
  t.is(decode(newer), null, 'a newer version')
})

test('should number its video for 1.0.8 and send 1.0.7 the frames it reads (1.0.8)', async (t) => {
  const { swarmA, a, b, idA, idB } = await inCall(t)
  t.is(a.call.get(idB.hex).media, 2)
  t.is(b.call.get(idA.hex).media, 2, 'each side says it reads numbered video')
  const [socket] = swarmA.connections
  const kinds = []
  const send = socket.trySend.bind(socket)
  socket.trySend = (datagram) => {
    kinds.push(datagram[3])
    return send(datagram)
  }

  const frame = b4a.alloc(5000, 1)
  const heard = waitFor(b, 'video')
  t.is(a.streams.sendVideo(frame, { seq: 1, at: 10, key: true }), 1)
  t.alike((await heard).data, frame)
  t.alike(kinds, [3, 3, 3, 3, 3, 3], 'numbered, to an app that reads them')
  const camera = b.quality.get(idA.hex).video.camera
  t.is(camera.packets, 6, 'every datagram counted')
  t.is(camera.lost, 0)
  t.is(camera.frames, 1)
  t.is(camera.dropped, 0)

  // B, as 1.0.7, says no layout in its voice state: A sends it 1.0.7's datagrams
  kinds.length = 0
  const [channel] = b.channels
  const older = waitFor(a, 'call', (call) => call.get(idB.hex)?.media === 1)
  channel.messages[2].send({ call: 1000, speaking: false, media: 'two' })
  await older
  const again = waitFor(b, 'video')
  a.streams.sendVideo(frame, { seq: 2, at: 20 })
  t.alike((await again).data, frame, 'still seen')
  t.alike(kinds, [2, 2, 2, 2, 2, 2], 'as 1.0.7 cuts them')
  t.is(b.quality.get(idA.hex).video.camera.frames, 2, 'and the frames counted')
})

test('should count what came of an older sender’s video, and what came late (1.0.8)', async (t) => {
  const { swarmA, b, idA } = await inCall(t)
  const [socket] = swarmA.connections
  // 1.0.7's frames 1, 2 and 4: frame 3 never came
  for (const seq of [1, 2, 4]) socket.trySend(videoDatagram({ seq, index: 0, count: 1 }))
  // A numbered datagram that is the second of two and comes first, then the first
  const { encodeVideo } = Presence.datagrams
  const [first, second] = encodeVideo(ROOM, 1, 30, 2, b4a.alloc(1500, 2), 100)
  socket.trySend(second)
  await sleep(100)
  socket.trySend(first)
  await sleep(300)
  const { video } = b.quality.get(idA.hex)
  t.is(video.camera.frames, 3)
  t.is(video.camera.dropped, 1, 'the frame that never came was dropped')
  t.is(video.camera.lost, null, 'no datagram loss is said without their numbers')
  t.is(video.screen.packets, 2)
  t.is(video.screen.late, 1, 'the first came after the second')
  t.is(video.screen.lost, 0, 'and none was lost')
  t.is(video.screen.frames, 1)
})

test('should give up on a frame that waits too long, and keep only a few', async (t) => {
  const { swarmA, b } = await inCall(t)
  const [socket] = swarmA.connections
  const seen = []
  b.on('video', (got) => seen.push(got.seq))
  const part = (seq, index) => videoDatagram({ seq, index, count: 2 })

  socket.trySend(part(20, 0))
  await sleep(1100) // past the wait
  socket.trySend(part(21, 0)) // a new frame drops the stale one
  await sleep(100)
  socket.trySend(part(20, 1)) // too late: frame 20 starts over and never fills
  await sleep(100)

  for (const seq of [30, 31, 32, 33]) socket.trySend(part(seq, 0)) // past the cap, 20 and 21 go
  await sleep(100)
  socket.trySend(part(21, 1)) // 21 was dropped: this starts it over
  socket.trySend(part(31, 1))
  await sleep(300)
  t.alike(seen, [31], 'only a frame that was still kept')
})

test('should send video only to the people in the call, and hear it only from them', async (t) => {
  const { swarmA, a, b, idA, idB } = await meet(t)
  await waitFor(b, 'online', onlineHas(idA.hex))
  let heard = 0
  b.on('video', () => heard++)
  const [socket] = swarmA.connections
  socket.trySend(videoDatagram({ seq: 1, index: 0, count: 1 })) // A isn't in the call
  t.is(a.streams.sendVideo(b4a.from('frame'), { seq: 1, at: 1 }), 0, 'A is not in the call')

  const joined = waitFor(b, 'call', callHas(idA.hex))
  a.callState.joinCall()
  await joined
  t.is(a.streams.sendVideo(b4a.from('frame'), { seq: 2, at: 2 }), 0, 'B has not joined')

  const seen = waitFor(a, 'call', callHas(idB.hex))
  b.callState.joinCall()
  await seen
  await sleep(200)
  t.is(heard, 0, 'nothing from outside the call')
  const got = waitFor(b, 'video')
  t.is(a.streams.sendVideo(b4a.from('frame'), { seq: 3, at: 3 }), 1, 'now B is in the call')
  t.is((await got).seq, 3)
})

test('should refuse a video frame that is not a buffer of the right size', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const presence = createPresence(t, swarm, { identity: await newIdentity() })
  presence.open(ROOM)
  const send = (data) => () => presence.streams.sendVideo(data, { seq: 0, at: 0 })
  t.exception(send('text'), /1 to 1048576 bytes/)
  t.exception(send(b4a.alloc(0)), /1 to 1048576 bytes/)
  t.exception(send(b4a.alloc(1024 * 1024 + 1)), /1 to 1048576 bytes/)
  t.is(
    presence.streams.sendVideo(b4a.alloc(1024 * 1024), { seq: 0, at: 0 }),
    0,
    'nobody to send to'
  )
})

test('should carry a shared screen as a track of its own, with its own keyframes', async (t) => {
  const { swarmA, a, b, idA, idB } = await inCall(t)
  a.callState.setScreen(true)
  const sharing = waitFor(b, 'call', (call) => call.get(idA.hex)?.screen === true)
  t.ok(a.screen)
  t.ok((await sharing).get(idA.hex).screen, 'B sees A sharing')
  let events = 0
  b.on('call', () => events++)
  a.callState.setScreen(true) // the same again: not sent
  await sleep(200)
  t.is(events, 0)

  // A screen's keyframe can be big: 900 KB, whole, as the screen's track. Its ~900 datagrams go
  // out a few at a time, as a network carries them: trySend is unreliable, and all of them at once
  // over the loopback overflow the receiving UDP socket's buffer (Linux's net.core.rmem_default,
  // 208 KB, counts them in RcvbufErrors), so some never come and the frame is never whole
  const big = b4a.alloc(900 * 1024)
  for (let i = 0; i < big.length; i++) big[i] = (i * 13 + 5) & 0xff
  const seen = []
  b.on('video', (got) => seen.push(got))
  const screen = waitFor(b, 'video')
  const connection = swarmA.connections.values().next().value
  const datagrams = []
  connection.trySend = (datagram) => datagrams.push(datagram)
  t.is(a.streams.sendVideo(big, { seq: 1, at: 2, key: true, track: 'screen' }), 1)
  delete connection.trySend // the stream's own again
  for (let i = 0; i < datagrams.length; i += 32) {
    for (const datagram of datagrams.slice(i, i + 32)) connection.trySend(datagram)
    await sleep(1)
  }
  const got = await screen
  t.is(got.track, 'screen')
  t.ok(got.key)
  t.alike(got.data, big, 'every byte')
  // The camera's frames count apart: the same seq on the camera's track is a frame too
  const camera = waitFor(b, 'video')
  a.streams.sendVideo(b4a.from('face'), { seq: 1, at: 3 })
  t.is((await camera).track, 'camera')
  // A raw fragment with the screen's flag
  const raw = waitFor(b, 'video')
  swarmA.connections
    .values()
    .next()
    .value.trySend(
      videoDatagram({ seq: 2, index: 0, count: 1, flags: 2, data: b4a.from('pixels') })
    )
  t.alike([(await raw).track, b4a.toString((await raw).data)], ['screen', 'pixels'])
  t.is(seen.length, 3)

  // Keyframes are asked for per track
  const asked = []
  a.on('keyframe', (key, track) => asked.push([key, track]))
  b.messages.requestKeyframe(idA.hex, 'screen')
  b.messages.requestKeyframe(idA.hex)
  await sleep(300)
  t.alike(asked, [
    [idB.hex, 'screen'],
    [idB.hex, 'camera']
  ])

  const off = waitFor(b, 'call', (call) => call.get(idA.hex)?.screen === false)
  a.callState.setScreen(false)
  await off
  a.callState.setScreen(true)
  a.callState.leaveCall()
  t.absent(a.screen, 'leaving stops the share')
  a.callState.setScreen(true) // not in the call: nothing to say
  t.absent(a.screen)
})

test('should share its camera state, and ask the one it means for a keyframe', async (t) => {
  const { a, b, idA, idB } = await inCall(t)
  a.callState.setVideo(true)
  const camera = waitFor(b, 'call', (call) => call.get(idA.hex)?.video === true)
  t.ok(a.video)
  t.ok((await camera).get(idA.hex).video, 'B sees the camera on')
  let events = 0
  b.on('call', () => events++)
  a.callState.setVideo(true) // the same again: not sent
  await sleep(200)
  t.is(events, 0)

  const asked = waitFor(a, 'keyframe')
  t.is(b.messages.requestKeyframe(idA.hex), 1, 'to A only')
  t.is(await asked, idB.hex, 'A hears who asked')
  t.is(b.messages.requestKeyframe('ab'.repeat(32)), 0, 'nobody with that key here')

  let keyframes = 0
  a.on('keyframe', () => keyframes++)
  const out = waitFor(a, 'call', (call) => call.size === 0)
  b.callState.leaveCall()
  await out
  b.messages.requestKeyframe(idA.hex) // from outside the call
  await sleep(200)
  t.is(keyframes, 0, 'not from someone outside the call')

  const off = waitFor(b, 'call', (call) => !call.has(idA.hex))
  a.callState.leaveCall()
  t.absent(a.video, 'leaving turns the camera off')
  await off
  a.callState.setVideo(true) // not in the call: nothing to say
  t.absent(a.video)
  b.callState.joinCall()
  await waitFor(a, 'call', callHas(idB.hex))
  b.messages.requestKeyframe(idA.hex) // A is not in the call
  await sleep(200)
  t.is(keyframes, 0, 'not while it is out of the call')
})
