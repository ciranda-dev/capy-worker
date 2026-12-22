const AccountCallState = require('../workers/lib/account-call-state')
const test = require('brittle')
const b4a = require('b4a')
const { MISSING } = require('../workers/lib/discovery')
const { next } = require('./helpers')
const { once, twoPeople, callWith, findPerson, notesWhen, until } = require('./helpers/account')

test('should send live audio to the people in the call', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)

  const heard = next(b, 'audio', (roomId) => roomId === roomB)
  const sending = setInterval(
    () => a.transfers.sendAudio(roomA, b4a.from('frame'), { seq: 3, at: 9 }),
    100
  )
  const [, frame] = await heard
  clearInterval(sending)

  t.is(frame.from, idA.hex)
  t.is(frame.seq, 3)
  t.alike(frame.data, b4a.from('frame'))
})

test('should start a huddle without ringing, and keep a call someone joins a huddle', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const wakes = []
  a.roomList._wake = (roomId, kind) => {
    wakes.push(kind)
    return Promise.resolve(0)
  }
  const seen = next(
    b,
    'call',
    callWith(roomB, (people) => findPerson(people, idA.hex)?.huddle === true)
  )
  a.calls.joinCall(roomA, null, false, true)
  t.alike(wakes, [], 'nobody is rung')
  t.is(findPerson(a.calls.getCall(roomA), idA.hex).huddle, true)
  await seen

  const joined = next(
    a,
    'call',
    callWith(roomA, (people) => findPerson(people, idB.hex)?.huddle === true)
  )
  b.calls.joinCall(roomB)
  await joined
  t.is(findPerson(b.calls.getCall(roomB), idB.hex).huddle, true, 'B joined the huddle as one')

  await a.calls.leaveCall(roomA)
  const gone = next(
    a,
    'call',
    callWith(roomA, (people) => people.length === 0)
  )
  await b.calls.leaveCall(roomB)
  await gone
  const plain = next(
    b,
    'call',
    callWith(roomB, (people) => findPerson(people, idA.hex)?.huddle === false)
  )
  a.calls.joinCall(roomA)
  t.alike(wakes, ['ring'], 'a call rings')
  await plain
  b.calls.joinCall(roomB, null, false, true)
  t.is(findPerson(b.calls.getCall(roomB), idB.hex).huddle, false, 'a call that rang stays one')
  await a.calls.leaveCall(roomA)
  await b.calls.leaveCall(roomB)
})

test('should keep a call that two start at once a huddle only when both started one', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  const plain = next(
    b,
    'call',
    callWith(roomB, (people) => findPerson(people, idA.hex)?.huddle === false)
  )
  b.calls.joinCall(roomB)
  // a later id, and no time for B's call to reach A before A starts its own
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3)
  a.calls.joinCall(roomA, null, false, true)
  await plain
  t.is(a._live.get(roomA).call.id, b._live.get(roomB).call.id, 'one call, the earlier one')
  t.is(findPerson(a.calls.getCall(roomA), idA.hex).huddle, false, 'it rang: not a huddle')
  await a.calls.leaveCall(roomA)
  await b.calls.leaveCall(roomB)
})

test('should end a huddle that a call which rang merged into', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  const plain = next(
    b,
    'call',
    callWith(roomB, (people) => findPerson(people, idA.hex)?.huddle === false)
  )
  a.calls.joinCall(roomA, null, false, true)
  // an earlier id for A, and no time for A's huddle to reach B before B rings
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3)
  b.calls.joinCall(roomB)
  await plain
  t.is(a._live.get(roomA).call.id, b._live.get(roomB).call.id, 'one call, the earlier one')
  t.is(findPerson(a.calls.getCall(roomA), idA.hex).huddle, false, 'it rang: not a huddle')
  await a.calls.leaveCall(roomA)
  await b.calls.leaveCall(roomB)
})

