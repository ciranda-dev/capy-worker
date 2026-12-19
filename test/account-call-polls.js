const test = require('brittle')
const Corestore = require('corestore')
const path = require('path')
const Account = require('../workers/lib/account')
const { createSwarms, newIdentity, next } = require('./helpers')
const { openAccount, twoPeople, callWith, findPerson, until } = require('./helpers/account')

test('should run polls in the call and keep their results under it (11.16)', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  t.exception(() => a.callTools.startPoll(roomA, { kind: 'poll' }), /Join the call first/)
  t.exception(() => a.callTools.votePoll(roomA, 0), /Join the call first/)
  t.exception(() => a.callTools.endPoll(roomA), /Join the call first/)
  await t.exception(a.callTools.getPolls(roomA, 'nope'), /call id/)
  const bothA = next(
    a,
    'call',
    callWith(roomA, (people) => people.length === 2)
  )
  const bothB = next(
    b,
    'call',
    callWith(roomB, (people) => people.length === 2)
  )
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  await Promise.all([bothA, bothB])
  const callId = a._live.get(roomA).call.id
  t.exception(() => a.callTools.endPoll(roomA), /no poll/)
  t.exception(
    () => a.callTools.startPoll(roomA, { kind: 'poll', question: '', options: ['a', 'b'] }),
    /question/
  )

  // A quick poll: live counts, who voted what, closed by the last vote
  const seenB = next(b, 'poll', (id, view) => id === roomB && view)
  a.callTools.startPoll(roomA, {
    kind: 'poll',
    question: 'Ship on Friday?',
    options: ['Yes', 'No']
  })
  const [, heard] = await seenB
  t.is(heard.question, 'Ship on Friday?')
  t.is(heard.by, idA.hex)
  t.ok(heard.ms >= 0)
  t.exception(
    () => b.callTools.startPoll(roomB, { kind: 'poll', question: 'x', options: ['a', 'b'] }),
    /already on/
  )
  const counted = next(b, 'poll', (id, view) => id === roomB && view.counts[0] === 1)
  a.callTools.votePoll(roomA, 0)
  t.alike((await counted)[1].votes, [[idA.hex, 0]])
  const closedA = next(a, 'poll', (id, view) => id === roomA && view.done)
  b.callTools.votePoll(roomB, 1)
  const [, closed] = await closedA
  t.alike(closed.counts, [1, 1], 'the last vote closed it for everyone')
  t.exception(() => b.callTools.votePoll(roomB, 0), /closed/)

  // The result is a record of the call, the same on both
  for (const [account, room] of [
    [a, roomA],
    [b, roomB]
  ]) {
    await until(async () => (await account.callTools.getPolls(room, callId)).length === 1)
    const [result] = await account.callTools.getPolls(room, callId)
    t.is(result.question, 'Ship on Friday?')
    t.alike(result.tally, [1, 1])
    t.alike(
      result.votes.map((vote) => [vote.key, vote.v]).sort(),
      [
        [idA.hex, 0],
        [idB.hex, 1]
      ].sort()
    )
    t.is(result.starter, idA.hex)
  }

  // A poker round: hidden until someone reveals, then kept with who chose what
  a.callTools.startPoll(roomA, {
    kind: 'poker',
    question: 'Login page',
    ref: 'task:001760850000000-0a1b2c3d'
  })
  await until(() => b._live.get(roomB).poll.view?.kind === 'poker')
  a.callTools.votePoll(roomA, 4)
  await until(() => b._live.get(roomB).poll.view.voted.length === 1)
  t.is(b._live.get(roomB).poll.view.counts, null, 'hidden')
  b.callTools.endPoll(roomB)
  await until(async () => (await a.callTools.getPolls(roomA, callId)).length === 2)
  const poker = (await a.callTools.getPolls(roomA, callId)).find((poll) => poll.kind === 'poker')
  t.alike(poker.votes, [{ key: idA.hex, v: 4 }])
  t.is(poker.ref, 'task:001760850000000-0a1b2c3d')

  // An anonymous poll keeps no names
  a.callTools.startPoll(roomA, {
    kind: 'poll',
    question: 'Be honest',
    options: ['a', 'b'],
    anon: true
  })
  await until(() => b._live.get(roomB).poll.view?.anon === true)
  b.callTools.votePoll(roomB, 1)
  a.callTools.endPoll(roomA)
  await until(async () => (await b.callTools.getPolls(roomB, callId)).length === 3)
  const anon = (await b.callTools.getPolls(roomB, callId)).find((poll) => poll.anon)
  t.alike([anon.tally, anon.votes], [[0, 1], []])

  // The call's notes carry them
  await until(async () => (await a.callTools.getPolls(roomA, callId)).length === 3) // they reach A too
  const notes = await a.history.getNotes(roomA, callId)
  t.alike(
    notes.polls.map((poll) => poll.kind),
    ['poll', 'poker', 'poll']
  )

  // Leaving takes the live poll away; nothing is kept of one nobody closed
  a.callTools.startPoll(roomA, { kind: 'fist', question: 'Ready?' })
  await until(() => b._live.get(roomB).poll.view?.kind === 'fist')
  const gone = next(a, 'poll', (id, view) => id === roomA && view === null)
  await a.calls.leaveCall(roomA)
  await gone
  t.exception(() => a.callTools.endPoll(roomA), /Join the call first/)
  await sleep(100)
  t.is((await b.callTools.getPolls(roomB, callId)).length, 3)
  await b.calls.leaveCall(roomB)
})

