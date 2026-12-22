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
  inCall
} = require('./helpers/presence')

test('should count the people in the same room', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = createPresence(t, swarmA)
  const b = createPresence(t, swarmB)

  const counted = Promise.all([waitFor(a, 'peers'), waitFor(b, 'peers')])
  a.open(ROOM)
  b.open(ROOM)
  await connect(swarmA, swarmB)

  t.alike(await counted, [1, 1], 'each sees one other person')
  t.is(a.peers, 1)
})

test('should stop counting a peer that leaves', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  createPresence(t, swarmA).open(ROOM)
  const b = createPresence(t, swarmB)
  b.open(ROOM)

  const counted = waitFor(b, 'peers', (count) => count === 1)
  await connect(swarmA, swarmB)
  await counted

  const left = waitFor(b, 'peers', (count) => count === 0)
  await swarmA.destroy()
  t.is(await left, 0)
})

test('should close its channels and stop listening when it closes', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const listening = swarmA.listenerCount('connection')
  const a = createPresence(t, swarmA)
  const b = createPresence(t, swarmB)
  a.open(ROOM)
  b.open(ROOM)

  const counted = waitFor(b, 'peers', (count) => count === 1)
  await connect(swarmA, swarmB)
  await counted

  const left = waitFor(b, 'peers', (count) => count === 0)
  await a.close()
  t.is(await left, 0, 'the other side sees the channel close')
  t.is(swarmA.listenerCount('connection'), listening, 'no longer listening for connections')
})

test('should not count a connection that never opens the room', async (t) => {
  const [swarmB, seeder] = await createSwarms(t, 2)
  const b = createPresence(t, swarmB)
  b.open(ROOM)
  let events = 0
  b.on('peers', () => events++)

  seeder.on('connection', (socket) => socket.on('error', () => {}))
  await connect(swarmB, seeder)
  await seeder.destroy()
  await sleep(200)

  t.is(b.peers, 0)
  t.is(events, 0, 'no peers event for a connection outside the room')
})

test('should open the room on connections made before it', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = createPresence(t, swarmA)
  const b = createPresence(t, swarmB)
  await connect(swarmA, swarmB)

  const counted = Promise.all([waitFor(a, 'peers'), waitFor(b, 'peers')])
  a.open(ROOM)
  b.open(ROOM)
  t.alike(await counted, [1, 1], 'counted over the connection they already had')
})

test('should count a peer met before the presence was created', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  for (const swarm of [swarmA, swarmB]) {
    swarm.on('connection', (socket) => socket.on('error', () => {}))
  }
  await connect(swarmA, swarmB, b4a.alloc(32, 1))
  const a = createPresence(t, swarmA)
  const b = createPresence(t, swarmB)

  const counted = Promise.all([waitFor(a, 'peers'), waitFor(b, 'peers')])
  a.open(ROOM)
  b.open(ROOM)
  t.alike(await counted, [1, 1], 'found on the connection the swarm already had')
})

test('should count a peer that opens the room after the other one', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  for (const swarm of [swarmA, swarmB]) {
    swarm.on('connection', (socket) => {
      socket.userData = new Protomux(socket)
    })
  }
  const a = createPresence(t, swarmA)
  const b = createPresence(t, swarmB)
  a.open(ROOM)
  await connect(swarmA, swarmB)
  await sleep(100)

  const counted = Promise.all([waitFor(a, 'peers'), waitFor(b, 'peers')])
  b.open(ROOM)
  t.alike(await counted, [1, 1], 'A answers the late open with a new channel')
})

test('should not mix two rooms that share a connection', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = createPresence(t, swarmA)
  const b = createPresence(t, swarmB)
  let events = 0
  b.on('peers', () => events++)
  await connect(swarmA, swarmB, b4a.alloc(32, 1))

  a.open(ROOM)
  b.open(OTHER_ROOM)
  await sleep(200)

  t.is(b.peers, 0)
  t.is(events, 0, 'nobody from the other room')
})