test('should keep a call two start at once a huddle when both started one', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const wakes = []
  for (const account of [a, b]) {
    account.roomList._wake = (roomId, kind) => {
      wakes.push(kind)
      return Promise.resolve(0)
    }
  }
  const merged = next(
    a,
    'call',
    callWith(roomA, (people) => people.length === 2)
  )
  b.calls.joinCall(roomB, null, false, true)
  // a later id for A, and no time for B's huddle to reach A before A starts its own
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3)
  a.calls.joinCall(roomA, null, false, true)
  await merged
  await until(() => a._live.get(roomA).call.id === b._live.get(roomB).call.id)
  t.alike(wakes, [], 'nobody is rung')
  t.is(findPerson(a.calls.getCall(roomA), idA.hex).huddle, true, 'still a huddle')
  t.is(findPerson(b.calls.getCall(roomB), idB.hex).huddle, true)
  await a.calls.leaveCall(roomA)
  await b.calls.leaveCall(roomB)
})

test('should show everyone in the call whose computer tells apart the voices of the people at it', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  a.calls.setVoices(roomA, true)
  t.absent(a._live.get(roomA).presence.tellsVoices, 'nothing out of a call')
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  await next(
    b,
    'call',
    callWith(roomB, (people) => !!findPerson(people, idA.hex))
  )
  const seen = next(
    b,
    'call',
    callWith(roomB, (people) => findPerson(people, idA.hex)?.voices === true)
  )
  const mine = next(
    a,
    'call',
    callWith(roomA, (people) => findPerson(people, idA.hex)?.voices === true)
  )
  a.calls.setVoices(roomA, true)
  await Promise.all([seen, mine])
  t.pass('the others see it, and so does this computer')
  await a.calls.leaveCall(roomA)
  await b.calls.leaveCall(roomB)
})

test('should carry the sound and the ink of a shared screen to the people in the call', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  await next(
    b,
    'call',
    callWith(roomB, (people) => !!findPerson(people, idA.hex))
  )
  a.calls.setScreen(roomA, true)
  await next(
    b,
    'call',
    callWith(roomB, (people) => findPerson(people, idA.hex)?.screen === true)
  )

  const sound = next(b, 'screen-audio', (roomId) => roomId === roomB)
  const ink = next(b, 'screen-ink', (roomId) => roomId === roomB)
  const sending = setInterval(() => {
    a.transfers.sendAudio(roomA, b4a.from('sound'), { seq: 3, at: 9, track: 'screen' })
    a.boards.sendCanvas(roomA, { ink: { screen: idA.hex, kind: 'laser', point: [0.25, 0.75] } })
  }, 100)
  const [[, frame], [, drawn]] = await Promise.all([sound, ink])
  clearInterval(sending)

  t.is(frame.from, idA.hex)
  t.alike(frame.data, b4a.from('sound'))
  t.is(drawn.from, idA.hex)
  t.alike(drawn.ink, { screen: idA.hex, kind: 'laser', point: [0.25, 0.75] })
})

test('should share your camera with the people in the call', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  t.exception(() => a.calls.setCamera(roomA, true), /Join the call first/)
  t.exception(() => a.calls.requestKeyframe(roomA, idB.hex), /Join the call first/)
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  t.exception(() => a.calls.setCamera(roomA, 'yes'), /true or false/)
  t.exception(() => a.calls.requestKeyframe(roomA, 42), /identity key/)

  const shown = next(
    b,
    'call',
    callWith(roomB, (people) => findPerson(people, idA.hex)?.video === true)
  )
  const mine = next(
    a,
    'call',
    callWith(roomA, (people) => findPerson(people, idA.hex)?.video === true)
  )
  a.calls.setCamera(roomA, true)
  await mine
  await shown
  t.pass('A and B see the camera on')

  const heard = next(b, 'video', (roomId) => roomId === roomB)
  const sending = setInterval(
    () => a.transfers.sendVideo(roomA, b4a.from('vp8'), { seq: 8, at: 9, key: true }),
    100
  )
  const [, frame] = await heard
  clearInterval(sending)
  t.is(frame.from, idA.hex)
  t.is(frame.seq, 8)
  t.ok(frame.key)
  t.alike(frame.data, b4a.from('vp8'))

  const asked = next(a, 'keyframe', (roomId) => roomId === roomA)
  t.is(b.calls.requestKeyframe(roomB, idA.hex), 1)
  const [, track] = await asked
  t.is(track, 'camera', 'A is asked for a keyframe of the camera')
})

