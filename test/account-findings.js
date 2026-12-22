const test = require('brittle')
const { localDateOf } = require('../workers/lib/schedule')
const { createSwarms, next, newIdentity } = require('./helpers')
const {
  openAccount,
  once,
  twoPeople,
  DAY,
  onNow,
  until,
  signedInto,
  soon
} = require('./helpers/account')

test('should add what the AI found in a call, once, as the person’s own act (11.13, 11.22)', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const meetingId = await a.meetings.scheduleMeeting(roomA, onNow({ minutes: 15 }))
  await until(async () => (await b.meetings.getMeetings(roomB)).length === 1)
  const [item] = await soon(a)
  const ref = { meetingId, occurrence: item.occurrence }
  a.calls.joinCall(roomA, ref)
  await a._live.get(roomA).call.linking
  const callId = a._live.get(roomA).call.id
  await pause(300)
  await a.calls.leaveCall(roomA)

  const added = await a.tasks.addFoundDecision(roomA, {
    callId,
    text: ' Ship the beta\non Friday ',
    momentMs: 12000
  })
  t.ok(/^\d{15}-[0-9a-f]{8}$/.test(added.id))
  t.is(added.momentMs, 12000)
  const again = await a.tasks.addFoundDecision(roomA, {
    callId,
    text: 'ship the beta on friday',
    momentMs: 12000
  })
  t.is(again.id, added.id, 'the same finding is the same decision')
  t.alike([added.existed, again.existed], [false, true], 'the second one says it was there')
  await until(async () => (await b.tasks.getDecisions(roomB)).groups[0]?.decisions.length === 1)
  const same = await b.tasks.addFoundDecision(roomB, {
    callId,
    text: 'Ship the beta on Friday',
    momentMs: 12000
  })
  t.is(same.id, added.id)
  const [group] = (await b.tasks.getDecisions(roomB)).groups
  t.alike(
    group.decisions.map((decision) => [decision.text, decision.momentMs, decision.by]),
    [['Ship the beta on Friday', 12000, idA.hex]],
    'it is the first person’s, in the meeting it was found in'
  )
  t.is(group.meetingId, meetingId)
  const late = await a.tasks.addFoundDecision(roomA, {
    callId,
    text: 'Way too late',
    momentMs: 9e9
  })
  t.ok(late.momentMs <= 6 * 3600000, 'never past the longest call')
  const nothing = await a.tasks.addFoundDecision(roomA, {
    callId,
    text: 'No moment',
    momentMs: Number.NaN
  })
  t.is(nothing.momentMs, 0)
  await t.exception(a.tasks.addFoundDecision(roomA, { callId, text: '  ' }), /needs words/)
  await t.exception(a.tasks.addFoundDecision(roomA, { callId, text: 5 }), /needs words/)
  await t.exception(a.tasks.addFoundDecision(roomA, { callId, text: 'x'.repeat(301) }), /up to 300/)
  await t.exception(a.tasks.addFoundDecision(roomA, { callId: 'nope', text: 'x' }), /call id/)
  await t.exception(
    a.tasks.addFoundDecision(roomA, { callId: '001700000000000-00000000', text: 'x' }),
    /Not a call of this room/
  )
  await t.exception(a.tasks.addFoundDecision(roomA, null), /must be an object/)

  const began = new Date(Number(callId.slice(0, 15)))
  const dayOf = (offset) =>
    new Date(began.getFullYear(), began.getMonth(), began.getDate() + offset)
  const ahead = (5 - began.getDay() + 7) % 7 || 7
  const friday = dayOf(ahead)
  const thursday = dayOf(ahead - 1)
  const iso = (date) =>
    date.getFullYear() +
    '-' +
    String(date.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(date.getDate()).padStart(2, '0')
  const first = await a.tasks.addFoundTask(roomA, {
    callId,
    title: 'Write the installer',
    owner: 'victor',
    due: 'Friday',
    day: iso(friday),
    momentMs: 20000
  })
  const task = first.id
  t.is(first.existed, false)
  t.is(task, callId + '.' + task.split('.')[1])
  await until(async () => (await b.tasks.getTasks(roomB)).some((one) => one.id === task))
  const made = (await b.tasks.getTasks(roomB)).find((one) => one.id === task)
  t.alike(
    {
      title: made.title,
      owner: made.owner,
      due: made.due,
      callId: made.callId,
      meetingId: made.meetingId,
      momentMs: made.momentMs,
      by: made.by
    },
    {
      title: 'Write the installer',
      owner: idB.hex,
      due: 'Friday',
      callId,
      meetingId: meetingId + '@' + item.occurrence,
      momentMs: 20000,
      by: idA.hex
    }
  )
  friday.setHours(23, 59, 59, 999)
  t.is(made.dueAt, friday.getTime(), 'the Friday it read')
  const { id: wrong } = await a.tasks.addFoundTask(roomA, {
    callId,
    title: 'Send the invoice',
    due: 'sexta',
    day: iso(thursday)
  })
  const undated = (await a.tasks.getTasks(roomA)).find((one) => one.id === wrong)
  t.alike([undated.due, undated.dueAt], ['sexta', 0], 'a Thursday is not "sexta"')
  t.alike(
    await b.tasks.addFoundTask(roomB, { callId, title: 'write the installer!' }),
    { id: task, existed: true },
    'once: already a task'
  )
  await a.tasks.setTask(roomA, { id: task, done: true })
  await a.tasks.addFoundTask(roomA, { callId, title: 'Write the installer' })
  await until(async () => (await b.tasks.getTasks(roomB)).find((one) => one.id === task)?.done)
  t.is(
    (await b.tasks.getTasks(roomB)).filter((one) => one.id === task).length,
    1,
    'adding again changes nothing'
  )
  const { id: bare } = await a.tasks.addFoundTask(roomA, {
    callId,
    title: 'Call the vendor',
    owner: 'nobody',
    momentMs: Number.NaN
  })
  const bareTask = (await a.tasks.getTasks(roomA)).find((one) => one.id === bare)
  t.alike(
    [bareTask.owner, bareTask.due, bareTask.dueAt, bareTask.momentMs],
    ['nobody', '', 0, null]
  )
  await a.tasks.setTask(roomA, { id: bare, deleted: true })
  t.absent((await a.tasks.getTasks(roomA)).some((one) => one.id === bare))
  await a.tasks.addFoundTask(roomA, { callId, title: 'Call the vendor' })
  t.ok((await a.tasks.getTasks(roomA)).some((one) => one.id === bare))
  await t.exception(a.tasks.addFoundTask(roomA, { callId, title: '' }), /title must be/)
  const typed = await a.tasks.setTask(roomA, { title: 'Order the badges', callId })
  t.alike(await a.tasks.addFoundTask(roomA, { callId, title: 'order the badges.' }), {
    id: typed,
    existed: true
  })
  t.is((await a.tasks.getTasks(roomA)).filter((one) => one.title === 'Order the badges').length, 1)

  const kept = await a.tasks.keepQuestion(roomA, { callId, text: 'Who owns the migration budget?' })
  const keptTask = (await a.tasks.getTasks(roomA)).find((one) => one.id === kept)
  t.alike(
    [keptTask.title, keptTask.owner, keptTask.callId, keptTask.done],
    ['Who owns the migration budget?', '', '', false]
  )
  t.ok(keptTask.meetingId.startsWith(meetingId + '@'))
  t.ok(keptTask.meetingId.split('@')[1] > item.occurrence, 'a later occurrence')
  t.is(
    await a.tasks.keepQuestion(roomA, { callId, text: 'Who owns the migration budget?' }),
    kept,
    'once'
  )
  await a.tasks.setTask(roomA, { id: kept, deleted: true })
  t.is(
    await a.tasks.keepQuestion(roomA, { callId, text: 'Who owns the migration budget?' }),
    kept,
    'again after removing it'
  )
  t.ok((await a.tasks.getTasks(roomA)).some((one) => one.id === kept))

  const once = await a.meetings.scheduleMeeting(
    roomA,
    onNow({ repeat: { freq: 'none' }, minutes: 15 }, -120000)
  )
  await until(async () => (await soon(a)).some((entry) => entry.meetingId === once))
  const oneRef = {
    meetingId: once,
    occurrence: (await soon(a)).find((entry) => entry.meetingId === once).occurrence
  }
  a.calls.joinCall(roomA, oneRef)
  await a._live.get(roomA).call.linking
  const onceCall = a._live.get(roomA).call.id
  await pause(300)
  await a.calls.leaveCall(roomA)
  await t.exception(
    a.tasks.keepQuestion(roomA, { callId: onceCall, text: 'Anything left?' }),
    /no next meeting/
  )
  const alone = await a.roomList.addRoom('Alone', { at: 2 })
  a.calls.joinCall(alone)
  await pause(300)
  const adhoc = a._live.get(alone).call.id
  await a.calls.leaveCall(alone)
  await t.exception(
    a.tasks.keepQuestion(alone, { callId: adhoc, text: 'Anything left?' }),
    /scheduled meeting/
  )
  const { id: plain } = await a.tasks.addFoundTask(alone, {
    callId: adhoc,
    title: 'Check the invoice'
  })
  const plainTask = (await a.tasks.getTasks(alone)).find((one) => one.id === plain)
  t.alike([plainTask.callId, plainTask.meetingId], [adhoc, ''], 'an ad-hoc call has no meeting')

  const meetingOf = a.meetings._meeting
  a.meetings._meeting = () => Promise.resolve({ tz: 'Mars/Base', changes: {} })
  await t.exception(a.tasks.keepQuestion(roomA, { callId, text: 5 }), /no next meeting/)
  await t.exception(a.tasks.addFoundTask(roomA, { callId, title: 5 }), /title must be/)
  a.meetings._meeting = meetingOf
  await a.tasks.addFoundTask(roomA, { callId, title: 'Plan the trip', due: 5 })

  const [anonymousSwarm] = await createSwarms(t, 1)
  const { account: anonymous } = await openAccount(t, anonymousSwarm)
  const room = await anonymous.roomList.addRoom('Design', { at: 1 })
  await t.exception(
    anonymous.tasks.addFoundDecision(room, { callId, text: 'x' }),
    /needs an identity/
  )
})