test('should open one room per presence', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const presence = createPresence(t, swarm)
  presence.open(ROOM)
  t.exception(() => presence.open(OTHER_ROOM), /already in a room/)
})

test('should name the people it can prove are here', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = createPresence(t, swarmA, { identity: idA })
  const b = createPresence(t, swarmB, { identity: idB })
  const named = Promise.all([
    waitFor(a, 'online', onlineHas(idB.hex)),
    waitFor(b, 'online', onlineHas(idA.hex))
  ])
  a.open(ROOM)
  b.open(ROOM)
  await connect(swarmA, swarmB)
  await named

  t.alike([...a.online], [idB.hex], 'A knows it is B')
  t.alike([...b.online], [idA.hex], 'B knows it is A')
})

test('should count but not name someone with online status off', async (t) => {
  const { a, b, idB } = await meet(t, { visible: false })
  await waitFor(a, 'peers', (count) => count === 1)
  await sleep(200)
  t.is(a.online.size, 0, 'counted, not named')

  const shown = waitFor(a, 'online', onlineHas(idB.hex))
  b.hellos.setVisible(true)
  await shown
  b.hellos.setVisible(true)

  const hidden = waitFor(a, 'online', (online) => online.size === 0)
  b.hellos.setVisible(false)
  await hidden
  t.pass('named only while B shows itself')
})

test('should say a status in the hello, and again when it changes', async (t) => {
  const { a, b, idB } = await meet(t)
  await waitFor(a, 'statuses', (statuses) => statuses.get(idB.hex)?.status === 'active')
  t.is(a.statuses.get(idB.hex)?.status, 'active', 'active by default')

  const away = waitFor(a, 'statuses', (statuses) => statuses.get(idB.hex)?.status === 'away')
  b.hellos.setStatus('away')
  await away
  t.is(a.statuses.get(idB.hex)?.status, 'away')

  const busy = waitFor(a, 'statuses', (statuses) => statuses.get(idB.hex)?.status === 'busy')
  b.hellos.setStatus('busy')
  b.hellos.setStatus('busy')
  await busy
  t.is(a.statuses.get(idB.hex)?.status, 'busy')

  b.hellos.setStatus('sleepy')
  await sleep(100)
  t.is(a.statuses.get(idB.hex)?.status, 'busy', 'an unknown one is dropped')
  t.alike(
    a.statuses.get(idB.hex),
    { status: 'busy', meeting: false },
    'the word, never for how long'
  )
})

test('should say In a meeting in the hello, from any device of the person', async (t) => {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = createPresence(t, swarmA, { identity: idA })
  const b = createPresence(t, swarmB, { identity: idB })
  const phone = createPresence(t, swarmC, { identity: idB })
  for (const presence of [a, b, phone]) presence.open(ROOM)
  await connect(swarmA, swarmB)
  await connect(swarmA, swarmC)
  await waitFor(a, 'peers', (count) => count === 2)
  await sleep(100)
  t.alike(a.statuses.get(idB.hex), { status: 'active', meeting: false })

  const said = []
  const take = a.hellos._applyHello.bind(a.hellos)
  a.hellos._applyHello = (hello, channel) => {
    said.push(hello)
    return take(hello, channel)
  }
  const meeting = waitFor(a, 'statuses', (statuses) => statuses.get(idB.hex)?.meeting === true)
  phone.hellos.setShown({ meeting: true })
  await meeting
  t.alike(
    a.statuses.get(idB.hex),
    { status: 'active', meeting: true },
    'one device in a call is enough'
  )
  t.ok(
    said.every((hello) => hello.meeting === true),
    'a flag, never what the call is'
  )

  said.length = 0
  phone.hellos.setShown({ meeting: true })
  await sleep(100)
  t.alike(said, [], 'nothing changed, nothing sent')

  const over = waitFor(a, 'statuses', (statuses) => statuses.get(idB.hex)?.meeting === false)
  phone.hellos.setShown({ meeting: false })
  await over
  t.absent('meeting' in said.at(-1), 'out of it, the hello says nothing')
})