test('should share your screen with the people in the call', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  t.exception(() => a.calls.setScreen(roomA, true), /Join the call first/)
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  t.exception(() => a.calls.setScreen(roomA, 'yes'), /true or false/)
  t.exception(() => b.calls.requestKeyframe(roomB, idA.hex, 'window'), /camera or screen/)

  const shown = next(
    b,
    'call',
    callWith(roomB, (people) => findPerson(people, idA.hex)?.screen === true)
  )
  const mine = next(
    a,
    'call',
    callWith(roomA, (people) => findPerson(people, idA.hex)?.screen === true)
  )
  a.calls.setScreen(roomA, true)
  await mine
  await shown
  t.pass('A and B see the screen shared')

  const heard = next(b, 'video', (roomId, frame) => roomId === roomB && frame.track === 'screen')
  const sending = setInterval(
    () =>
      a.transfers.sendVideo(roomA, b4a.from('slides'), {
        seq: 4,
        at: 5,
        key: true,
        track: 'screen'
      }),
    100
  )
  const [, frame] = await heard
  clearInterval(sending)
  t.is(frame.from, idA.hex)
  t.alike(frame.data, b4a.from('slides'))

  const asked = next(a, 'keyframe', (roomId) => roomId === roomA)
  t.is(b.calls.requestKeyframe(roomB, idA.hex, 'screen'), 1)
  const [, track] = await asked
  t.is(track, 'screen', "A is asked for a keyframe of the screen, and B didn't wait for it")
  t.ok(idB.hex)
})

test('should show the room who is in the call, and count who talks', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  a.talkEvery = b.talkEvery = 100

  const mine = next(a, 'call', (id) => id === roomA)
  const firstInsights = next(a, 'insights', (id) => id === roomA)
  const rung = next(
    b,
    'call',
    callWith(roomB, (people) => people.length === 1)
  )
  a.calls.joinCall(roomA)
  a.calls.joinCall(roomA)
  const [, own] = await mine
  t.alike(
    own.map(({ key, speaking, me }) => ({ key, speaking, me })),
    [{ key: idA.hex, speaking: false, me: true }],
    'you, in your own call'
  )
  t.ok(own[0].ms >= 0)
  const [, insights] = await firstInsights
  t.alike(
    insights.people.map((person) => person.key),
    [idA.hex]
  )
  const [, theirs] = await rung
  t.alike(
    theirs.map(({ key, me }) => ({ key, me })),
    [{ key: idA.hex, me: false }],
    'B sees A in the call without being in it'
  )

  const both = next(
    a,
    'call',
    callWith(roomA, (people) => people.length === 2)
  )
  await new Promise((resolve) => setTimeout(resolve, 50))
  b.calls.joinCall(roomB)
  const [, people] = await both
  t.is(people[0].key, idA.hex, 'whoever has been in longest first')
  t.ok(people[0].ms >= people[1].ms)

  const topic = a._live.get(roomA).room._topic
  const refresh = topic.refresh
  let looks = 0
  topic.refresh = function () {
    looks++
    return refresh.call(this)
  }
  const { missing } = a._live.get(roomA).call
  missing.tick(true, 0)
  missing.tick(true, MISSING[0])
  t.is(looks, 1, "someone missing: the room's topic, looked up again")
  await new Promise((resolve) => setTimeout(resolve, 1100))
  missing.tick(true, MISSING[0] + 1)
  t.is(looks, 1, 'and the steps started again')
  topic.refresh = refresh

  const heard = next(
    b,
    'call',
    callWith(roomB, (list) => findPerson(list, idA.hex).speaking)
  )
  a.calls.setSpeaking(roomA, true)
  await heard
  const counted = next(a, 'insights', (id, next) => {
    return id === roomA && findPerson(next.people, idB.hex)?.speaking
  })
  b.calls.setSpeaking(roomB, true)
  const [, live] = await counted
  t.ok(findPerson(live.people, idA.hex).speaking, 'both talking')

  const ticked = next(a, 'insights', (id, next) => {
    return id === roomA && next.ms >= 1000 && findPerson(next.people, idA.hex)?.talkMs > 0
  })
  const [, later] = await ticked
  t.ok(findPerson(later.people, idA.hex).talkMs > 0, 'insights keep coming every second')
  t.ok(findPerson(later.people, idA.hex).share > 0)

  const quiet = next(
    a,
    'call',
    callWith(roomA, (list) => !findPerson(list, idB.hex).speaking)
  )
  b.calls.setSpeaking(roomB, false)
  await quiet

  const left = next(
    a,
    'call',
    callWith(roomA, (list) => list.length === 1)
  )
  const kept = next(a, 'insights', (id, next) => {
    const b = findPerson(next.people, idB.hex)
    return id === roomA && b?.here === false && b.talkMs > 0
  })
  const leaving = b.calls.leaveCall(roomB)
  await b.calls.leaveCall(roomB)
  await leaving
  await left
  const [, after] = await kept
  t.ok(findPerson(after.people, idB.hex).talkMs > 0, 'B keeps the numbers after leaving')
  t.alike(
    a.calls.getCall(roomA).map((person) => person.key),
    [idA.hex]
  )

  b.calls.joinCall(roomB)
  await next(
    a,
    'call',
    callWith(roomA, (list) => list.length === 2)
  )
})

