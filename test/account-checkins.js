const test = require('brittle')
const b4a = require('b4a')
const Dispatch = require('../spec/dispatch')
const { localDateOf } = require('../workers/lib/schedule')
const { signable } = require('../workers/lib/identity')
const { Tally } = require('../workers/lib/talk')
const { createSwarms, newIdentity, next } = require('./helpers')
const { openAccount, twoPeople, notesWhen, DAY, onNow, until, soon } = require('./helpers/account')

test('should keep a daily check-in per person, show it to all, and close it when the call ends (11.5)', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const meetingId = await a.meetings.scheduleMeeting(roomA, onNow({ template: 'standup' }))
  await until(async () => (await b.meetings.getMeetings(roomB)).length === 1)
  const [item, tomorrow] = await soon(a)
  const ref = { meetingId, occurrence: item.occurrence }
  const fields = (extra) => ({
    ...ref,
    yesterday: 'Fixed it',
    today: 'Docs',
    blockers: '',
    ...extra
  })

  t.alike(await a.checkins.getCheckins(roomA), { entries: [], closed: [] }, 'nothing yet')
  const sent = next(b, 'checkins', (id, found) => id === roomB && found.entries.length === 1)
  await a.checkins.setCheckin(
    roomA,
    fields({ blockers: 'Waiting for the API\n\n  Need a review ' })
  )
  const [, pushed] = await sent
  t.is(pushed.entries[0].key, idA.hex)
  t.is(pushed.entries[0].blockers, 'Waiting for the API\nNeed a review', 'tidied')
  t.alike(pushed.entries[0].made, [false, false])
  await b.checkins.setCheckin(roomB, fields({ today: 'Tests' }))
  await until(async () => (await a.checkins.getCheckins(roomA)).entries.length === 2)
  await b.checkins.setCheckin(roomB, fields({ today: 'Tests, then docs' })) // changed: the newest wins
  await a.checkins.setCheckin(roomA, { ...ref, yesterday: 'Only this' }) // and the rest cleared
  await until(async () => {
    const mine = (await b.checkins.getCheckins(roomB)).entries.find(
      (entry) => entry.key === idA.hex
    )
    return mine.yesterday === 'Only this'
  })
  const seen = (await a.checkins.getCheckins(roomA)).entries
  t.alike(
    seen.map((entry) => [entry.key, entry.today, entry.blockers]).sort(),
    [
      [idA.hex, '', ''],
      [idB.hex, 'Tests, then docs', '']
    ].sort()
  )
  t.alike(
    await a.checkins.getCheckins(roomA),
    await b.checkins.getCheckins(roomB),
    'the same for both'
  )

  // Bad ones
  await t.exception(a.checkins.setCheckin(roomA, fields({ today: 'x'.repeat(601) })), /up to 600/)
  await t.exception(
    a.checkins.setCheckin(roomA, fields({ occurrence: '2020-01-01' })),
    /Not an occurrence/
  )
  await t.exception(
    a.checkins.setCheckin(roomA, fields({ meetingId: '001700000000000-0a1b2c3d' })),
    /not found/
  )
  await t.exception(a.checkins.setCheckin(roomA, { ...ref, blockers: 5 }), /must be text/)
  await t.exception(a.checkins.setCheckin('nope', fields()), /Room not found/)

  // A blocker becomes a task, once, whoever asks: the person's, naming the occurrence
  await a.checkins.setCheckin(roomA, fields({ blockers: 'Waiting for the API\nNeed a review' }))
  await until(async () =>
    (await b.checkins.getCheckins(roomB)).entries.some((e) => e.blockers.includes('review'))
  )
  const text = 'Need a review'
  const taskId = await b.checkins.makeBlockerTask(roomB, { ...ref, key: idA.hex, text })
  t.is(await b.checkins.makeBlockerTask(roomB, { ...ref, key: idA.hex, text }), taskId, 'once')
  t.is(
    await a.checkins.makeBlockerTask(roomA, { ...ref, key: idA.hex, text }),
    taskId,
    'the same for A'
  )
  const [task] = (await b.tasks.getTasks(roomB)).filter((entry) => entry.id === taskId)
  t.is(task.title, text)
  t.is(task.owner, idA.hex, 'the person it blocks')
  t.is(task.meetingId, meetingId + '@' + item.occurrence, 'the task carries the occurrence')
  t.is(task.callId, '', 'no call yet')
  t.ok(/^\d{15}-[0-9a-f]{8}\.[0-9a-f]{8}$/.test(taskId))
  await until(async () => {
    const mine = (await a.checkins.getCheckins(roomA)).entries.find(
      (entry) => entry.key === idA.hex
    )
    return mine.made.join() === 'false,true'
  })
  await b.tasks.setTask(roomB, { id: taskId, deleted: true })
  await until(async () => {
    const mine = (await a.checkins.getCheckins(roomA)).entries.find(
      (entry) => entry.key === idA.hex
    )
    return mine.made.join() === 'false,false'
  })
  t.is(
    await a.checkins.makeBlockerTask(roomA, { ...ref, key: idA.hex, text }),
    taskId,
    'again, once removed'
  )
  t.is((await a.tasks.getTasks(roomA)).filter((entry) => entry.id === taskId).length, 1)
  await t.exception(
    a.checkins.makeBlockerTask(roomA, { ...ref, key: idA.hex, text: 'Made up' }),
    /not in the check-in/
  )
  await t.exception(
    a.checkins.makeBlockerTask(roomA, { ...ref, key: idB.hex, text }),
    /not in the check-in/
  )
  await t.exception(
    a.checkins.makeBlockerTask(roomA, { ...ref, key: 'nope', text }),
    /person’s key/
  )

  // The call is that occurrence: the check-in stays open while it goes, for whoever joins late
  // too, and closes when it ends. Other days of the meeting stay open
  a.calls.joinCall(roomA, ref)
  await a._live.get(roomA).call.linking
  const callId = a._live.get(roomA).call.id
  await until(async () => (await b.checkins.getCheckins(roomB)).closed.length === 0)
  await b.checkins.setCheckin(roomB, fields({ today: 'Joined late' }))
  t.is(
    await a.checkins.makeBlockerTask(roomA, { ...ref, key: idA.hex, text: 'Need a review' }),
    taskId
  )
  const [withCall] = (await a.tasks.getTasks(roomA)).filter((entry) => entry.id === taskId)
  t.is(withCall.callId, '', 'a task already there is left as it is')
  // A new blocker made while the call goes is the call's; nobody's check-in, nothing made
  await t.exception(
    a.checkins.makeBlockerTask(roomA, { ...ref, key: 'cc'.repeat(32), text }),
    /not in the check-in/
  )
  await a.checkins.setCheckin(
    roomA,
    fields({ blockers: 'Waiting for the API\nNeed a review\nThird one' })
  )
  await until(async () =>
    (await b.checkins.getCheckins(roomB)).entries.some((e) => e.blockers.includes('Third one'))
  )
  const third = await a.checkins.makeBlockerTask(roomA, { ...ref, key: idA.hex, text: 'Third one' })
  t.is(
    (await a.tasks.getTasks(roomA)).find((entry) => entry.id === third).callId,
    callId,
    "the call's"
  )
  // The check-in of a day long gone is not listed
  const long = await a.meetings.scheduleMeeting(roomA, onNow({ title: 'Old' }, -400 * DAY))
  const gone = localDateOf(Date.now() - 300 * DAY, 'UTC')
  await a.checkins.setCheckin(roomA, {
    meetingId: long,
    occurrence: gone,
    yesterday: 'Old',
    today: ''
  })
  await until(async () =>
    (await a.rooms.get(roomA).meetings.getCheckins()).some((entry) => entry.occurrence === gone)
  )
  t.absent((await a.checkins.getCheckins(roomA)).entries.some((entry) => entry.occurrence === gone))
  await a.calls.leaveCall(roomA)
  await until(async () => (await a.checkins.getCheckins(roomA)).closed.length === 1)
  t.alike((await a.checkins.getCheckins(roomA)).closed, [meetingId + '@' + item.occurrence])
  await t.exception(a.checkins.setCheckin(roomA, fields()), /call has ended/)
  await t.exception(b.checkins.setCheckin(roomB, fields()), /call has ended/)
  await b.checkins.setCheckin(roomB, { ...ref, occurrence: tomorrow.occurrence, today: 'Next day' })
  t.ok(
    (await b.checkins.getCheckins(roomB)).entries.some(
      (entry) => entry.occurrence === tomorrow.occurrence
    )
  )
  t.is(callId.length, 24)
})