test('should count a vote to move on with the call’s people, and take it back (11.15)', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  t.exception(() => a.calls.moveOn(roomA, { item: 'a', since: 1 }), /Join the call first/)
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  const seen = (account, id, test) =>
    next(account, 'call', (roomId, people) => roomId === id && test(people))
  const sees = (people) => people.find((person) => person.key === idA.hex)?.moveOn
  await until(async () => (await b.callState._callOf(b._live.get(roomB))).length === 2)
  const voted = seen(b, roomB, (people) => sees(people)?.item === 'a')
  a.calls.moveOn(roomA, { item: 'a', since: 5 })
  const [, people] = await voted
  t.alike(sees(people), { item: 'a', since: 5 }, 'the other person sees whose vote it is')
  t.alike(
    a.callState._callOf(a._live.get(roomA)).find((person) => person.me).moveOn,
    { item: 'a', since: 5 },
    'and yours is on your own entry'
  )
  t.exception(() => a.calls.moveOn(roomA, { item: 'a b', since: 1 }), /Not a vote/)
  const back = seen(b, roomB, (list) => sees(list) === null)
  a.calls.moveOn(roomA, null)
  await back
  await a.calls.leaveCall(roomA)
  await b.calls.leaveCall(roomB)
})

test(
  'should leave one recap when a call ends, and open the next one with last time (11.15, 11.19, 11.20)',
  { timeout: 120000 },
  async (t) => {
    const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
    for (const account of [a, b]) {
      // the two minutes production waits for presence to show the call ended, looked at faster
      account.recapWatch = { every: 40, tries: 3000, settle: 40, jitter: 40 }
    }
    const yesterday = localDateOf(Date.now() - DAY, 'UTC')
    const today = localDateOf(Date.now(), 'UTC')
    const earlier = -3 * 3600000
    const meetingId = await a.meetings.scheduleMeeting(
      roomA,
      onNow({ date: yesterday, minutes: 15 }, earlier)
    )
    await until(async () => (await b.meetings.getMeetings(roomB)).length === 1)
    const first = { meetingId, occurrence: yesterday }

    t.alike(await a.history.getLastTime(roomA, first), { ...first, last: null })
    const once = await a.meetings.scheduleMeeting(
      roomA,
      onNow({ repeat: { freq: 'none' } }, earlier)
    )
    t.alike(await a.history.getLastTime(roomA, { meetingId: once, occurrence: today }), {
      meetingId: once,
      occurrence: today,
      last: null
    })
    await t.exception(
      a.history.getLastTime(roomA, { meetingId: 'x', occurrence: today }),
      /meetingId/
    )

    a.calls.joinCall(roomA, first)
    await a._live.get(roomA).call.linking
    const callId = a._live.get(roomA).call.id
    await until(() => b.callState._callIdOf(b._live.get(roomB)) === callId)
    b.calls.joinCall(roomB, first)
    await b._live.get(roomB).call.linking
    await until(() => b.callState._callOf(b._live.get(roomB)).length === 2)
    t.is((await a.history.getLastTime(roomA, { meetingId, occurrence: today })).last, null)
    const decided = await a.tasks.markDecision(roomA, { text: 'Ship the invite QR' })
    const taskId = await b.tasks.markTask(roomB, { title: 'Write the release notes' })
    await a.boards.saveNote(roomA, {
      callId,
      ops: [
        { id: 'c1', kind: 'check', text: 'Book the QA day', done: false, pos: 'i' },
        { id: 'c2', kind: 'check', text: 'Send the deck', done: true, pos: 'r' },
        { id: 't1', kind: 'text', text: 'Hiring waits for Q4', pos: 'z' }
      ]
    })
    await until(async () => (await b.tasks.getTasks(roomB)).some((task) => task.id === taskId))
    const { agenda } = await a.meetings.getAgenda(roomA, callId)
    const items = agenda.items.map((item, i) =>
      i === 0 ? { ...item, done: true, spent: 3000 } : item
    )
    await a.meetings.setAgenda(roomA, { callId, agenda: { items, current: -1, since: 0 } })
    await a.tasks.setMinutes(roomA, {
      callId,
      minutes: { title: 'Standup', summary: 'We shipped.' },
      model: 'x'
    })
    b.calls.setSpeaking(roomB, true)
    await new Promise((resolve) => setTimeout(resolve, 300))
    b.calls.setSpeaking(roomB, false)
    await a.tasks.addSegment(roomA, {
      callId,
      startMs: 100,
      endMs: 900,
      text: 'Shipping Friday',
      lang: 'en'
    })

    await a.calls.leaveCall(roomA)
    await new Promise((resolve) => setTimeout(resolve, 400))
    t.is((await a.history.getCalls(roomA))[0].recap, null, 'the call goes on')
    a.calls.joinCall(roomA, first)
    await new Promise((resolve) => setTimeout(resolve, 150))
    await a.calls.leaveCall(roomA)
    t.is(await a.calls._writeRecap('nope', callId), false, 'a room that is gone')
    await b.calls.leaveCall(roomB)
    let cardA = null
    let cardB = null
    await until(async () => {
      ;[cardA] = await a.history.getCalls(roomA)
      ;[cardB] = await b.history.getCalls(roomB)
      const [ra, rb] = [cardA?.recap, cardB?.recap]
      return !!ra && !!rb && ra.by === rb.by && ra.at === rb.at
    }, 'one recap on both devices')
    t.alike(cardA.recap, cardB.recap, 'the same card on both devices')
    const recap = cardA.recap
    t.is(recap.callId, callId)
    t.is(recap.title, 'Standup')
    t.is(recap.meetingId, meetingId)
    t.is(recap.occurrence, yesterday)
    t.is(recap.plannedMin, 15, 'the meeting’s length')
    t.is(recap.host, idA.hex, 'who organized it, and came')
    t.alike([...recap.people].sort(), [idA.hex, idB.hex].sort(), 'who came')
    t.ok(recap.lengthMs > 0)
    t.alike(
      recap.decisions.map((item) => item.text),
      ['Ship the invite QR']
    )
    t.alike(
      recap.tasks.map((item) => item.title),
      ['Write the release notes']
    )
    t.alike(
      recap.checks.map((item) => [item.text, item.done]),
      [
        ['Book the QA day', false],
        ['Send the deck', true]
      ]
    )
    t.alike(
      recap.undiscussed.map((item) => item.title),
      ['Today', 'Blockers'],
      'what the agenda never got to'
    )
    t.is(recap.agenda.length, 3)
    t.ok(decided.id)

    t.is(await a.calls._writeRecap(roomA, callId), false)
    t.is(await b.calls._writeRecap(roomB, callId), false)
    await signedInto(a.rooms.get(roomA), '@capy/set-recap', 'recap', idB, {
      callId,
      at: Date.now(),
      data: { lengthMs: 1, plannedMin: 0, people: [] }
    })
    t.is((await a.rooms.get(roomA).meetings.getRecap(callId)).data.lengthMs, recap.lengthMs)

    const second = { meetingId, occurrence: today }
    const { last } = await b.history.getLastTime(roomB, second)
    t.is(last.callId, callId)
    t.is(last.occurrence, yesterday)
    t.alike(
      last.decisions.map((item) => item.text),
      ['Ship the invite QR']
    )
    t.alike(
      last.tasks.map((task) => [task.title, task.previous]),
      [['Write the release notes', true]]
    )
    t.is(last.notes.summary, 'We shipped.')
    t.alike(
      last.notes.lines.map((line) => line.text),
      ['Book the QA day', 'Send the deck', 'Hiring waits for Q4']
    )
    t.is(last.notes.open, 1)
    t.alike(
      last.undiscussed.map((item) => item.title),
      ['Today', 'Blockers']
    )
    await b.tasks.setTask(roomB, { id: taskId, done: true })
    await until(async () => (await a.history.getLastTime(roomA, second)).last.tasks.length === 0)

    a.calls.joinCall(roomA)
    const alone = a._live.get(roomA).call.id
    await a.calls.leaveCall(roomA)
    await new Promise((resolve) => setTimeout(resolve, 400))
    t.is(await a.calls._writeRecap(roomA, alone), false, 'too short and too empty for a recap')
    t.is((await a.history.getCalls(roomA)).find((call) => call.id === alone).recap, null)

    a.calls.joinCall(roomA, second)
    await a._live.get(roomA).call.linking
    const together = a._live.get(roomA).call.id
    await until(() => b.callState._callIdOf(b._live.get(roomB)) === together)
    b.calls.joinCall(roomB, second)
    await b._live.get(roomB).call.linking
    await until(() => b.callState._callOf(b._live.get(roomB)).length === 2)
    await new Promise((resolve) => setTimeout(resolve, 300))
    await Promise.all([a.calls.leaveCall(roomA), b.calls.leaveCall(roomB)])
    await until(async () => (await a.history.getCalls(roomA)).find((c) => c.id === together)?.recap)
    await until(async () => (await b.history.getCalls(roomB)).find((c) => c.id === together)?.recap)
    const authorOf = async (account, id) =>
      (await account.history.getCalls(id)).find((c) => c.id === together).recap?.by
    await until(async () => (await authorOf(a, roomA)) === (await authorOf(b, roomB)))
    t.ok([idA.hex, idB.hex].includes(await authorOf(a, roomA)), 'one author, the same on both')
    t.is(
      (await a.rooms.get(roomA).meetings.getRecaps()).length,
      2,
      'one recap for each of the two calls'
    )

    const tomorrow = localDateOf(Date.now() + DAY, 'UTC')
    const later = (await b.history.getLastTime(roomB, { meetingId, occurrence: tomorrow })).last
    t.is(later.callId, together)
    t.is(later.notes.summary, '')
    t.alike(later.undiscussed, [], 'an agenda nobody touched left nothing out')
    t.is(
      (await a.history.getLastTime(roomA, second)).last.callId,
      callId,
      'and today’s own is yesterday’s'
    )

    a.calls.joinCall(roomA)
    const adHoc = a._live.get(roomA).call.id
    await until(() => b.callState._callIdOf(b._live.get(roomB)) === adHoc)
    b.calls.joinCall(roomB)
    await until(() => b.callState._callOf(b._live.get(roomB)).length === 2)
    await a.tasks.markDecision(roomA, { text: 'Lunch at one' })
    await Promise.all([a.calls.leaveCall(roomA), b.calls.leaveCall(roomB)])
    await until(async () => (await a.history.getCalls(roomA)).find((c) => c.id === adHoc)?.recap)
    const open = (await a.history.getCalls(roomA)).find((c) => c.id === adHoc).recap
    t.alike(
      [open.title, open.meetingId, open.plannedMin, open.agenda, open.undiscussed],
      ['', null, 0, [], []]
    )
    t.alike(
      open.decisions.map((item) => item.text),
      ['Lunch at one']
    )

    const plain = await a.meetings.scheduleMeeting(
      roomA,
      onNow({ date: yesterday, agenda: [] }, earlier)
    )
    a.calls.joinCall(roomA, { meetingId: plain, occurrence: yesterday })
    await a._live.get(roomA).call.linking
    await a.calls.leaveCall(roomA)
    const bare = await a.history.getLastTime(roomA, { meetingId: plain, occurrence: today })
    t.alike(bare.last.undiscussed, [])
  }
)