test("should keep a secure room's call free of any poll", async (t) => {
  const { a, roomA } = await twoPeople(t)
  const live = a._live.get(roomA)
  Object.defineProperty(live.room, 'secure', { get: () => true, configurable: true })
  a.calls.joinCall(roomA)
  t.is(live.poll, undefined, 'no poll to start')
  t.exception(() => a.callTools.startPoll(roomA, { kind: 'poll' }), /secure room has no polls/)
  t.alike(await a.callTools.getPolls(roomA, a._live.get(roomA).call.id), [])
  delete live.room.secure
  await a.calls.leaveCall(roomA)
})

test('should raise hands, pass reactions, and obey only the owner in the call', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  while (b._live.get(roomB).owner !== idA.hex) await sleep(50) // the owner record replicates

  t.exception(() => a.calls.setHand(roomA, true), /Join the call first/)
  t.exception(() => a.calls.setHand(roomA, 'up'), /true or false/)
  t.exception(() => a.calls.react(roomA, '👍'), /Join the call first/)
  t.exception(() => a.calls.react(roomA, '💩'), /Not a reaction/)
  await t.exception(a.calls.controlCall(roomA, idB.hex, 'mute'), /Join the call first/)
  await t.exception(a.calls.controlCall(roomA, 42, 'mute'), /identity key/)
  await t.exception(a.calls.controlCall(roomA, idB.hex, 'end'), /mute, lower or remove/)

  const bothA = next(
    a,
    'call',
    callWith(roomA, (people) => people.length === 2)
  )
  const bothB = next(
    b,
    'call',
    callWith(roomB, (people) => people.length === 2)
  )
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  await Promise.all([bothA, bothB])

  const hand = (account, roomId, key) => findPerson(account.calls.getCall(roomId), key)?.hand
  const raised = next(
    a,
    'call',
    callWith(roomA, (people) => findPerson(people, idB.hex).hand >= 0)
  )
  b.calls.setHand(roomB, true)
  t.ok(hand(b, roomB, idB.hex) >= 0, 'B sees its own hand up')
  await raised
  t.is(hand(a, roomA, idA.hex), null, "A's is down")

  const reacted = next(a, 'reaction', (id) => id === roomA)
  t.is(b.calls.react(roomB, '🎉'), 1)
  t.alike((await reacted)[1], { from: idB.hex, emoji: '🎉' })

  // B doesn't own the room: A doesn't obey it, even sent by hand
  await t.exception(b.calls.controlCall(roomB, idA.hex, 'remove'), /Only the room's owner/)
  const obeyed = []
  a.on('call-control', (...args) => obeyed.push(args))
  b._live.get(roomB).presence.messages.sendControl(idA.hex, 'remove')
  await sleep(200)
  t.alike(obeyed, [])
  t.is(a.calls.getCall(roomA).length, 2, 'A is still in the call')

  const muted = next(b, 'call-control', (id) => id === roomB)
  t.is(await a.calls.controlCall(roomA, idB.hex, 'mute'), 1)
  t.alike((await muted)[1], { by: idA.hex, action: 'mute' }, 'the view mutes the mic')

  const lowered = next(
    a,
    'call',
    callWith(roomA, (people) => findPerson(people, idB.hex).hand === null)
  )
  await a.calls.controlCall(roomA, idB.hex, 'lower')
  await lowered
  t.is(hand(b, roomB, idB.hex), null, "the owner lowered B's hand")

  const removed = next(b, 'call-control', (id, { action }) => id === roomB && action === 'remove')
  const gone = next(
    a,
    'call',
    callWith(roomA, (people) => people.length === 1)
  )
  await a.calls.controlCall(roomA, idB.hex, 'remove')
  await removed
  await gone
  t.alike(
    b.calls.getCall(roomB).filter((person) => person.me),
    [],
    'B left the call'
  )

  // Out of this call on every device, B's own too, until it is over; the next one is new
  await until(() => b._live.get(roomB).presence.removals.isOut(idB.hex), 'B holds its removal')
  t.exception(() => b.calls.joinCall(roomB), /taken out of this call/)
  await a.calls.leaveCall(roomA)
  await until(() => !b._live.get(roomB).presence.removals.isOut(idB.hex), 'the call is over')
  const back = next(
    a,
    'call',
    callWith(roomA, (people) => people.length === 2)
  )
  b.calls.joinCall(roomB)
  a.calls.joinCall(roomA)
  await back
  t.pass('and can come back in the next call')
})