test('should leave daily check-ins to someone signed in, in a room that exists (11.5)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const ref = { meetingId: '001700000000000-0a1b2c3d', occurrence: '2026-10-20' }
  const { account: anonymous } = await openAccount(t, swarm)
  const open = await anonymous.roomList.addRoom('Open', { at: 1 })
  await t.exception(anonymous.checkins.setCheckin(open, ref), /need an identity/)
  const blocker = { ...ref, key: 'aa'.repeat(32), text: 'x' }
  await t.exception(anonymous.checkins.makeBlockerTask(open, blocker), /need an identity/)
})

test('should tell you how you spoke, from your own words only', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  const started = next(a, 'call', (id, people, callId) => id === roomA && callId !== null)
  // B joins once it sees A's call: joining first, it would start one of its own, and A would
  // move to whichever id is lower
  const seen = next(b, 'call', (id, people, callId) => id === roomB && callId !== null)
  a.calls.joinCall(roomA)
  const [, , callId] = await started
  t.is((await seen)[2], callId, "B sees A's call")
  b.calls.joinCall(roomB)
  const quiet = next(a, 'insights', (id) => id === roomA)
  t.is((await quiet)[1].you, null, 'nothing of yours yet')

  const heard = next(a, 'insights', (id, insights) => id === roomA && insights.you?.words === 9)
  await a.tasks.addSegment(roomA, {
    callId,
    startMs: 0,
    endMs: 2000,
    text: 'Um, I I think, like, the plan is',
    lang: 'en'
  })
  await a.tasks.addSegment(roomA, { callId, startMs: 3500, endMs: 4000, text: 'fine.', lang: 'en' })
  await a.tasks.addSegment(roomA, { callId, startMs: 5000, endMs: 5500, text: '', lang: 'en' })
  const [, live] = await heard
  t.alike(live.you.fillers, { um: 1, like: 1 }, 'live, beside the call')
  await b.tasks.addSegment(roomB, {
    callId,
    startMs: 6000,
    endMs: 7000,
    text: 'Uh, uh, b-but',
    lang: 'en'
  })
  await new Promise((resolve) => setTimeout(resolve, 1100)) // another tick
  await b.calls.leaveCall(roomB)
  await a.calls.leaveCall(roomA)
  await a.tasks.addSegment(roomA, { callId, startMs: 8000, endMs: 8500, text: 'bye', lang: 'en' })

  const notes = await notesWhen(a, roomA, callId, (n) => n.segments.length === 5)
  t.alike(notes.you.fillers, { um: 1, like: 1 }, 'A\'s own, not B\'s "uh"s')
  t.alike(notes.you.repetitions, [{ text: 'i', count: 1 }])
  t.alike(notes.you.pauses, [{ at: 2000, ms: 1500 }], 'a pause inside a sentence')
  t.is(notes.you.words, 10, 'and what was transcribed after you left')
  t.alike(notes.you.partWords, [], 'B\'s "b-but" is B\'s')
  const theirs = await notesWhen(b, roomB, callId, (n) => n.segments.length === 5)
  t.alike(theirs.you.fillers, { uh: 2 }, 'B reads only B')
  t.is(theirs.you.counts.partWords, 1)
  t.ok(notes.segments.some((segment) => segment.key === idA.hex))

  const [swarm] = await createSwarms(t, 1)
  const { account: anonymous } = await openAccount(t, swarm)
  const room = await anonymous.roomList.addRoom('Design', { at: 1 })
  t.is((await anonymous.history.getNotes(room, callId)).you, null, 'no identity, nobody to tell')
})

