const test = require('brittle')
const b4a = require('b4a')
const { Tally } = require('../workers/lib/talk')
const { createSwarms, newIdentity, next } = require('./helpers')
const { openAccount, twoPeople, onNow, until, soon } = require('./helpers/account')

// Resolves with the room's tasks once `check` passes on them, as the account pushes them
async function tasksWhen(account, roomId, check) {
  const now = await account.tasks.getTasks(roomId)
  if (check(now)) return now
  const [, tasks] = await next(account, 'tasks', (id, list) => id === roomId && check(list))
  return tasks
}

test("should keep a call's minutes as the AI's words and make no task of them (D41)", async (t) => {
  const { a, b, roomA, roomB } = await twoPeople(t)
  await tasksWhen(b, roomB, () => true)
  const callId = '001760850000000-0a1b2c3d'
  const items = (...titles) => ({
    title: 'Beta',
    actionItems: titles.map((task) => ({ task, owner: 'Victor', due: 'Friday' }))
  })
  // Two devices write the call's minutes at the same moment; the room keeps one of the two
  await Promise.all([
    a.tasks.setMinutes(roomA, { callId, minutes: items('Ship the beta', 'Write the notes') }),
    b.tasks.setMinutes(roomB, { callId, minutes: items('Release the beta', 'Book a room') })
  ])
  let settled = null
  for (let i = 0; i < 200 && !settled; i++) {
    const [minutesA, minutesB] = [
      await a.roomOpen._room(roomA).calls.getMinutes(callId),
      await b.roomOpen._room(roomB).calls.getMinutes(callId)
    ]
    if (minutesA && minutesA.at === minutesB?.at) settled = minutesA
    else await new Promise((resolve) => setTimeout(resolve, 50))
  }
  t.ok(settled, 'both have the same minutes')
  t.is(settled.minutes.actionItems.length, 2, 'with their action items, as the AI wrote them')
  t.alike(await a.tasks.getTasks(roomA), [], 'none of them is a task by itself')
  t.alike(await b.tasks.getTasks(roomB), [])
  // Written again, reworded: still nothing
  await a.tasks.setMinutes(roomA, { callId, minutes: items('Ship the beta build', 'Notes') })
  t.alike(await a.tasks.getTasks(roomA), [])
})

test("should share every change to a room's tasks", async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  await tasksWhen(a, roomA, () => true)
  const callId = '001760850000000-0a1b2c3d' // a Sunday, 19 October 2025
  const occurrence = '001760000000000-0a1b2c3d@2025-10-19'
  // Three of the call's tasks, as someone added them
  for (const [title, owner, due] of [
    ['Prepare the Linux AppImage', idB.hex, '2025-10-24'],
    ['Write the release notes', idA.hex, 'Friday'],
    ['Book the demo room', 'Carla', '']
  ]) {
    await a.tasks.setTask(roomA, { title, owner, due, callId, meetingId: occurrence })
  }

  const tasks = await tasksWhen(b, roomB, (list) => list.length === 3)
  const byTitle = (list, title) => list.find((task) => task.title === title)
  const linux = byTitle(tasks, 'Prepare the Linux AppImage')
  t.is(linux.owner, idB.hex)
  t.is(linux.due, '2025-10-24')
  t.is(linux.dueAt, new Date(2025, 9, 24, 23, 59, 59, 999).getTime(), 'a day is a day')
  const notes = byTitle(tasks, 'Write the release notes')
  t.alike([notes.due, notes.dueAt], ['Friday', 0], 'words are never read for a day here')
  t.alike(
    { callId: linux.callId, meetingId: linux.meetingId, done: linux.done, by: linux.by },
    { callId, meetingId: occurrence, done: false, by: idA.hex }
  )
  t.is(byTitle(tasks, 'Book the demo room').owner, 'Carla', 'someone else: the name as said')
  t.is(tasks[0].title, 'Prepare the Linux AppImage', 'the one with a date first')

  // B checks one off; A sees it done, and who did it
  t.is(await b.tasks.setTask(roomB, { id: linux.id, done: true }), linux.id)
  const checked = await tasksWhen(a, roomA, (list) => byTitle(list, linux.title)?.done)
  const done = byTitle(checked, linux.title)
  t.is(done.by, idB.hex)
  t.is(done.title, linux.title, 'the rest of it as it was')
  t.is(checked[checked.length - 1].id, linux.id, 'done ones last')
  t.absent((await a.tasks.getTasks(roomA, { open: true })).some((task) => task.id === linux.id))

  // A adds one for B, due tomorrow: in words, with no day, until someone picks it
  const id = await a.tasks.setTask(roomA, {
    title: 'Review the PR',
    owner: idB.hex,
    due: 'tomorrow'
  })
  t.ok(/^\d{15}-[0-9a-f]{8}$/.test(id), 'a new one gets an id')
  const added = byTitle(
    await tasksWhen(b, roomB, (list) => byTitle(list, 'Review the PR')),
    'Review the PR'
  )
  t.alike(
    { id: added.id, owner: added.owner, callId: added.callId },
    { id, owner: idB.hex, callId: '' }
  )
  t.is(added.dueAt, 0, 'no day nobody picked')

  // Edited, given a date by hand, then removed
  await b.tasks.setTask(roomB, { id, title: 'Review the PR today', dueAt: 5 })
  const edited = byTitle(
    await tasksWhen(a, roomA, (list) => byTitle(list, 'Review the PR today')),
    'Review the PR today'
  )
  t.is(edited.dueAt, 5)
  t.is(edited.due, 'tomorrow')
  await a.tasks.setTask(roomA, { id, deleted: true })
  await tasksWhen(b, roomB, (list) => !list.some((task) => task.id === id))
  t.pass('a removed task is gone for everyone')

  // Renamed: the same task, the new words
  await a.tasks.setTask(roomA, { id: linux.id, title: 'Linux build' })
  const after = await a.tasks.getTasks(roomA)
  t.is(after.length, 3)
  t.ok(byTitle(after, 'Linux build'))
  t.absent(byTitle(after, 'Prepare the Linux AppImage'))

  await t.exception(a.tasks.setTask(roomA, null), /must be an object/)
  await t.exception(a.tasks.setTask(roomA, { title: '' }), /title must be/)
  await t.exception(
    a.tasks.setTask(roomA, { id: linux.id, owner: 'x'.repeat(65) }),
    /owner must be/
  )
  await t.exception(a.tasks.setTask('nope', { title: 'x' }), /Room not found/)
  const [other] = await createSwarms(t, 1)
  const { account: anonymous } = await openAccount(t, other)
  const room = await anonymous.roomList.addRoom('Design', { at: 1 })
  await t.exception(anonymous.tasks.setTask(room, { title: 'x' }), /Tasks need an identity/)
})

