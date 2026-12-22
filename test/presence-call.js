const test = require('brittle')
const { createSwarms, waitFor } = require('./helpers')
const {
  ROOM,
  sleep,
  createPresence,
  connect,
  meet,
  onlineHas,
  callHas,
  inCall,
  rogue
} = require('./helpers/presence')

const handOf = (key) => (call) => call.get(key)?.handAt

test('should say who records the call, and stop saying it on leaving', async (t) => {
  const { a, b, idA } = await inCall(t)
  t.absent(a.recording)
  const on = waitFor(b, 'call', (call) => call.get(idA.hex)?.recording === true)
  a.callState.setRecording(true)
  t.ok(a.recording)
  await on
  const off = waitFor(b, 'call', (call) => call.get(idA.hex)?.recording === false)
  a.callState.setRecording(false)
  await off
  a.callState.setRecording(true)
  a.callState.leaveCall()
  t.absent(a.recording, 'leaving the call stops it')
  a.callState.setRecording(true)
  t.absent(a.recording, 'nothing to say out of a call')
})

test('should say who hosts a studio recording, and stop saying it on leaving', async (t) => {
  const { a, b, idA } = await inCall(t)
  t.absent(a.studio)
  const on = waitFor(b, 'call', (call) => call.get(idA.hex)?.studio === true)
  a.callState.setStudio(true)
  await on
  const off = waitFor(b, 'call', (call) => call.get(idA.hex)?.studio === false)
  a.callState.setStudio(false)
  await off
  a.callState.setStudio(true)
  a.callState.leaveCall()
  t.absent(a.studio, 'leaving the call stops it')
  a.callState.setStudio(true)
  t.absent(a.studio, 'nothing to say out of a call')
})

test('should say whose computer tells apart the voices of the people at it, and stop on leaving', async (t) => {
  const { a, b, idA } = await inCall(t)
  t.absent(a.tellsVoices)
  const on = waitFor(b, 'call', (call) => call.get(idA.hex)?.voices === true)
  a.callState.setVoices(true)
  await on
  const off = waitFor(b, 'call', (call) => call.get(idA.hex)?.voices === false)
  a.callState.setVoices(false)
  await off
  a.callState.setVoices(true)
  a.callState.leaveCall()
  t.absent(a.tellsVoices, 'leaving the call stops it')
  a.callState.setVoices(true)
  t.absent(a.tellsVoices, 'nothing to say out of a call')
})

test('should say a call is a huddle, and stop saying it on leaving', async (t) => {
  const { a, b, idA } = await meet(t)
  if (!b.online.has(idA.hex)) await waitFor(b, 'online', onlineHas(idA.hex))
  const on = waitFor(b, 'call', (call) => call.get(idA.hex)?.huddle === true)
  a.callState.joinCall({ huddle: true })
  t.ok(a.huddle)
  await on
  a.callState.leaveCall()
  t.absent(a.huddle, 'leaving the call stops it')
  const plain = waitFor(b, 'call', (call) => call.get(idA.hex)?.huddle === false)
  a.callState.joinCall({ callId: '001700000000500-0a1b2c3d' })
  await plain
  const merged = waitFor(b, 'call', (call) => call.get(idA.hex)?.huddle === true)
  a.callState.setCall({ callId: '001700000000100-ffffffff', start: Date.now(), huddle: true })
  await merged
  t.ok(a.huddle, 'setCall says the huddle it is given')
  a.callState.setCall({ callId: '001700000000050-ffffffff', start: Date.now() })
  t.ok(a.huddle, 'and keeps it when given none')
  a.callState.leaveCall()
})