test('should hand over only your own words for a check-in draft (11.23)', async (t) => {
  const { a, b, roomA, roomB } = await twoPeople(t)
  const meetingId = await a.meetings.scheduleMeeting(roomA, onNow({ template: 'standup' }))
  await until(async () => (await b.meetings.getMeetings(roomB)).length === 1)
  const [item, tomorrow] = await soon(a)
  const ref = { meetingId, occurrence: item.occurrence }

  t.alike(
    (await a.checkins.getCheckinSource(roomA, meetingId, item.occurrence)).lines,
    [],
    'no call yet'
  )
  a.calls.joinCall(roomA, ref)
  await a._live.get(roomA).call.linking
  const callId = a._live.get(roomA).call.id
  await until(async () => (await soon(b))[0].callId === callId)
  b.calls.joinCall(roomB, ref)
  await b._live.get(roomB).call.linking
  await a.tasks.addSegment(roomA, {
    callId,
    startMs: 5000,
    endMs: 9000,
    text: 'Mine, later',
    lang: 'en'
  })
  await a.tasks.addSegment(roomA, {
    callId,
    startMs: 1000,
    endMs: 4000,
    text: 'Mine, first',
    lang: 'en'
  })
  await b.tasks.addSegment(roomB, {
    callId,
    startMs: 2000,
    endMs: 4000,
    text: 'Not yours',
    lang: 'en'
  })
  await until(async () => (await a.history.getNotes(roomA, callId)).segments.length === 3)

  const mine = await a.checkins.getCheckinSource(roomA, meetingId, item.occurrence)
  t.alike(mine.lines, [
    { startMs: 1000, text: 'Mine, first' },
    { startMs: 5000, text: 'Mine, later' }
  ])
  t.is(mine.callId, callId)
  t.absent(mine.closed, 'the call goes on')
  t.absent(JSON.stringify(mine).includes('Not yours'), 'never anyone else’s words')
  await until(async () => (await b.history.getNotes(roomB, callId)).segments.length === 3)
  const theirs = await b.checkins.getCheckinSource(roomB, meetingId, item.occurrence)
  t.alike(theirs.lines, [{ startMs: 2000, text: 'Not yours' }])

  await b.calls.leaveCall(roomB)
  await a.calls.leaveCall(roomA)
  t.ok(
    (await a.checkins.getCheckinSource(roomA, meetingId, item.occurrence)).closed,
    'the call ended'
  )
  const unwritten = await a.checkins.getPrepare(roomA, meetingId, tomorrow.occurrence)
  t.is(unwritten.last.minutes, null, 'held, and its minutes not written yet')
  await t.exception(
    a.checkins.getCheckinSource(roomA, meetingId, '2020-01-01'),
    /Not an occurrence/
  )
  const [swarm] = await createSwarms(t, 1)
  const { account: anonymous } = await openAccount(t, swarm)
  const room = await anonymous.roomList.addRoom('Design', { at: 1 })
  await t.exception(
    anonymous.checkins.getCheckinSource(room, meetingId, item.occurrence),
    /Check-ins need an identity/
  )
})