test("should change a task after a peer's clock ran far ahead, and keep the view's list short", async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const { account } = await openAccount(t, swarm, { identity })
  const id = await account.roomList.addRoom('Design', { at: 1 })
  const room = account.roomOpen._room(id)
  const task = {
    id: '001700000000000-0a1b2c3d',
    title: 'From the future',
    owner: '',
    due: '',
    dueAt: 0,
    done: false,
    deleted: false,
    callId: '',
    meetingId: '',
    at: Date.UTC(2999, 0)
  }
  await room.calls.setTasks([task])
  await account.tasks.setTask(id, { id: task.id, done: true })
  const [changed] = await account.tasks.getTasks(id)
  t.ok(changed.done, 'the change still wins')
  t.is(changed.at, Date.UTC(2999, 0) + 1)
  await room.calls.setTasks([{ ...task, at: Date.UTC(3000, 0, 1) }])
  await account.tasks.setTask(id, { id: task.id, title: 'At the limit' })
  t.is(
    (await account.tasks.getTasks(id))[0].title,
    'At the limit',
    'at the limit, the later change wins'
  )

  const many = Array.from({ length: 1005 }, (_, i) => ({
    ...task,
    id: String(1700000000000 + i).padStart(15, '0') + '-0a1b2c3d',
    at: 1
  }))
  await room.calls.setTasks(many)
  t.is((await account.tasks.getTasks(id)).length, 1000, 'the view gets 1000 at most')
})

test("should search a room's transcripts, minutes and messages, and hand its pieces to index", async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const { account } = await openAccount(t, swarm, { identity })
  const id = await account.roomList.addRoom('Design', { at: 1 })
  const room = account.roomOpen._room(id)
  const callId = '001760850000000-0a1b2c3d'
  await room.calls.addSegment({
    callId,
    startMs: 9000,
    endMs: 9500,
    text: 'And Windows later',
    lang: ''
  })
  await room.calls.addSegment({
    callId,
    startMs: 4000,
    endMs: 6000,
    text: 'We ship on Linux first',
    lang: ''
  })
  await account.tasks.setMinutes(id, {
    callId,
    minutes: { title: 'Beta', decisions: ['Linux first'] }
  })
  await account.messages.addMessage(id, 'The Linux notes are up', { at: 2 })
  await account.messages.addMessage(id, 'Lunch?', { at: 3 })

  const result = await account.tasks.search(id, 'linux')
  t.alike(result.terms, ['linux'])
  t.is(result.calls.length, 1)
  t.alike(
    result.calls[0].hits.map((hit) => [hit.kind, hit.startMs ?? null, hit.key ?? null]),
    [
      ['minutes', null, null],
      ['segment', 4000, identity.hex]
    ]
  )
  t.is(result.calls[0].title, 'Beta')
  t.alike(
    result.messages.map((message) => [message.text, message.from]),
    [['The Linux notes are up', identity.hex]]
  )
  await t.exception(account.tasks.search(id, 5), /query must be up to/)
  await t.exception(account.tasks.search(id, 'x'.repeat(5000)), /query must be up to/)

  const nameless = await account.tasks.getIndexDocs(id)
  t.alike(
    nameless.map((doc) => doc.id),
    [callId + '/m/0', callId + '/t/4000']
  )
  t.ok(nameless[1].text.includes('[0:04] Someone: We ship on Linux first'), 'no profile: someone')
  await account.roomList.setProfile({ name: 'lia', look: 1, status: '' })
  const [, named] = await account.tasks.getIndexDocs(id)
  t.ok(named.text.includes('[0:04] lia: We ship on Linux first\n[0:09] lia: And Windows later'))
  t.not(named.hash, nameless[1].hash, 'the new name changes the piece')
})