test('should share the call id and when the call began, and switch to a smaller id', async (t) => {
  const { a, b, idA } = await meet(t)
  if (!b.online.has(idA.hex)) await waitFor(b, 'online', onlineHas(idA.hex))
  const first = '001700000000500-0a1b2c3d'
  const earlier = '001700000000100-ffffffff'
  a.callState.setCall({ callId: earlier, start: 0 })
  t.is(a.callId, null)

  const joined = waitFor(b, 'call', (call) => call.get(idA.hex)?.callId === first)
  a.callState.joinCall({ callId: first, start: Date.now() - 5000 })
  t.is(a.callId, first)
  const call = (await joined).get(idA.hex)
  t.ok(Math.abs(Date.now() - 5000 - call.start) < 300, 'the call began 5 s ago, on B too')
  t.ok(Date.now() - call.since < 300, 'though A only just joined')

  const switched = waitFor(b, 'call', (next) => next.get(idA.hex)?.callId === earlier)
  a.callState.setCall({ callId: earlier, start: Date.now() - 9000 })
  const moved = (await switched).get(idA.hex)
  t.ok(Math.abs(Date.now() - 9000 - moved.start) < 300, 'a new id brings its own start')
  t.is(moved.since, call.since, 'A is still in it since the same moment')

  const talking = waitFor(b, 'call', (next) => next.get(idA.hex)?.speaking === true)
  a.callState.setSpeaking(true)
  t.is((await talking).get(idA.hex).start, moved.start, 'talking keeps when the call began')

  const left = waitFor(b, 'call', (next) => next.size === 0)
  await a.callState.leaveCall()
  await left
  t.is(a.callId, null)
})

test('should carry the canvas to the people in the call, and only from them', async (t) => {
  const { a, b, idA } = await inCall(t)
  const boardId = '001700000000000-0a1b2c3d'
  const op = { id: 'svc', data: { type: 'component' }, at: 1, deleted: false }
  const heard = []
  b.on('canvas', (live) => heard.push(live))

  const got = waitFor(b, 'canvas', (live) => live.ops)
  t.is(a.messages.sendCanvas({ boardId, ops: [op] }), 1, 'to B, who is in the call')
  t.alike(await got, { from: idA.hex, boardId, ops: [op] })
  const moved = waitFor(b, 'canvas', (live) => live.cursor !== undefined)
  a.messages.sendCanvas({ boardId, cursor: { x: 1, y: 2, sel: [] } })
  t.alike((await moved).cursor, { x: 1, y: 2, sel: [] })

  const typed = waitFor(b, 'canvas', (live) => live.note)
  a.messages.sendCanvas({ boardId, note: { id: 'b1', text: 'hi' } })
  t.alike(await typed, { from: idA.hex, boardId, note: { id: 'b1', text: 'hi' } })
  heard.length = 2

  const [channel] = a.channels
  channel.messages[6].send({ boardId: 'not a call id', cursor: null })
  channel.messages[6].send({ boardId, note: { id: 'a b', text: 'x' } })
  await sleep(200)

  b.callState.leaveCall()
  await waitFor(a, 'call', (call) => call.size === 0)
  t.is(a.messages.sendCanvas({ boardId, cursor: null }), 0)
  channel.messages[6].send({ boardId, cursor: null })
  await sleep(200)
  const back = waitFor(a, 'call', (call) => call.size === 1)
  b.callState.joinCall()
  await back
  a.callState.leaveCall()
  t.is(a.messages.sendCanvas({ boardId, cursor: null }), 0, 'not in the call: nothing goes out')
  await waitFor(b, 'call', (call) => call.size === 0)
  channel.messages[6].send({ boardId, cursor: null })
  await sleep(200)
  t.is(heard.length, 2, 'only the two from someone in the call, while B was in it')
})

test('should share a raised hand and since when, and keep its place', async (t) => {
  const { a, b, idA } = await inCall(t)
  a.callState.setHand(false)
  t.absent(a.hand)
  t.is(a.handAt, null)

  const raised = waitFor(b, 'call', (call) => typeof handOf(idA.hex)(call) === 'number')
  a.callState.setHand(true)
  t.ok(a.hand)
  const at = handOf(idA.hex)(await raised)
  t.ok(Math.abs(at - a.handAt) < 300, 'raised just now, on B too')

  a.callState.setHand(true)
  const talking = waitFor(b, 'call', (call) => call.get(idA.hex)?.speaking === true)
  a.callState.setSpeaking(true)
  t.is(handOf(idA.hex)(await talking), at, 'a later state keeps when it was raised')

  const lowered = waitFor(b, 'call', (call) => handOf(idA.hex)(call) === null)
  a.callState.setHand(false)
  await lowered
  await sleep(20)
  const again = waitFor(b, 'call', (call) => typeof handOf(idA.hex)(call) === 'number')
  a.callState.setHand(true)
  t.ok(handOf(idA.hex)(await again) > at, 'raised again: at the back of the line')

  const left = waitFor(b, 'call', (call) => call.size === 0)
  await a.callState.leaveCall()
  await left
  t.absent(a.hand, 'leaving the call lowers it')
  a.callState.setHand(true)
  t.absent(a.hand, 'out of the call there is no hand to raise')
})