test('should say no status in a secure room', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const secret = b4a.alloc(32, 7)
  const members = new Set([idA.hex, idB.hex])
  const a = createPresence(t, swarmA, { identity: idA, secret, members })
  const b = createPresence(t, swarmB, { identity: idB, secret, members })
  a.open(ROOM)
  b.open(ROOM)
  await connect(swarmA, swarmB)
  await waitFor(a, 'online', onlineHas(idB.hex))
  b.hellos.setStatus('away')
  b.hellos.setShown({ meeting: true })
  await sleep(200)
  t.is(a.statuses.size, 0, 'what this computer is doing stays out of a secure room')
})

test('should show no status while the person is hidden', async (t) => {
  const { a, b, idB } = await meet(t, { visible: false })
  await waitFor(a, 'peers', (count) => count === 1)
  await sleep(200)
  t.is(a.statuses.size, 0, 'no name, no status')

  const shown = waitFor(a, 'statuses', (statuses) => statuses.get(idB.hex)?.status === 'active')
  b.hellos.setVisible(true)
  await shown
  t.is(a.statuses.get(idB.hex)?.status, 'active')
})

test('should hide and show itself with its status in one hello (Invisible)', async (t) => {
  const { a, b, idB } = await meet(t)
  await waitFor(a, 'statuses', (statuses) => statuses.get(idB.hex)?.status === 'active')
  const said = []
  const take = a.hellos._applyHello.bind(a.hellos)
  a.hellos._applyHello = (hello, channel) => {
    said.push(hello)
    return take(hello, channel)
  }
  t.is(b.shown, true, 'named while visible')

  b.hellos.setShown({ status: 'busy' })
  await waitFor(a, 'statuses', (statuses) => statuses.get(idB.hex)?.status === 'busy')
  said.length = 0
  const gone = waitFor(a, 'online', (online) => online.size === 0)
  b.hellos.setShown({ visible: false, status: 'active' })
  await gone
  t.is(b.shown, false, 'named nowhere')
  t.is(a.statuses.size, 0, 'and no status shows for nobody')
  t.alike(
    said.map((hello) => [hello.key, hello.status]),
    [[null, undefined]],
    'one hello, naming nobody and saying no word'
  )

  said.length = 0
  b.hellos.setShown({ visible: false, status: 'active' })
  b.hellos.setShown({ visible: false, status: 'invisible' })
  await sleep(200)
  t.alike(said, [], 'nothing changed, nothing sent')
  t.is(b.status, 'active', 'an unknown word never travels')

  b.callState.joinCall({ callId: 'c'.repeat(64) })
  t.is(b.shown, true, 'a call shows you')
  b.callState.leaveCall()

  const back = waitFor(a, 'statuses', (statuses) => statuses.get(idB.hex)?.status === 'away')
  b.hellos.setShown({ visible: true, status: 'away' })
  await back
  t.ok(a.online.has(idB.hex), 'named again')
  b.hellos.setShown()
  t.is(b.status, 'away')
})

test('should show a person as active while any of their devices is', async (t) => {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = createPresence(t, swarmA, { identity: idA })
  const b = createPresence(t, swarmB, { identity: idB })
  const c = createPresence(t, swarmC, { identity: idB })
  a.open(ROOM)
  b.open(ROOM)
  c.open(ROOM)
  await connect(swarmA, swarmB)
  await connect(swarmA, swarmC)
  await waitFor(a, 'peers', (count) => count === 2)

  const away = waitFor(a, 'statuses', (statuses) => statuses.get(idB.hex)?.status === 'away')
  b.hellos.setStatus('away')
  c.hellos.setStatus('away')
  await away
  t.is(a.statuses.get(idB.hex)?.status, 'away', 'both devices are away')

  const active = waitFor(a, 'statuses', (statuses) => statuses.get(idB.hex)?.status === 'active')
  c.hellos.setStatus('active')
  await active
  t.is(a.statuses.get(idB.hex)?.status, 'active', 'one device in use is enough')
})