test('should list the week’s check-ins of a meeting by day, with the state of each blocker (11.23)', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const meetingId = await a.meetings.scheduleMeeting(roomA, onNow({ template: 'standup' }))
  await until(async () => (await b.meetings.getMeetings(roomB)).length === 1)
  const [item, tomorrow] = await soon(a)
  const fields = (occurrence, extra) => ({
    meetingId,
    occurrence,
    yesterday: 'Fixed it',
    today: 'Docs',
    blockers: '',
    ...extra
  })
  await a.checkins.setCheckin(
    roomA,
    fields(item.occurrence, { blockers: 'Waiting for the API\nNeed a review' })
  )
  await b.checkins.setCheckin(roomB, fields(item.occurrence, { today: 'Tests' }))
  await b.checkins.setCheckin(roomB, fields(tomorrow.occurrence))
  await until(async () => (await a.checkins.getCheckins(roomA)).entries.length === 3)
  const task = await a.checkins.makeBlockerTask(roomA, {
    meetingId,
    occurrence: item.occurrence,
    key: idA.hex,
    text: 'Need a review'
  })
  await a.tasks.setTask(roomA, { id: task, done: true })
  const far = localDateOf(Date.now() + 15 * DAY, 'UTC')
  await a.checkins.setCheckin(roomA, fields(far, { blockers: 'Gone' }))
  await b.checkins.setCheckin(
    roomB,
    fields(item.occurrence, { today: 'Tests', blockers: 'Dropped one' })
  )
  await until(async () =>
    (await a.checkins.getCheckins(roomA)).entries.some((e) => e.blockers === 'Dropped one')
  )
  const dropped = await a.checkins.makeBlockerTask(roomA, {
    meetingId,
    occurrence: item.occurrence,
    key: idB.hex,
    text: 'Dropped one'
  })
  await a.tasks.setTask(roomA, { id: dropped, deleted: true })
  await a.checkins.makeBlockerTask(roomA, {
    meetingId,
    occurrence: item.occurrence,
    key: idA.hex,
    text: 'Waiting for the API'
  })

  const week = await a.checkins.getWeekCheckins(roomA, meetingId, item.occurrence)
  t.is(week.monday <= item.occurrence && item.occurrence <= week.sunday, true)
  const days = week.days.filter((day) => [item.occurrence, tomorrow.occurrence].includes(day.date))
  const today = days.find((day) => day.date === item.occurrence)
  t.alike(
    today.entries.map((entry) => entry.name),
    ['lia', 'victor'],
    'by name'
  )
  t.alike(today.entries[0].blockers, [
    { text: 'Waiting for the API', state: 'open' },
    { text: 'Need a review', state: 'done' }
  ])
  t.alike(today.entries[1].blockers, [{ text: 'Dropped one', state: '' }], 'a dropped task is none')
  t.alike(
    week.digest.map((person) => [person.name, person.done, person.blockers.length]),
    [
      ['lia', ['Fixed it'], 2],
      ['victor', ['Fixed it'], 1]
    ],
    'what each reported, from the check-ins'
  )
  t.absent(
    week.days.some((day) => day.date === far),
    'another week’s'
  )
  t.ok(
    week.days.every((day, i, all) => i === 0 || all[i - 1].date < day.date),
    'oldest first'
  )
  await t.exception(a.checkins.getWeekCheckins(roomA, meetingId, '2020-01-01'), /Not an occurrence/)

  test('should read a call that is no meeting’s, its marks and notes with nothing missing (12.7)', async (t) => {
    const { a, roomA } = await twoPeople(t)
    const started = next(a, 'call', (id, people, callId) => id === roomA && callId !== null)
    a.calls.joinCall(roomA)
    const [, , callId] = await started
    await a._live.get(roomA).call.linking
    await new Promise((resolve) => setTimeout(resolve, 400))

    // Moments at the same time sort by id; a task marked in a call that is no meeting's has no one
    for (const text of ['one', 'two', 'three', 'four']) {
      await a.tasks.markDecision(roomA, { text, momentMs: 100 })
    }
    const marked = await a.tasks.markTask(roomA, { title: 'Plain', momentMs: 100 })
    t.is((await a.tasks.getTasks(roomA)).find((task) => task.id === marked).meetingId, '')

    // Notes: lines at the same place sort by id, and a checkbox becomes a task of the call that
    // has no moment and no meeting
    const lines = ['b4', 'b2', 'b3', 'b1'].map((id) => ({
      id,
      kind: 'check',
      text: 'Line ' + id,
      pos: 'i'
    }))
    await a.boards.saveNote(roomA, { callId, ops: lines })
    const task = await a.boards.noteTask(roomA, { callId, id: 'b1' })
    t.is((await a.tasks.getTasks(roomA)).find((one) => one.id === task).meetingId, '')
    t.alike(
      (await a.boards.getNote(roomA, callId)).map((block) => block.id),
      ['b1', 'b2', 'b3', 'b4']
    )

    // Minutes with no title
    await a.tasks.setMinutes(roomA, { callId, minutes: {}, model: 'x' })
    const notes = await a.history.getNotes(roomA, callId)
    t.is(notes.marks.length, 5, 'the decisions and the task with a moment, not the note’s')
    const decisions = notes.marks.filter((mark) => mark.kind === 'decision').map((mark) => mark.id)
    t.alike(decisions, [...decisions].sort(), 'same moment, in id order')
    t.is((await a.tasks.getDecisions(roomA)).groups.length, 1, 'the call, without a title')
    t.ok(await a.history.getInsights(roomA))
    const docs = await a.tasks.getIndexDocs(roomA)
    t.ok(docs.some((doc) => doc.meta.kind === 'decisions'))
  })

  test('should keep the status of the identity, from its own devices only (12.7)', async (t) => {
    const [swarm, other] = await createSwarms(t, 2)
    const [me, stranger] = [await newIdentity(), await newIdentity()]
    const { account } = await openAccount(t, swarm, { identity: me })
    const { account: anonymous } = await openAccount(t, other)
    const say = (identity, signer, status, at) => {
      const record = { key: identity.key, status, until: 0, at }
      record.proof = signer.sign(signable.status(record))
      return Dispatch.encode('@capy/set-status', record)
    }
    const now = Date.now()
    await account.base.append([
      say(stranger, stranger, 'busy', now), // another identity's
      say(me, stranger, 'busy', now), // mine, signed by someone else
      say(me, me, 'away', now) // mine
    ])
    await account.base.update()
    t.is((await account.view.get('@capy/status', { key: me.key })).status, 'away')
    t.absent(await account.view.get('@capy/status', { key: stranger.key }))
    await account.base.append(say(me, me, 'busy', now - 1000)) // an older word
    await account.base.update()
    t.is(
      (await account.view.get('@capy/status', { key: me.key })).status,
      'away',
      'the newest wins'
    )
    // An account with no identity takes none
    await anonymous.base.append(say(me, me, 'busy', now))
    await anonymous.base.update()
    t.absent(await anonymous.view.get('@capy/status', { key: me.key }))
    await t.exception(anonymous.readState.setStatus({ status: 'busy' }), /needs an identity/)
  })

  test('should hold back what it cannot say yet or has nothing of (12.7)', async (t) => {
    const { a, roomA } = await twoPeople(t)
    const live = a._live.get(roomA)
    // Hidden since it was queued: no delivery record goes
    a.privacy = { ...a.privacy, online: false }
    a.readState._writeDelivered(live)
    t.absent(live.deliverTimer)
    t.absent(live.presence.roundSource(), 'no round to tell a newcomer about')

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
})