test('should work out the same talk for everyone, with a transcript on or off (11.4)', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  a.talkEvery = b.talkEvery = 100
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const talkMsOf = (insights, key) => insights.people.find((p) => p.key === key)?.talkMs ?? 0
  const sharesOf = (insights) =>
    insights.people.map(({ key, talkMs, share }) => [key, talkMs, share])

  a.calls.joinCall(roomA)
  a.calls.setSpeaking(roomA, true)
  await sleep(700)
  a.calls.setSpeaking(roomA, false)
  const catchUp = next(b, 'insights', (id, i) => id === roomB && talkMsOf(i, idA.hex) > 0)
  await next(
    b,
    'call',
    callWith(roomB, (people) => people.length === 1)
  )
  b.calls.joinCall(roomB)
  const [, caught] = await catchUp
  t.ok(caught.ms >= 0)
  t.ok(talkMsOf(caught, idA.hex) >= 500, 'B, who joined late, sees what A talked before')
  t.is(caught.people.length, 2, 'A, who is here, and B')

  b.calls.setSpeaking(roomB, true)
  await sleep(500)
  b.calls.setSpeaking(roomB, false)
  await sleep(300)
  const same = async () => {
    const sees = (account, id) => {
      return next(account, 'insights', (room, i) => {
        return room === id && talkMsOf(i, idA.hex) >= 500 && talkMsOf(i, idB.hex) >= 400
      })
    }
    const [[, fromA], [, fromB]] = await Promise.all([sees(a, roomA), sees(b, roomB)])
    return [fromA, fromB]
  }
  const [fromA, fromB] = await same()
  t.ok(fromA.ms >= 0 && fromB.ms >= 0)

  await b.calls.leaveCall(roomB)
  await a.calls.leaveCall(roomA)
  const [call] = await a.history.getCalls(roomA)
  const notesOf = async (account, id) => {
    return await notesWhen(account, id, call.id, (n) => {
      return (
        n.insights.people.every((person) => person.talkMs > 0) && n.insights.people.length === 2
      )
    })
  }
  const [notesA, notesB] = [await notesOf(a, roomA), await notesOf(b, roomB)]
  t.alike(sharesOf(notesA.insights), sharesOf(notesB.insights), 'the same notes on both')
  t.alike(notesA.segments, [], 'with nobody transcribing')
  t.ok(talkMsOf(notesB.insights, idB.hex) >= 400, 'B at more than 0% with the transcript off')
  t.ok(talkMsOf(notesA.insights, idA.hex) >= 500)
  const shares = notesA.insights.people.map((person) => person.share)
  t.ok(Math.abs(shares[0] + shares[1] - 1) < 1e-9)
  t.is(notesA.insights.speakingMs > 0, true)
  t.ok(notesA.insights.durationMs > 0)
  t.ok(notesA.endedAt >= notesA.startedAt)
  t.is((await a.history.getCalls(roomA))[0].people.length, 2, 'the call lists both')
})