test('should not name a peer from a hello it cannot prove', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB, idC] = [await newIdentity(), await newIdentity(), await newIdentity()]
  const a = createPresence(t, swarmA, { identity: idA })
  a.open(ROOM)
  let events = 0
  a.on('online', () => events++)

  const sent = new Promise((resolve) => {
    swarmB.on('connection', (socket) => {
      socket.on('error', () => {})
      const channel = Protomux.from(socket).createChannel({
        protocol: 'capy/presence',
        id: ROOM,
        messages: [{ encoding: c.json }, { encoding: c.none }],
        onopen() {
          const [hello, typing] = channel.messages
          const proof = (data) => b4a.toString(idB.sign(data), 'hex')
          hello.send(null)
          hello.send({ key: 5, proof: proof(socket.handshakeHash) })
          hello.send({ key: idB.hex, proof: 'zz' })
          hello.send({ key: idB.hex, proof: 'abc' })
          hello.send({ key: idB.hex, proof: proof('another connection') })
          hello.send({ key: idC.hex, proof: proof(socket.handshakeHash) })
          typing.send()
          resolve()
        }
      })
      channel.open()
    })
  })
  await connect(swarmA, swarmB)
  await sent
  await sleep(300)

  t.is(a.peers, 1, 'counted')
  t.is(a.online.size, 0, 'never named')
  t.is(events, 0)
})

test('should pass typing that stops by itself', async (t) => {
  const { a, b, idB } = await meet(t)
  if (!a.online.has(idB.hex)) await waitFor(a, 'online', onlineHas(idB.hex))

  const typing = waitFor(a, 'typing', (keys) => keys.length === 1)
  b.messages.sendTyping()
  t.alike(await typing, [idB.hex])
  let again = 0
  a.on('typing', () => again++)
  b.messages.sendTyping()
  await sleep(300)
  t.is(again, 0)

  const stopped = waitFor(a, 'typing', (keys) => keys.length === 0)
  t.alike(await stopped, [], 'gone 5 s after the last signal')
})

test('should stop showing someone typing when they leave', async (t) => {
  const { a, b, swarmB, idB } = await meet(t)
  if (!a.online.has(idB.hex)) await waitFor(a, 'online', onlineHas(idB.hex))
  const typing = waitFor(a, 'typing', (keys) => keys.length === 1)
  b.messages.sendTyping()
  await typing

  const stopped = waitFor(a, 'typing', (keys) => keys.length === 0)
  const gone = waitFor(a, 'online', (online) => online.size === 0)
  await swarmB.destroy()
  await Promise.all([stopped, gone])
  t.pass('typing and online end together')
})

test('should send no typing it could not put a name on', async (t) => {
  const { a, b, idB } = await meet(t, { visible: false })
  await waitFor(a, 'peers', (count) => count === 1)
  let events = 0
  a.on('typing', () => events++)
  b.messages.sendTyping()
  new Presence(b.swarm).messages.sendTyping()
  await sleep(300)
  t.is(events, 0)
  t.absent(a.online.has(idB.hex))
})

test('should keep someone online while another of their devices is here', async (t) => {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = createPresence(t, swarmA, { identity: idA })
  createPresence(t, swarmB, { identity: idB }).open(ROOM)
  createPresence(t, swarmC, { identity: idB }).open(ROOM)
  a.open(ROOM)
  await connect(swarmA, swarmB)
  await connect(swarmA, swarmC)
  await waitFor(a, 'peers', (count) => count === 2)
  await sleep(200)

  await swarmC.destroy()
  await waitFor(a, 'peers', (count) => count === 1)
  await sleep(200)
  t.ok(a.online.has(idB.hex), 'still here on the other connection')
})