test('should refuse to talk in a call it is not in', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm, { identity: await newIdentity() })
  const id = await account.roomList.addRoom('Design', { at: 1 })
  t.exception(() => account.calls.setSpeaking(id, true), /Join the call first/)
  t.exception(() => account.calls.setSpeaking(id, 'yes'), /true or false/)
  t.exception(() => account.calls.joinCall('nope'), /Room not found/)
  await account.calls.leaveCall(id) // not in it: nothing to do
  t.alike(account.calls.getCall(id), [])
  account.calls.joinCall(id) // and closes while in it

  const [other] = await createSwarms(t, 1)
  const { account: anonymous } = await openAccount(t, other)
  const room = await anonymous.roomList.addRoom('Design', { at: 1 })
  t.exception(() => anonymous.calls.joinCall(room), /Calls need an identity/)
  await t.exception(anonymous.calls.endCall(room), /Only the room's owner/)
  const minutes = { callId: '001700000000000-0a1b2c3d', minutes: { title: 'x' } }
  await t.exception(anonymous.tasks.setMinutes(room, minutes), /Minutes need an identity/)
})

test('should give a secure room’s call notes with no polls (11.16)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const store = new Corestore(dir)
  const account = new Account(store.namespace('account'), swarm, {
    identity: await newIdentity(),
    secureDir: path.join(dir, 'secure-rooms')
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  const roomId = await account.roomList.addRoom('Private', { at: 1 }, { secure: true, capacity: 2 })
  const notes = await account.history.getNotes(roomId, '001700000000000-0a1b2c3d')
  t.alike(notes.polls, [], 'a secure room keeps none')
  t.alike(notes.segments, [])
})