test('should write the talking times again when the room could not take them (11.4)', async (t) => {
  const { a, roomA } = await twoPeople(t)
  a.talkEvery = 100
  const live = a._live.get(roomA)
  const addTalk = live.room.calls.addTalk
  let failed = 0
  live.room.calls.addTalk = () => {
    failed++
    return Promise.reject(new Error('the room is closing'))
  }
  const getTalks = live.room.calls.getTalks
  let refused = 0
  live.room.calls.getTalks = function (callId) {
    if (!callId) return getTalks.call(this)
    refused++
    return Promise.reject(new Error('the room is closing'))
  }
  a.calls.joinCall(roomA)
  a.calls.setSpeaking(roomA, true)
  await new Promise((resolve) => setTimeout(resolve, 1500))
  a.calls.setSpeaking(roomA, false)
  t.ok(failed > 0, 'it tried')
  t.ok(refused > 0, 'and tried to read them back')
  live.room.calls.addTalk = addTalk
  live.room.calls.getTalks = getTalks
  await a.calls.leaveCall(roomA)
  const talks = await live.room.calls.getTalks()
  const heard = talks
    .flatMap((talk) => talk.intervals)
    .reduce((sum, [from, to]) => sum + to - from, 0)
  t.ok(heard >= 1000, 'what was heard before is written with the rest')
})

test('should write many talking times in batches, and drop what is not in the call (11.4)', async (t) => {
  const { a, idA, roomA } = await twoPeople(t)
  a.talkEvery = 100
  a.calls.joinCall(roomA)
  const live = a._live.get(roomA)
  const { tally, start } = live.call
  tally.speaking(idA.hex, true, start - 100)
  tally.speaking(idA.hex, false, start - 50)
  for (let i = 0; i < 150; i++) {
    tally.speaking(idA.hex, true, start + 1000 + i * 20)
    tally.speaking(idA.hex, false, start + 1000 + i * 20 + 10)
  }
  await a.calls.leaveCall(roomA)
  const talks = await live.room.calls.getTalks()
  t.alike(
    talks.map((talk) => talk.intervals.length).sort((x, y) => x - y),
    [23, 63, 64],
    'in batches of 64 at most, 150 times in all and none from before the call'
  )
  t.ok(talks.every((talk) => talk.intervals.every(([from, to]) => from >= 0 && to > from)))
})

test('should take your other device in the call for you, never for someone else (15.16)', async (t) => {
  const { b, roomB } = await twoPeople(t)
  const live = b._live.get(roomB)
  const callId = '000001700000000-0a0b0c0d'
  const start = Date.now() - 60000
  const yours = {
    since: Date.now() - 30000,
    speaking: true,
    video: true,
    screen: false,
    callId,
    start
  }
  Object.defineProperty(live.presence, 'mine', { value: [yours], configurable: true })
  const said = next(b, 'call', (id) => id === roomB)
  b.callState._emitCall(roomB, live)
  const [, people, id, callMs, , mine] = await said
  t.alike(people, [], 'nobody else is in the call: nothing rings')
  t.is(id, callId, 'the call your other device is in')
  t.ok(callMs >= 60000, 'begun when it says')
  t.is(mine.length, 1)
  t.ok(mine[0].ms >= 30000, 'how long it has been in')
  t.alike(
    { ...mine[0], ms: 0 },
    {
      ms: 0,
      speaking: true,
      video: true,
      screen: false,
      recording: false,
      huddle: false
    }
  )

  b.calls.joinCall(roomB)
  t.is(live.call.id, callId, 'joining from here is the same call, not a new one')
  t.is(live.call.start, start)
  t.alike(
    b.calls.getCall(roomB).map((person) => person.me),
    [true],
    'you are in it once, from here; your other device is not a second person'
  )
  delete live.presence.mine
  await b.calls.leaveCall(roomB)
})

test('should not take a secure call your other device is still in for an empty one (15.16)', async (t) => {
  let erased = 0
  const account = { roomSettings: { _erase: () => Promise.resolve(erased++) } }
  const live = (mine) => ({ call: null, left: true, presence: { call: new Map(), mine } })
  await AccountCallState.prototype._endIfEmpty.call(
    { account: account },
    'room',
    live([{ callId: null }])
  )
  t.is(erased, 0, 'your other device is still in it: the room stays')
  await AccountCallState.prototype._endIfEmpty.call({ account: account }, 'room', live([]))
  t.is(erased, 1, 'empty: the last one out erases it')
})