test('should hold back what it cannot say yet or has nothing of (12.7)', async (t) => {
  const { a, roomA } = await twoPeople(t)
  const live = a._live.get(roomA)
  // Hidden since it was queued: no delivery record goes
  a.privacy = { ...a.privacy, online: false }
  a.readState._writeDelivered(live)
  t.absent(live.deliverTimer)
  t.absent(live.presence.roundSource(), 'no round to tell a newcomer about')
  t.absent(live.presence.deckSource(), 'no presentation')
  t.absent(live.presence.pollSource(), 'no poll')

  // Talk: nothing to write with no intervals once they are cut to the call
  const writes = []
  const call = {
    id: '001700000000000-0a1b2c3d',
    start: 1000,
    stale: false,
    tally: { take: () => [[5, 5]], untake: () => writes.push('untake') }
  }
  await a.callState._writeTalk(
    { room: { secure: false, addTalk: () => writes.push('talk') } },
    call
  )
  t.alike(writes, [], 'a batch with nothing in it is not written')
  t.ok(call.stale)

  // A person's times in two records: one list
  const tally = new Tally()
  const key = b4a.alloc(32, 7)
  const shown = next(a, 'insights', () => true)
  a.callState._emitInsights('r', {
    room: { secure: false },
    call: {
      start: Date.now() - 1000,
      you: null,
      tally,
      talks: [
        { key, intervals: [[0, 10]] },
        { key, intervals: [[20, 30]] }
      ]
    }
  })
  const [, insights] = await shown
  t.is(insights.people.length, 1)
  t.is(insights.people[0].talkMs, 20, 'both records are counted')

  // No identity: no talk written, nobody's own insights
  const [swarm] = await createSwarms(t, 1)
  const { account: anonymous } = await openAccount(t, swarm)
  const room = await anonymous.roomList.addRoom('Open', { at: 1 })
  t.is(await anonymous.callState._writeTalk({ room: { secure: false } }, {}), undefined)
  t.alike((await anonymous.history.getInsights(room)).you, [])
})

test('should give the task of a checkbox the meeting its call is (12.7)', async (t) => {
  const { a, roomA } = await twoPeople(t)
  const meetingId = await a.meetings.scheduleMeeting(roomA, onNow())
  const [item] = await soon(a)
  a.calls.joinCall(roomA, { meetingId, occurrence: item.occurrence })
  await a._live.get(roomA).call.linking
  const callId = a._live.get(roomA).call.id
  await a.boards.saveNote(roomA, {
    callId,
    ops: [{ id: 'b1', kind: 'check', text: 'Do it', pos: 'i' }]
  })
  const taskId = await a.boards.noteTask(roomA, { callId, id: 'b1' })
  const task = (await a.tasks.getTasks(roomA)).find((one) => one.id === taskId)
  t.is(task.meetingId, meetingId + '@' + item.occurrence)
})