test('should share a vote to move on from the agenda, and drop one that is not a vote (11.15)', async (t) => {
  const { a, b, idA } = await inCall(t)
  const vote = { item: 'abc', since: 5 }
  t.is(a.moveOn, null)
  const voted = waitFor(b, 'call', (call) => call.get(idA.hex)?.moveOn?.item === 'abc')
  a.callState.setMoveOn(vote)
  t.alike(a.moveOn, vote)
  t.alike((await voted).get(idA.hex).moveOn, vote, 'B counts it as A’s')

  a.callState.setMoveOn({ ...vote })
  a.callState.setMoveOn({ item: 'a b', since: 1 })
  t.alike(a.moveOn, vote, 'and a vote that is not one changes nothing')

  const back = waitFor(b, 'call', (call) => call.get(idA.hex)?.moveOn === null)
  a.callState.setMoveOn(null)
  await back
  t.is(a.moveOn, null, 'taken back')

  a.callState.setMoveOn(vote)
  a.callState.leaveCall()
  t.is(a.moveOn, null, 'leaving the call takes it back')
  a.callState.setMoveOn(vote)
  t.is(a.moveOn, null, 'out of a call there is no vote to cast')
})

test('should read a vote from an older app or a modified one as none (11.15)', async (t) => {
  const { a, idB, voice, send, prove } = await rogue(t)
  a.callState.joinCall()
  prove()
  send(voice, { call: 0, speaking: false })
  await waitFor(a, 'call', callHas(idB.hex))
  t.is(a.call.get(idB.hex).moveOn, null, 'an app before 11.15 sends none')
  const odd = waitFor(a, 'call', (call) => call.get(idB.hex)?.speaking === true)
  send(voice, { call: 0, speaking: true, moveOn: { item: 'a b', since: -1 } })
  t.is((await odd).get(idB.hex).moveOn, null, 'one that is not a vote')
  const good = waitFor(a, 'call', (call) => call.get(idB.hex)?.moveOn?.item === 'x1')
  send(voice, { call: 0, speaking: true, moveOn: { item: 'x1', since: 9 } })
  t.alike((await good).get(idB.hex).moveOn, { item: 'x1', since: 9 })
})

test('should carry reactions to the people in the call, a few at a time', async (t) => {
  const { a, b, idA } = await inCall(t)
  const heard = []
  b.on('reaction', (reaction) => heard.push(reaction))
  const [channel] = a.channels
  channel.messages[7].send({ kind: 'reaction', emoji: 'two words' })
  channel.messages[7].send({ kind: 'reaction', emoji: '' })
  channel.messages[7].send({ kind: 'reaction', emoji: 7 })
  channel.messages[7].send({ kind: 'wave' })
  channel.messages[7].send(null)
  channel.messages[7].send('👍')

  const got = waitFor(b, 'reaction')
  t.is(a.messages.sendReaction('👍'), 1, 'to B, who is in the call')
  t.alike(await got, { from: idA.hex, emoji: '👍' }, 'and nothing that is not a reaction')
  for (let i = 0; i < 12; i++) a.messages.sendReaction('🎉')
  await sleep(300)
  t.is(heard.length, 8, 'eight in two seconds from one person, the rest dropped')

  b.callState.leaveCall()
  await waitFor(a, 'call', (call) => call.size === 0)
  t.is(a.messages.sendReaction('👍'), 0)
  channel.messages[7].send({ kind: 'reaction', emoji: '👍' })
  await sleep(200)
  const back = waitFor(a, 'call', (call) => call.size === 1)
  b.callState.joinCall()
  await back
  a.callState.leaveCall()
  t.is(a.messages.sendReaction('👍'), 0, 'not in the call: nothing goes out')
  await waitFor(b, 'call', (call) => call.size === 0)
  channel.messages[7].send({ kind: 'reaction', emoji: '👍' })
  await sleep(200)
  t.is(heard.length, 8)
})