test(
  'should write the recap of a call whose end this device never saw, once',
  { timeout: 120000 },
  async (t) => {
    const { a, b, roomA, roomB } = await twoPeople(t)
    // its watch runs out at once, as it does after two minutes
    a.recapWatch = { every: 20, tries: 2, settle: 20, jitter: 20 }
    a.calls.joinCall(roomA)
    await a._live.get(roomA).call.linking
    const callId = a._live.get(roomA).call.id
    await until(() => b.callState._callIdOf(b._live.get(roomB)) === callId)
    b.calls.joinCall(roomB)
    await b._live.get(roomB).call.linking
    await until(() => a.callState._callOf(a._live.get(roomA)).length === 2)
    await a.tasks.markDecision(roomA, { text: 'Ship it' })
    await a.calls.leaveCall(roomA)
    await until(() => a._live.get(roomA).recapsDue.has(callId))
    const room = a.rooms.get(roomA)
    t.is(await room.meetings.getRecap(callId), null, 'none while the call still shows')
    await a.calls._writeDue(roomA, a._live.get(roomA))
    t.ok(a._live.get(roomA).recapsDue.has(callId), 'and still due')

    await b.close()
    await until(async () => (await room.meetings.getRecap(callId)) !== null)
    const recaps = (await room.meetings.getRecaps()).filter((one) => one.callId === callId)
    t.is(recaps.length, 1, 'once its end shows, though its other device left no trace')
  }
)