test('should gather what a person needs to prepare for a meeting, from the room alone (11.14)', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const meetingId = await a.meetings.scheduleMeeting(roomA, onNow({ template: 'standup' }))
  await until(async () => (await b.meetings.getMeetings(roomB)).length === 1)
  const [item, tomorrow] = await soon(a)
  const ref = { meetingId, occurrence: item.occurrence }

  // Nothing held yet: no last meeting, and the open tasks and the week's messages still come
  await a.messages.addMessage(roomA, 'Before the call', { at: Date.now() })
  await a.tasks.setTask(roomA, { title: 'Book the room', owner: idA.hex })
  await until(
    async () =>
      (await a.checkins.getPrepare(roomA, meetingId, tomorrow.occurrence)).messageCount === 1
  )
  const first = await a.checkins.getPrepare(roomA, meetingId, tomorrow.occurrence)
  t.is(first.last, null)
  t.is(first.title, 'Standup')
  t.alike(
    first.tasks.map((task) => [task.title, task.series, task.mine]),
    [['Book the room', false, true]]
  )
  t.is(first.messageCount, 1, 'the last week, when nothing was held')

  // A call with nobody heard in it was still held, as "Last time" counts it (someone was in it)
  a.calls.joinCall(roomA, ref)
  await a._live.get(roomA).call.linking
  const callId = a._live.get(roomA).call.id
  await a.calls.leaveCall(roomA)
  await until(async () => (await a.checkins.getPrepare(roomA, meetingId, tomorrow.occurrence)).last)
  const quiet = await a.checkins.getPrepare(roomA, meetingId, tomorrow.occurrence)
  t.is(quiet.last.callId, callId, 'held, with transcription off or nothing said')
  t.is(quiet.last.people, 0, 'nobody was heard')

  // Then one that was held: minutes, a marked decision, a task of the series and one of the room
  a.calls.joinCall(roomA, ref)
  await a._live.get(roomA).call.linking
  const held = a._live.get(roomA).call.id
  await a.tasks.addSegment(roomA, {
    callId: held,
    startMs: 0,
    endMs: 300,
    text: 'Hello',
    lang: 'en'
  })
  await a.tasks.markDecision(roomA, { text: 'Ship on Friday' })
  await a.calls.leaveCall(roomA)
  await a.tasks.setMinutes(roomA, {
    callId: held,
    minutes: { title: 'Standup, noted', summary: 'Went well' },
    model: 'x'
  })
  await a.tasks.setTask(roomA, {
    title: 'Send the notes',
    callId: held,
    meetingId: meetingId + '@' + item.occurrence,
    owner: idB.hex
  })
  await a.tasks.setTask(roomA, { title: 'Done already', done: true })
  await new Promise((resolve) => setTimeout(resolve, 700)) // past the call's own clock
  await a.messages.addMessage(roomA, 'After the call', { at: Date.now() })
  await until(async () => {
    const seen = await b.checkins.getPrepare(roomB, meetingId, tomorrow.occurrence)
    return seen.last?.minutes && seen.messageCount === 1 && seen.tasks.length === 2
  })

  const prepared = await b.checkins.getPrepare(roomB, meetingId, tomorrow.occurrence)
  t.not(held, callId)
  t.is(prepared.last.callId, held)
  t.is(prepared.last.occurrence, item.occurrence)
  t.is(prepared.last.minutes.title, 'Standup, noted')
  t.alike(prepared.last.decisions, ['Ship on Friday'])
  t.is(prepared.last.people, 1)
  t.alike(
    prepared.tasks.map((task) => [task.title, task.series, task.mine, task.owner]),
    [
      ['Send the notes', true, true, 'victor'],
      ['Book the room', false, false, 'lia']
    ],
    'this meeting’s tasks first, owners by name, none done'
  )
  t.alike(
    prepared.messages.map((message) => [message.name, message.text]),
    [['lia', 'After the call']],
    'only what came after the meeting ended'
  )
  t.is(prepared.taskCount, 2)
  t.is(prepared.since, prepared.last.endedAt)
  t.is(prepared.tasks[0].owner === 'victor' && idA.hex !== idB.hex, true)

  // a held call with no minutes yet, the occurrence renamed, a task named by free text and one
  // owned by someone with no profile
  await a.meetings.editOccurrence(roomA, meetingId, tomorrow.occurrence, {
    title: 'Standup, moved'
  })
  await a.tasks.setTask(roomA, { title: 'Said in the call', owner: 'Bea' })
  await a.tasks.setTask(roomA, { title: 'Of a stranger', owner: 'cc'.repeat(32) })
  const renamed = await a.checkins.getPrepare(roomA, meetingId, tomorrow.occurrence)
  t.is(renamed.title, 'Standup, moved')
  t.alike(
    renamed.tasks
      .filter((task) => !task.series && !task.mine)
      .map((task) => task.owner)
      .sort(),
    ['Bea', 'Someone']
  )
  await t.exception(a.checkins.getPrepare(roomA, meetingId, '2020-01-01'), /Not an occurrence/)
  await t.exception(a.checkins.getPrepare('nope', meetingId, tomorrow.occurrence), /Room not found/)
  const live = a._live.get(roomA)
  Object.defineProperty(live.room, 'secure', { get: () => true, configurable: true })
  await t.exception(
    a.checkins.getPrepare(roomA, meetingId, tomorrow.occurrence),
    /secure room keeps no/
  )
  await t.exception(
    a.checkins.getCheckinSource(roomA, meetingId, item.occurrence),
    /secure room keeps no/
  )
  await t.exception(
    a.checkins.getWeekCheckins(roomA, meetingId, item.occurrence),
    /secure room keeps no/
  )
  delete live.room.secure
})
