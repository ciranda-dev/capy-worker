const { performance } = require('perf_hooks')
const PresenceProbe = require('../workers/lib/presence-probe')
const test = require('brittle')
const b4a = require('b4a')
const c = require('compact-encoding')
const Protomux = require('protomux')
const Presence = require('../workers/lib/presence')
const { createSwarms, waitFor, newIdentity } = require('./helpers')
const {
  ROOM,
  OTHER_ROOM,
  sleep,
  createPresence,
  connect,
  meet,
  onlineHas,
  datagram,
  callHas,
  inCall
} = require('./helpers/presence')

test('should carry audio frames to the call, named by who sent them', async (t) => {
  const { a, b, idA } = await inCall(t)

  const heard = waitFor(b, 'audio')
  const frame = b4a.from('an opus frame')
  t.is(
    a.streams.sendAudio(frame, { seq: 7, at: 123456 }),
    1,
    'out on the one connection in the call'
  )
  const got = await heard

  t.is(got.from, idA.hex, 'named by the hello it proved')
  t.is(got.seq, 7)
  t.is(got.at, 123456)
  t.alike(got.data, frame, 'the same bytes')
})

test('should only hear frames for its room, from someone in the call it can name', async (t) => {
  const { swarmA, a, b, idA, idB } = await meet(t, { visible: false })
  await waitFor(b, 'online', onlineHas(idA.hex))
  let heard = 0
  b.on('audio', () => heard++)
  let heardB = 0
  a.on('audio', () => heardB++)

  const [socket] = swarmA.connections
  socket.trySend(datagram())
  await sleep(200)
  t.is(heard, 0, 'nothing from someone outside the call')

  const joined = waitFor(b, 'call', callHas(idA.hex))
  a.callState.joinCall()
  await joined
  socket.trySend(datagram({ magic: [0x58, 0x59] }))
  socket.trySend(datagram({ version: 2 }))
  socket.trySend(datagram({ kind: 9 }))
  socket.trySend(datagram({ room: OTHER_ROOM }))
  socket.trySend(datagram({ data: b4a.alloc(0) }))
  t.is(b.streams.sendAudio(b4a.from('from outside'), { seq: 1, at: 1 }), 0, 'B is not in the call')
  await sleep(300)
  t.is(heard, 0, 'B heard none of those')
  t.is(heardB, 0, 'A did not hear B, who is not in the call')

  const valid = waitFor(b, 'audio')
  socket.trySend(datagram())
  t.is((await valid).from, idA.hex, 'the same path with a good frame is heard')
  t.absent(b.online.has(idB.hex))
})

test('should say how good the connection to a person in the call is (10.18)', async (t) => {
  const { swarmA, b, idA } = await inCall(t)
  const [socket] = swarmA.connections

  for (let seq = 1; seq <= 50; seq++) socket.trySend(datagram({ seq }))
  await sleep(300)
  const reading = b.quality.get(idA.hex)
  t.ok(reading, 'the reading of the connection to the person in the call')
  t.is(reading.lost, 0, 'no frame was lost')
  t.is(reading.frames, 50)
  t.is(reading.level, 'good', 'and it is good')
  t.absent(b.quality.has(idA.hex) === false)
})

test('should list the open connections to the room’s people for the lobby (12.9)', async (t) => {
  const { a, b, idA, idB } = await meet(t)
  if (!b.online.has(idA.hex)) await waitFor(b, 'online', onlineHas(idA.hex))
  if (!a.online.has(idB.hex)) await waitFor(a, 'online', onlineHas(idB.hex))
  const [link] = b.links
  t.ok(link, 'the connection to the other person')
  t.is(link.relayed, false, 'no relay is known to it')
  t.ok(link.rtt === null || link.rtt > 0, 'its delay, when the stream has one')
  b.relayed = () => true
  t.is(b.links[0].relayed, true, 'through a relay when the network says so')
  t.is(a.links.length, 1)

  b._who.clear()
  t.alike(b.links, [])
})

