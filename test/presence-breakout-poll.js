const test = require('brittle')
const b4a = require('b4a')
const { createSwarms, waitFor, newIdentity } = require('./helpers')
const {
  ROOM,
  sleep,
  createPresence,
  connect,
  callHas,
  inCall,
  rogue
} = require('./helpers/presence')

const breakoutWire = (extra = {}) => ({
  gen: 1,
  seed: '00112233445566778899aabbccddeeff',
  mode: 'count',
  n: 2,
  secs: 120,
  keys: ['1'.repeat(64), '2'.repeat(64)],
  ended: false,
  elapsed: 0,
  ...extra
})

const pollWire = (extra = {}) => ({
  gen: 1,
  seed: '00112233445566778899aabbccddeeff',
  kind: 'poll',
  question: 'Ship on Friday?',
  options: ['Yes', 'No'],
  anon: false,
  seal: false, // whether a hidden poll's votes are sealed (poll.js)
  ref: '',
  by: '1'.repeat(64),
  ms: 10,
  vote: { rev: 1, v: 0 },
  done: false,
  open: null,
  ...extra
})

test('should carry the break to the people in the call, and to whoever comes in later', async (t) => {
  const { a, b, idA } = await inCall(t)
  const state = breakoutWire()
  t.is(a.messages.sendBreakout(state), 1, 'out on the one connection in the call')
  t.alike(await waitFor(b, 'breakout'), { from: idA.hex, breakout: state })

  b.breakoutSource = () => breakoutWire({ ended: true })
  a.callState.leaveCall()
  await waitFor(b, 'call', (call) => call.size === 0)
  t.is(a.messages.sendBreakout(state), 0, 'out of the call there is nobody to tell')
  const late = waitFor(a, 'breakout')
  a.callState.joinCall()
  t.ok((await late).breakout.ended, 'it gets the break as B holds it')
  b.setBanned(new Set([idA.hex]))
  await sleep(100)
  t.is(b.messages.sendBreakout(state), 0, 'nothing of it to someone the room keeps out')
})

test('should say its group in its call state, and send audio only within it', async (t) => {
  const { a, b, idA, idB } = await inCall(t)
  const said = { id: '00112233445566778899aabbccddeeff', group: 1 }
  const grouped = waitFor(b, 'call', (call) => call.get(idA.hex)?.group?.group === 1)
  a.callState.setGroup(said)
  t.alike((await grouped).get(idA.hex).group, said, 'B reads A’s group')
  b.channels
    .values()
    .next()
    .value.messages[2].send({
      call: 0,
      speaking: true,
      group: { id: 'NOPE', group: 99 }
    })
  await waitFor(a, 'call', (call) => call.get(idB.hex)?.speaking === true)
  t.is(a.call.get(idB.hex).group, null, 'a group that is not one is none, and B stays in')

  // In different groups: nothing goes, and what comes is dropped
  let apart = true
  a.hears = () => !apart
  b.hears = () => true // an app that sends to everyone, like one from before breakouts
  let heardA = 0
  let heardB = 0
  a.on('audio', () => heardA++)
  b.on('audio', () => heardB++)
  t.is(
    a.streams.sendAudio(b4a.from('frame'), { seq: 1, at: 1 }),
    0,
    'A sends nothing to another group'
  )
  t.is(a.streams.sendVideo(b4a.from('frame'), { seq: 1, at: 1 }), 0, 'nor video')
  t.is(a.messages.sendReaction('👍'), 0, 'nor reactions')
  b.streams.sendAudio(b4a.from('frame'), { seq: 1, at: 1 })
  b.streams.sendVideo(b4a.from('frame'), { seq: 1, at: 1, key: true })
  let frames = 0
  a.on('video', () => frames++)
  let asked = 0
  a.on('keyframe', () => asked++)
  b.messages.requestKeyframe(idA.hex)
  await sleep(150)
  t.is(heardA + heardB + frames + asked, 0, 'and A drops what B sends to everyone')

  // The same group: both ways again
  apart = false
  const back = waitFor(a, 'audio')
  b.streams.sendAudio(b4a.from('frame'), { seq: 2, at: 1 })
  await back
  t.is(
    a.streams.sendAudio(b4a.from('frame'), { seq: 2, at: 1 }),
    1,
    'together, they hear each other'
  )

  // Out of the call, its group goes
  a.callState.setGroup(said)
  const left = waitFor(b, 'call', (call) => call.size === 0)
  a.callState.leaveCall()
  await left
  t.is(a._group, null)
})