test('should keep your other device in the call apart from the others, as yours', async (t) => {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const desk = createPresence(t, swarmA, { identity: idA })
  const laptop = createPresence(t, swarmB, { identity: idA })
  const other = createPresence(t, swarmC, { identity: idB })
  desk.open(ROOM)
  laptop.open(ROOM)
  other.open(ROOM)
  const met = Promise.all([
    waitFor(laptop, 'peers', (count) => count === 2),
    waitFor(other, 'peers', (count) => count === 2)
  ])
  await connect(swarmA, swarmB)
  await connect(swarmA, swarmC)
  await met
  t.alike(laptop.mine, [], 'nobody of yours in a call yet')

  const heard = Promise.all([
    waitFor(laptop, 'call', () => laptop.mine.length === 1),
    waitFor(other, 'call', () => other.call.size === 1)
  ])
  desk.callState.joinCall({ callId: '000001700000000-0a0b0c0d', start: Date.now() - 5000 })
  await heard
  t.is(laptop.call.size, 0, 'your desk is not someone else in the call: nothing rings')
  const [yours] = laptop.mine
  t.is(yours.callId, '000001700000000-0a0b0c0d', 'its call, so joining from here is the same one')
  t.ok(yours.start <= Date.now() - 4000, 'and when it began')
  t.is(yours.speaking, false)
  t.is(other.call.size, 1, 'the others see you once')
  t.alike(other.mine, [], 'and none of it is theirs')

  const speaking = waitFor(laptop, 'call', () => laptop.mine[0]?.speaking === true)
  desk.callState.setSpeaking(true)
  await speaking
  t.pass('a change of your other device is heard')

  const joined = waitFor(desk, 'call', () => desk.mine.length === 1)
  laptop.callState.joinCall({ callId: yours.callId, start: yours.start })
  await joined
  await sleep(100)
  t.is(desk.call.size, 0, 'both of your devices in the call: neither is a second person')
  t.is(laptop.call.size, 0)
  t.is(other.call.size, 1, 'one person for everyone else, on two devices')
  t.absent(desk.quality.has(idA.hex), 'your own device is not a connection of yours to read')

  const otherIn = waitFor(desk, 'call', (call) => call.has(idB.hex))
  other.callState.joinCall({ callId: yours.callId, start: yours.start })
  await otherIn
  t.alike([...desk.call.keys()], [idB.hex], 'someone else is someone else')
  t.is(desk.mine.length, 1)

  const left = waitFor(laptop, 'call', () => laptop.mine.length === 0)
  desk.callState.leaveCall()
  await left
  t.alike([...laptop.call.keys()], [idB.hex])
})

test('should drop its typing timers when it closes', async (t) => {
  const { a, b, idB } = await meet(t)
  if (!a.online.has(idB.hex)) await waitFor(a, 'online', onlineHas(idB.hex))
  const typing = waitFor(a, 'typing', (keys) => keys.length === 1)
  b.messages.sendTyping()
  await typing
  await a.close()
  t.ok(a.closed, 'closed with someone still typing')
})

test(
  'should hear eight questions from one person in ten seconds',
  { timeout: 120000 },
  async (t) => {
    const { a, b, idA, idB } = await inCall(t)
    const heard = []
    a.on('question', ({ question }) => heard.push(question.text))
    const question = (text) => ({
      callId: '000001700000000-0a0b0c0d',
      id: 'ab'.repeat(16),
      text,
      momentMs: 0
    })
    const eight = waitFor(a, 'question', () => heard.length === 8)
    for (let i = 0; i < 9; i++) t.is(b.messages.sendQuestionTo(idA.hex, question('q' + i)), 1)
    await eight
    await sleep(500)
    t.alike(heard, ['q0', 'q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7'], 'none past eight')
    a.callState.leaveCall()
    t.is(a.messages.sendQuestionTo(idB.hex, question('back')), 0, 'and none asked out of a call')
  }
)

test('should drop a question it gets out of a call, whatever got past the decoder', (t) => {
  const presence = new Presence({ on() {}, connections: new Set() })
  const heard = []
  presence.on('question', () => heard.push('question'))
  presence.messages._onquestion({}, {})
  t.alike(heard, [])
})