test('should turn red on a link that loses frames (10.18)', async (t) => {
  const { swarmA, b, idA } = await inCall(t)
  const [socket] = swarmA.connections

  for (let seq = 1; seq <= 100; seq += 2) socket.trySend(datagram({ seq }))
  await sleep(300)
  const reading = b.quality.get(idA.hex)
  t.ok(reading, 'the reading of the connection to the person in the call')
  t.is(reading.lost, 49.5, 'half of the frames never came')
  t.is(reading.level, 'poor', 'and it is bad')
  t.ok(reading.reasons.includes('loss'), 'and it says the frames are being lost')
})

test('should refuse an audio frame that is not a small buffer', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const presence = createPresence(t, swarm, { identity: await newIdentity() })
  presence.open(ROOM)
  t.exception(() => presence.streams.sendAudio('text', { seq: 0, at: 0 }), /up to 1000 bytes/)
  t.exception(
    () => presence.streams.sendAudio(b4a.alloc(1001), { seq: 0, at: 0 }),
    /up to 1000 bytes/
  )
  t.is(presence.streams.sendAudio(b4a.alloc(10), { seq: 0, at: 0 }), 0, 'nobody here to send to')
})

test('should tell the room who is in the call and who is talking', async (t) => {
  const { a, b, idA, idB } = await meet(t)
  await waitFor(b, 'online', onlineHas(idA.hex))
  t.absent(a.inCall)
  a.callState.setSpeaking(true)
  t.absent(a.speaking)

  const joined = waitFor(b, 'call', callHas(idA.hex))
  const before = Date.now()
  a.callState.joinCall()
  a.callState.joinCall()
  const call = await joined
  t.ok(a.inCall)
  t.is(call.size, 1)
  t.absent(call.get(idA.hex).speaking, 'in the call, quiet')
  t.ok(call.get(idA.hex).since >= before - 50, 'since about when A joined')
  t.absent(a.call.has(idB.hex), 'B is not in it')

  const talking = waitFor(b, 'call', (next) => next.get(idA.hex)?.speaking === true)
  a.callState.setSpeaking(true)
  t.ok(a.speaking)
  const since = (await talking).get(idA.hex).since
  t.is(since, call.get(idA.hex).since, 'talking keeps the time A joined')
  let events = 0
  b.on('call', () => events++)
  a.callState.setSpeaking(true)
  await sleep(200)
  t.is(events, 0)

  const left = waitFor(b, 'call', (next) => next.size === 0)
  a.callState.leaveCall()
  a.callState.leaveCall()
  await left
  t.absent(a.speaking, 'leaving stops talking')

  const back = waitFor(b, 'call', callHas(idA.hex))
  a.callState.joinCall()
  t.absent((await back).get(idA.hex).speaking, 'back in the call, quiet')
})

test('should carry the sound of a shared screen apart from the voice, only while it is shared', async (t) => {
  const { swarmA, a, b, idA } = await inCall(t)
  let voices = 0
  b.on('audio', () => voices++)
  let sounds = 0
  b.on('screen-audio', () => sounds++)
  const [socket] = swarmA.connections

  socket.trySend(datagram({ kind: 6 }))
  await sleep(200)
  t.is(sounds, 0, 'nothing from someone who shares no screen')

  const sharing = waitFor(b, 'call', (call) => call.get(idA.hex)?.screen === true)
  a.callState.setScreen(true)
  await sharing
  const heard = waitFor(b, 'screen-audio')
  t.is(a.streams.sendAudio(b4a.from('a song'), { seq: 3, at: 7, track: 'screen' }), 1)
  const got = await heard
  t.is(got.from, idA.hex)
  t.is(got.seq, 3)
  t.is(got.at, 7)
  t.alike(got.data, b4a.from('a song'))
  socket.trySend(datagram({ kind: 6, data: b4a.alloc(1001) }))
  await sleep(200)
  t.is(voices, 0, 'never heard as a voice')
  t.is(sounds, 1, 'a frame over the size is dropped')

  const stopped = waitFor(b, 'call', (call) => call.get(idA.hex)?.screen === false)
  a.callState.setScreen(false)
  await stopped
  socket.trySend(datagram({ kind: 6 }))
  await sleep(200)
  t.is(sounds, 1, 'nothing once the screen is no longer shared')
})