test('should write at the next start the recap of a call whose end it never saw', async (t) => {
  t.timeout(120000)
  const [swarmA, swarmB, swarmA2] = await createSwarms(t, 3)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const dir = await t.tmp()
  const first = await openAccount(t, swarmA, { dir, identity: idA })
  const a = first.account
  const b = (await openAccount(t, swarmB, { identity: idB })).account
  await a.roomList.setProfile({ name: 'lia', look: 2, status: '' })
  await b.roomList.setProfile({ name: 'victor', look: 1, status: '' })
  const roomA = await a.roomList.addRoom('Design', { at: 1 })
  const roomB = await b.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  a.recapWatch = { every: 20, tries: 2, settle: 20, jitter: 20 }
  a.calls.joinCall(roomA)
  await a._live.get(roomA).call.linking
  const callId = a._live.get(roomA).call.id
  await until(() => b.callState._callIdOf(b._live.get(roomB)) === callId)
  b.calls.joinCall(roomB)
  await b._live.get(roomB).call.linking
  await until(() => a.callState._callOf(a._live.get(roomA)).length === 2)
  await a.tasks.markDecision(roomA, { text: 'Ship it' })
  await a.calls.leaveCall(roomA)
  await until(() => a._live.get(roomA).recapsDue.has(callId))
  await a.close()
  await first.store.close()
  await b.close()

  const again = (await openAccount(t, swarmA2, { dir, identity: idA })).account
  const recapOf = async () => {
    const room = again.rooms.get(roomA)
    return room?.opened ? await room.meetings.getRecap(callId) : null
  }
  await until(async () => (await recapOf()) !== null)
  const recaps = await again.rooms.get(roomA).meetings.getRecaps()
  t.is(recaps.filter((one) => one.callId === callId).length, 1, 'once, from what the view kept')
})