test('should keep working when a peer sends what is not JSON, or too much of it', async (t) => {
  const { a, idB, hello, voice, canvas, event, send, prove } = await rogue(t)
  a.callState.joinCall()
  for (const message of [hello, voice, canvas, event]) message.send('{not json')
  hello.send(JSON.stringify({ key: idB.hex, proof: 'ab'.repeat(5000) }))
  voice.send(JSON.stringify({ call: 0, speaking: true, pad: 'x'.repeat(5000) }))
  event.send(JSON.stringify({ kind: 'reaction', emoji: '👍', pad: 'x'.repeat(5000) }))
  await sleep(200)
  t.is(a.peers, 1, 'the connection is still up')
  t.is(a.online.size, 0, 'and nobody named')

  prove()
  const named = waitFor(a, 'call', callHas(idB.hex))
  send(voice, { call: 0, speaking: false })
  await named
  const reacted = waitFor(a, 'reaction')
  send(event, { kind: 'reaction', emoji: '👍' })
  t.alike(await reacted, { from: idB.hex, emoji: '👍' }, 'and it still hears what is right')
})

test('should cut floods of call events and voice states from one person', async (t) => {
  const { a, idA, idB, voice, event, send, prove } = await rogue(t)
  a.callState.joinCall()
  const heard = []
  a.on('reaction', (reaction) => heard.push(reaction))
  a.on('control', (control) => heard.push(control))
  send(event, { kind: 'control', action: 'remove', key: idA.hex })
  send(voice, { call: 0, speaking: false })
  await sleep(100)
  prove()
  await waitFor(a, 'call', callHas(idB.hex))
  t.alike(heard, [], 'nothing from before it was named')

  send(event, { kind: 'reaction', emoji: '<img src=x onerror=alert(1)>' })
  send(event, { kind: 'reaction', emoji: '🫠' })
  send(event, { kind: 'control', action: 'mute', key: 'f'.repeat(64) })
  send(event, { kind: 'control', action: 'format-disk', key: idA.hex })
  send(event, [1, 2, 3])
  for (let i = 0; i < 300; i++) send(event, { kind: 'reaction', emoji: '🎉' })
  for (let i = 0; i < 300; i++) send(event, { kind: 'control', action: 'mute', key: idA.hex })
  let calls = 0
  a.on('call', () => calls++)
  for (let i = 0; i < 300; i++) {
    send(voice, { call: 1000, speaking: i % 2 === 0, hand: i % 3 === 0 ? 50 : null })
  }
  await sleep(1100)
  send(voice, { call: 1000, speaking: true, hand: 50 })
  await sleep(400)
  t.is(heard.length, 8, 'eight call events in two seconds from one person, the rest dropped')
  t.ok(
    heard.every((item) => item.emoji === '🎉'),
    'only reactions Capy sends'
  )
  t.ok(calls <= 32, `the voice states were cut to a few a second (${calls})`)
  const last = a.call.get(idB.hex)
  t.ok(last.speaking && last.handAt !== null, 'the latest state wins once the flood is cut')

  await sleep(2000)
  const again = waitFor(a, 'reaction')
  send(event, { kind: 'reaction', emoji: '👏' })
  t.is((await again).emoji, '👏', 'a moment later it is heard again')

  for (let i = 0; i < 30; i++) send(voice, { call: 1000, speaking: i % 2 === 0 })
  await waitFor(a, 'call', (call) => call.get(idB.hex)?.speaking === false)
  await sleep(100)
  await a.close()
  t.is(a._throttles.size, 0, 'no timer left behind')
})

test('should send a control only to the person it is for', async (t) => {
  const { a, b, idA, idB } = await inCall(t)
  const controls = []
  b.on('control', (control) => controls.push(control))
  const got = waitFor(b, 'control')
  t.is(a.messages.sendControl(idB.hex, 'mute'), 1)
  t.alike(await got, { from: idA.hex, action: 'mute' })
  t.is(a.messages.sendControl(idA.hex, 'remove'), 0, 'nobody else here has that key')

  const [channel] = a.channels
  channel.messages[7].send({ kind: 'control', action: 'mute', key: 'someone else' })
  channel.messages[7].send({ kind: 'control', action: 'explode', key: idB.hex })
  const lowered = waitFor(b, 'control')
  a.messages.sendControl(idB.hex, 'lower')
  t.is((await lowered).action, 'lower', 'and nothing meant for someone else')
  t.is(controls.length, 2)
})

test('should open a room on a connection that still has its channel from a presence before', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = createPresence(t, swarmA)
  const b = createPresence(t, swarmB)
  a.open(ROOM)
  b.open(ROOM)
  await connect(swarmA, swarmB)
  await waitFor(a, 'peers', (count) => count === 1)
  const again = createPresence(t, swarmA)
  again.open(ROOM)
  t.is(again.peers, 0)
  t.is(a.peers, 1, 'the first one goes on')
})