test('should send audio only to the people in the call', async (t) => {
  const { a, b, idA, idB } = await meet(t)
  await waitFor(b, 'online', onlineHas(idA.hex))
  const joined = waitFor(b, 'call', callHas(idA.hex))
  a.callState.joinCall()
  await joined
  t.is(a.streams.sendAudio(b4a.from('frame'), { seq: 1, at: 1 }), 0, 'B has not joined')

  const seen = waitFor(a, 'call', callHas(idB.hex))
  b.callState.joinCall()
  await seen
  const heard = waitFor(b, 'audio')
  t.is(a.streams.sendAudio(b4a.from('frame'), { seq: 2, at: 2 }), 1, 'now B is in the call')
  t.is((await heard).seq, 2)
})

test('should name someone hidden while they are in a call', async (t) => {
  const { a, b, idB } = await meet(t, { visible: false })
  await waitFor(a, 'peers', (count) => count === 1)
  await sleep(200)
  t.is(a.online.size, 0, 'hidden')

  const named = Promise.all([
    waitFor(a, 'online', onlineHas(idB.hex)),
    waitFor(a, 'call', callHas(idB.hex))
  ])
  b.callState.joinCall()
  await named

  const hidden = Promise.all([
    waitFor(a, 'online', (online) => online.size === 0),
    waitFor(a, 'call', (call) => call.size === 0)
  ])
  b.callState.leaveCall()
  await hidden
  t.pass('named only while in the call')
})

test('should tell someone it meets later that it is in a call', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = createPresence(t, swarmA, { identity: idA })
  const b = createPresence(t, swarmB, { identity: idB })
  a.open(ROOM)
  b.open(ROOM)
  a.callState.joinCall()
  const seen = waitFor(b, 'call', callHas(idA.hex))
  await connect(swarmA, swarmB)
  t.ok((await seen).has(idA.hex), 'said right after the hello')
})

test('should forget the call of someone who leaves', async (t) => {
  const { a, b, swarmB, idB } = await meet(t)
  const joined = waitFor(a, 'call', callHas(idB.hex))
  b.callState.joinCall()
  await joined
  const gone = waitFor(a, 'call', (call) => call.size === 0)
  await swarmB.destroy()
  t.is((await gone).size, 0)
})