test('should carry a line to every group, whatever group they are in', async (t) => {
  const { a, b, idA } = await inCall(t)
  a.hears = () => false
  b.hears = () => false
  const heard = waitFor(b, 'line')
  t.is(a.messages.sendLine('Two minutes left'), 1, 'it goes to people of another group too')
  t.alike(await heard, { from: idA.hex, text: 'Two minutes left' })
  let lines = 0
  b.on('line', () => lines++)
  a.channels.values().next().value.messages[7].send({ kind: 'line', text: '   ' })
  a.channels.values().next().value.messages[7].send({ kind: 'line', text: 42 })
  await sleep(100)
  t.is(lines, 0, 'an empty or broken line is dropped')
  b.callState.leaveCall()
  await waitFor(a, 'call', (call) => call.size === 0)
  t.is(a.messages.sendLine('hello'), 0, 'nobody out of the call hears it')
  a.callState.leaveCall()
  t.is(a.messages.sendLine('hello'), 0, 'nor from out of the call')
})

test('should hold a secure room to no break at all', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const members = new Set([idA.hex, idB.hex])
  const secret = b4a.alloc(32, 7)
  const a = createPresence(t, swarmA, { identity: idA, secret, members, capacity: 4 })
  const b = createPresence(t, swarmB, { identity: idB, secret, members, capacity: 4 })
  a.open(ROOM)
  b.open(ROOM)
  await connect(swarmA, swarmB)
  const seen = Promise.all([
    waitFor(a, 'call', callHas(idB.hex)),
    waitFor(b, 'call', callHas(idA.hex))
  ])
  a.callState.joinCall()
  b.callState.joinCall()
  await seen
  let heard = 0
  b.on('breakout', () => heard++)
  b.on('line', () => heard++)
  t.is(a.messages.sendBreakout(breakoutWire()), 0, 'a secure room says nothing of it')
  t.is(a.messages.sendLine('hello'), 0, 'nor sends a line')
  a.callState.setGroup({ id: '00112233445566778899aabbccddeeff', group: 1 })
  t.is(a._group, null, 'nor says a group')
  const channel = a.channels.values().next().value
  channel.messages[14].send(breakoutWire())
  channel.messages[7].send({ kind: 'line', text: 'hello' })
  channel.messages[2].send({ call: 0, speaking: false, group: { id: 'abcdef12', group: 1 } })
  await sleep(150)
  t.is(heard, 0, 'and hears nothing of it')
  t.is(b.call.get(idA.hex).group, null, 'nor reads a group')
})

test('should drop a break that is not one, and cut a flood of them', async (t) => {
  const { a, idB, breakout, voice, send, prove } = await rogue(t, { breakout: true })
  a.callState.joinCall()
  const heard = []
  a.on('breakout', (item) => heard.push(item))
  send(breakout, breakoutWire()) // before it says who it is
  await sleep(100)
  prove()
  send(voice, { call: 0, speaking: false })
  await waitFor(a, 'call', callHas(idB.hex))
  breakout.send('{not json')
  breakout.send(JSON.stringify({ ...breakoutWire(), pad: 'x'.repeat(5000) }))
  send(breakout, breakoutWire({ n: 20 }))
  send(breakout, [1, 2])
  await sleep(150)
  t.is(heard.length, 0, 'nothing from before it was named, and nothing broken')
  for (let i = 0; i < 40; i++) send(breakout, breakoutWire({ elapsed: i }))
  await sleep(300)
  t.is(heard.length, 12, 'twelve in two seconds from one person, the rest dropped')
  t.is(heard[0].from, idB.hex)
})

test('should tell an older app of the break and its group without it minding', async (t) => {
  const { a, idB, voice, send, prove } = await rogue(t) // eight messages: no break, no round
  a.callState.joinCall()
  prove()
  send(voice, { call: 0, speaking: false })
  await waitFor(a, 'call', callHas(idB.hex))
  t.is(a.messages.sendBreakout(breakoutWire()), 1)
  a.callState.setGroup({ id: '00112233445566778899aabbccddeeff', group: 0 })
  t.is(a.messages.sendLine('hello'), 1)
  await sleep(150)
  t.is(a.peers, 1, 'the connection is still up')
})

test('should carry the poll to the people in the call, and to whoever comes in after it began', async (t) => {
  const { a, b, idA } = await inCall(t)
  const state = pollWire()
  t.is(a.messages.sendPoll(state), 1, 'out on the one connection in the call')
  const got = await waitFor(b, 'poll')
  t.alike(got, { from: idA.hex, poll: state }, 'named by the hello it proved')

  b.pollSource = () => pollWire({ done: true })
  a.callState.leaveCall()
  await waitFor(b, 'call', (call) => call.size === 0)
  t.is(a.messages.sendPoll(state), 0, 'out of the call there is nobody to tell')
  const late = waitFor(a, 'poll')
  a.callState.joinCall()
  await waitFor(b, 'call', callHas(idA.hex))
  t.is((await late).poll.done, true, 'it gets the state as B holds it, as it comes in')

  b.pollSource = () => null
  a.callState.leaveCall()
  await waitFor(b, 'call', (call) => call.size === 0)
  let heard = 0
  a.on('poll', () => heard++)
  a.callState.joinCall()
  await waitFor(b, 'call', callHas(idA.hex))
  await sleep(100)
  t.is(heard, 0, 'and nothing when there is no poll')
})