test('should report the call connections as numbers, and never those of a secure room', (t) => {
  const reading = {
    level: 'fair',
    rtt: 200,
    lost: 3,
    jitter: 10,
    relayed: true,
    video: { camera: { lost: 1, late: 0, jitter: 4, packets: 900, frames: 150, dropped: 2 } },
    reasons: ['rtt']
  }
  const lives = new Map([
    ['open', { room: { secure: false }, presence: { quality: new Map([['key', reading]]) } }],
    ['secure', { room: { secure: true }, presence: { quality: new Map([['key', reading]]) } }],
    ['idle', { room: { secure: false }, presence: null }]
  ])
  t.alike(
    AccountCallState.prototype.qualitySummary.call({ account: { _live: lives } }),
    [{ level: 'fair', rtt: 200, lost: 3, jitter: 10, relayed: true, video: reading.video }],
    'the numbers of an open room only, no key and no name'
  )
})

test('should run the lobby’s test with the room’s presence (12.9, 16v)', async (t) => {
  const { a, roomA } = await twoPeople(t)
  t.is(a.callState.probeRoom('nope'), null, 'a room that is not open')
  const live = a._live.get(roomA)
  const presence = live.presence
  const asked = []
  presence.prober.probe = (opts) => {
    asked.push(opts)
    return 'running'
  }
  t.is(a.callState.probeRoom(roomA, { video: 1 }), 'running')
  t.is(a.callState.probeRoom(roomA), 'running')
  t.alike(asked, [{ shape: { video: 1 } }, { shape: null }], 'the window’s rates, or none')
  live.presence = null
  t.is(a.callState.probeRoom(roomA), null, 'no presence yet')
  live.presence = presence
  delete presence.prober.probe
})

test('should hold a call to its limit, and leave one that filled up just before you (1.0.10)', async (t) => {
  const seats = require('../workers/lib/seats')
  t.teardown(() => seats.setCallLimit(seats.CALL_LIMIT))
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  const said = next(
    a,
    'call',
    (id, people, callId, callMs, limit) => id === roomA && limit === seats.CALL_LIMIT
  )
  a.calls.joinCall(roomA)
  await said
  while (!b.calls.getCall(roomB).some((p) => p.key === idA.hex)) await once(b, 'call')
  seats.setCallLimit(2)
  const liveB = b._live.get(roomB)
  Object.defineProperty(liveB.presence, 'call', {
    value: new Map([
      ['x', {}],
      ['y', {}]
    ]),
    configurable: true
  })
  t.exception(() => b.calls.joinCall(roomB), /This call is full/, 'no seat for a third')
  seats.setCallLimit(2, { force: true })
  b.calls.joinCall(roomB)
  t.ok(liveB.call)
  liveB.presence.emit('full')
  await Promise.resolve()
  t.ok(liveB.call, '…and stays')
  delete liveB.presence.call
  seats.setCallLimit(2)
  const full = next(b, 'call-full', (id) => id === roomB)
  liveB.presence.emit('full')
  await full
  t.is(liveB.call, null, 'the call filled up just before: you leave it')
  liveB.presence.emit('full')
  await Promise.resolve()
  t.is(liveB.call, null, 'once')
})

test('should take only the video the window shows, and say who takes yours (1.0.15)', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  t.exception(() => a.calls.takeVideo(roomA, { camera: [] }), /Join the call first/)
  a.calls.joinCall(roomA)
  while (!b.calls.getCall(roomB).some((p) => p.key === idA.hex)) await once(b, 'call')
  b.calls.joinCall(roomB)
  const mine = (people) => people.find((person) => person.me)
  const [, people] = await next(a, 'call', (id, list) => id === roomA && list.length === 2)
  t.alike(mine(people).audience, { camera: 1, screen: 1 }, 'Victor takes Lia’s video')
  t.is(people.find((person) => !person.me).unheard, false, 'and hears her')
  t.exception(() => b.calls.takeVideo(roomB, { camera: ['nope'] }), /camera must be identity keys/)
  t.exception(() => b.calls.takeVideo(roomB, { screen: 'all' }), /screen must be identity keys/)
  b.calls.takeVideo(roomB, { camera: [], screen: [idA.hex] })
  b.calls.takeVideo(roomB)
  b.calls.takeVideo(roomB, { camera: [] })
  const presence = a._live.get(roomA).presence
  while (presence.audience.camera !== 0) await once(a, 'call')
  t.alike(presence.audience, { camera: 0, screen: 1 }, 'once he says, her camera goes to nobody')
  t.is(a.calls.getCall(roomA).find((person) => person.me).audience.camera, 0)
})