test('should only trust call messages it can check, from someone named', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = createPresence(t, swarmA, { identity: idA })
  a.open(ROOM)
  const calls = []
  a.on('call', (call) => calls.push(call))

  let channel = null
  swarmB.on('connection', (socket) => {
    socket.on('error', () => {})
    channel = Protomux.from(socket).createChannel({
      protocol: 'capy/presence',
      id: ROOM,
      messages: [{ encoding: c.json }, { encoding: c.none }, { encoding: c.json }],
      onopen() {
        const [, , voice] = channel.messages
        voice.send({ call: 1000, speaking: true })
        voice.send(null)
        voice.send(5)
        voice.send({ call: 1000 })
        voice.send({ call: '1000', speaking: true })
        voice.send({ call: -1, speaking: true })
        voice.send({ call: 1e12, speaking: true })
        voice.send({ call: 1000, speaking: 'yes' })
        voice.send({ call: 1000, speaking: true, video: 'yes' })
        voice.send({ call: 1000, speaking: true, screen: 'yes' })
        voice.send({ call: 1000, speaking: true, recording: 'yes' })
        voice.send({ call: 1000, speaking: true, studio: 'yes' })
        voice.send({ call: 1000, speaking: true, huddle: 'yes' })
        voice.send({ call: 1000, speaking: true, callId: 'not a call id' })
        voice.send({ call: 1000, speaking: true, began: -5 })
        voice.send({ call: 1000, speaking: true, hand: 'up' })
      }
    })
    channel.open()
  })
  await connect(swarmA, swarmB)
  await waitFor(a, 'peers', (count) => count === 1)
  await sleep(300)
  t.is(calls.length, 0, 'nobody it can name is in the call')

  const [socket] = swarmB.connections
  const named = waitFor(a, 'call', callHas(idB.hex))
  channel.messages[0].send({
    key: idB.hex,
    proof: b4a.toString(idB.sign(socket.handshakeHash), 'hex')
  })
  const call = await named
  t.ok(call.get(idB.hex).speaking, 'the valid message before the hello counts once named')
  t.absent(call.get(idB.hex).video, 'a state without a camera, as before 3.2, has it off')
  t.is(call.get(idB.hex).recording, false, 'nor recording, as before 1.0.23')
  t.ok(Date.now() - call.get(idB.hex).since >= 1000, 'in it for a second already')
  t.is(call.get(idB.hex).callId, null, 'an app before 4 has no call id')
  t.is(call.get(idB.hex).start, call.get(idB.hex).since, '…and the call began when it joined')

  const left = waitFor(a, 'call', (next) => next.size === 0)
  channel.messages[2].send({ call: null, speaking: false })
  await left
  t.is(calls.length, 2)
})

test('should pass on who ends the call, only from someone it can name', async (t) => {
  const { a, b, idA } = await meet(t)
  if (!b.online.has(idA.hex)) await waitFor(b, 'online', onlineHas(idA.hex))
  const ended = waitFor(b, 'end')
  a.messages.endCall()
  t.is(await ended, idA.hex, 'B hears who ended it')

  const hidden = await meet(t, { visible: false })
  if (hidden.b.peers === 0) await waitFor(hidden.b, 'peers', (count) => count === 1)
  const heard = []
  hidden.a.on('end', (key) => heard.push(key))
  hidden.b.messages.endCall()
  await sleep(200)
  t.alike(heard, [])
})

test('should read the worst of a person’s connections, and none from a socket with no rtt (12.7)', (t) => {
  const quality = Object.getOwnPropertyDescriptor(Presence.prototype, 'quality').get
  const [poor, good, orphan] = [{}, {}, {}]
  const readings = new Map([
    [poor, { level: 'poor', rtt: 300 }],
    [good, { level: 'good', rtt: 20 }],
    [orphan, { level: 'good', rtt: 20 }]
  ])
  const out = quality.call({
    _voice: new Map([
      [poor, {}],
      [good, {}],
      [orphan, {}]
    ]),
    _who: new Map([
      [poor, 'ana'],
      [good, 'ana']
    ]),
    _seated: new Set(['ana']),
    prober: { _readingOf: (channel) => readings.get(channel) }
  })
  t.alike([...out.keys()], ['ana'], 'a channel nobody is behind is left out')
  t.is(out.get('ana').level, 'poor', 'the worse one stays when a better one comes after')

  const read = PresenceProbe.prototype._readingOf
  for (const rtt of [0, Number.NaN, undefined]) {
    const channel = { userData: { rawStream: { rtt } } }
    const reading = read.call(
      { presence: { relayed: null, _links: new Map() } },
      channel,
      performance.now()
    )
    t.alike(reading, { level: null, rtt: null, lost: null, jitter: 0, frames: 0, relayed: false })
  }
  const bare = read.call(
    { presence: { relayed: null, _links: new Map() } },
    { userData: null },
    performance.now()
  )
  t.is(bare.rtt, null, 'no socket at all')
  const through = read.call(
    { presence: { relayed: () => true, _links: new Map() } },
    { userData: {} },
    0
  )
  t.is(through.relayed, true, 'and through a relay when the swarm says so')
})