test('should tell a connection that is in the call about the poll when this side greets it', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = createPresence(t, swarmA, { identity: idA })
  const b = createPresence(t, swarmB, { identity: idB })
  a.pollSource = () => pollWire({ done: true })
  a.open(ROOM)
  b.open(ROOM)
  a.callState.joinCall()
  b.callState.joinCall()
  const heard = waitFor(b, 'poll')
  await connect(swarmA, swarmB)
  t.is((await heard).poll.done, true, 'a connection made during the call hears the poll')
})

test('should keep a poll out of what it should not reach', async (t) => {
  const { a, b, idB } = await inCall(t)
  const polls = []
  b.on('poll', (poll) => polls.push(poll))
  a.callState.leaveCall()
  await waitFor(b, 'call', (call) => call.size === 0)
  a.channels.values().next().value.messages[15].send(pollWire())
  await sleep(100)
  t.is(polls.length, 0, 'not from someone out of the call')
  const back = waitFor(b, 'call', (call) => call.size === 1)
  a.callState.joinCall()
  await back
  b.callState.leaveCall()
  await waitFor(a, 'call', (call) => call.size === 0)
  a.channels.values().next().value.messages[15].send(pollWire())
  await sleep(100)
  t.is(polls.length, 0, 'nor to someone out of the call')
  // and nothing to or from someone the room keeps out
  b.callState.joinCall()
  await waitFor(a, 'call', (call) => call.has(idB.hex))
  a.pollSource = () => pollWire()
  a.setBanned(new Set([idB.hex]))
  await sleep(100)
  t.is(a.messages.sendPoll(pollWire()), 0, 'no state goes to them')
  b.callState.leaveCall()
  await waitFor(a, 'call', (call) => call.size === 0)
  b.callState.joinCall()
  await waitFor(a, 'call', (call) => call.has(idB.hex))
  await sleep(100)
  t.is(polls.length, 0, 'and none when they come back into the call')
})

test('should hold a secure room to no poll at all', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const members = new Set([idA.hex, idB.hex])
  const secret = b4a.alloc(32, 7)
  const a = createPresence(t, swarmA, { identity: idA, secret, members, capacity: 4 })
  const b = createPresence(t, swarmB, { identity: idB, secret, members, capacity: 4 })
  a.open(ROOM)
  b.open(ROOM)
  await connect(swarmA, swarmB)
  const seen = Promise.all([
    waitFor(a, 'call', callHas(idB.hex)),
    waitFor(b, 'call', callHas(idA.hex))
  ])
  a.callState.joinCall()
  b.callState.joinCall()
  await seen
  b.pollSource = () => pollWire()
  let heard = 0
  b.on('poll', () => heard++)
  t.is(a.messages.sendPoll(pollWire()), 0, 'a secure room says nothing of it')
  a.channels.values().next().value.messages[15].send(pollWire())
  await sleep(150)
  t.is(heard, 0, 'and hears nothing of it')
})

test('should drop a poll that is not one, and cut a flood of them', async (t) => {
  const { a, idB, poll, voice, send, prove } = await rogue(t, { poll: true })
  a.callState.joinCall()
  const heard = []
  a.on('poll', (item) => heard.push(item))
  send(poll, pollWire()) // before it says who it is
  await sleep(100)
  prove()
  send(voice, { call: 0, speaking: false })
  await waitFor(a, 'call', callHas(idB.hex))
  poll.send('{not json')
  poll.send(JSON.stringify({ ...pollWire(), pad: 'x'.repeat(5000) }))
  send(poll, pollWire({ kind: 'quiz' }))
  send(poll, pollWire({ options: ['one'] }))
  send(poll, pollWire({ vote: { rev: 1, v: 9 } }))
  send(poll, [1, 2])
  await sleep(150)
  t.is(heard.length, 0, 'nothing from before it was named, and nothing broken')
  for (let i = 0; i < 40; i++) send(poll, pollWire({ vote: { rev: i + 1, v: 0 } }))
  await sleep(300)
  t.is(heard.length, 12, 'twelve in two seconds from one person, the rest dropped')
  t.is(heard[0].from, idB.hex)
  await sleep(2000)
  send(poll, pollWire({ vote: { rev: 99, v: 1 } }))
  await waitFor(a, 'poll', (item) => item.poll.vote.rev === 99)
})

test('should tell an older app of the poll without it minding', async (t) => {
  const { a, idB, voice, send, prove } = await rogue(t, { breakout: true }) // it has no poll
  a.callState.joinCall()
  prove()
  send(voice, { call: 0, speaking: false })
  await waitFor(a, 'call', callHas(idB.hex))
  t.is(a.messages.sendPoll(pollWire()), 1)
  await sleep(150)
  t.is(a.peers, 1, 'the connection is still up')
})
