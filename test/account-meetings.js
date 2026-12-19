const test = require('brittle')
const { createSwarms, newIdentity, next } = require('./helpers')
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

test('should schedule a meeting in a room, and take everyone’s answers', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const seen = next(b, 'meetings', (id, meetings) => id === roomB && meetings.length === 1)
  const card = next(
    b,
    'messages',
    (id, messages) => id === roomB && messages.some((m) => m.meeting)
  )
  const meetingId = await a.meetings.scheduleMeeting(roomA, onNow())
  t.ok(/^\d{15}-[0-9a-f]{8}$/.test(meetingId), "an id shaped like a call's")

  const [, [meeting]] = await seen
  t.is(meeting.id, meetingId)
  t.is(meeting.title, 'Standup')
  t.is(meeting.organizer, idA.hex)
  t.is(meeting.by, idA.hex)
  t.absent(meeting.canEdit, 'B may not change it')
  t.alike(meeting.repeat, { freq: 'daily', days: [], until: null })
  t.is(meeting.agenda.length, 3)
  t.ok((await a.meetings.getMeetings(roomA))[0].canEdit, 'its organizer may')
  const [, messages] = await card
  const announced = messages.find((m) => m.meeting)
  t.is(announced.text, 'Scheduled “Standup”', 'with a text for apps that know no meetings')
  t.alike(announced.meeting, { id: meetingId, action: 'scheduled', occurrence: null })

  const [first, tomorrow, after] = await soon(b)
  const now = Date.now()
  t.is(first.roomId, roomB)
  t.is(first.room, 'Design')
  t.is(first.meetingId, meetingId)
  t.ok(first.start <= now && first.end > now, 'the first is on now')
  t.is(first.end - first.start, 30 * 60000)
  t.is(first.tz, 'UTC')
  t.is(first.organizer, idA.hex)
  t.is(first.answer, null)
  t.is(first.callId, null, 'no call is it yet')
  t.is(tomorrow.start - first.start, DAY)

  await b.meetings.rsvp(roomB, meetingId, first.occurrence, 'yes')
  await t.exception(b.meetings.rsvp(roomB, meetingId, first.occurrence, 'sure'), /yes, maybe or no/)
  await t.exception(b.meetings.rsvp(roomB, meetingId, '2020-01-01', 'yes'), /Not an occurrence/)
  await t.exception(
    b.meetings.editMeeting(roomB, meetingId, onNow({ title: 'Mine' })),
    /organizer or/
  )
  await t.exception(b.meetings.cancelMeeting(roomB, meetingId), /organizer or/)
  await until(
    async () => (await a.meetings.getMeetings(roomA))[0].rsvps[first.occurrence]?.[idB.hex]
  )
  t.is((await soon(b))[0].answer, 'yes', 'B is going')
  t.alike((await soon(a))[0].rsvps, { [idB.hex]: 'yes' }, 'and A sees it')

  // The organizer moves tomorrow's and calls off the day after's
  const changed = next(b, 'meetings', (id, list) => {
    return id === roomB && list[0].changes[after.occurrence]?.cancelled === true
  })
  // each card from now on as it reads last: one whose key hasn't come yet has no text until it
  // does, and the view hears that as messages-changed, not as messages again
  const cardsById = new Map()
  b.on('messages', (id, list) => {
    for (const m of list) if (m.meeting) cardsById.set(m.id, m)
  })
  b.on('messages-changed', (id, list) => {
    for (const m of list) if (cardsById.has(m.id)) cardsById.set(m.id, m)
  })
  const cardsNow = () => [...cardsById.values()].sort((x, y) => x.at - y.at)
  await a.meetings.editOccurrence(roomA, meetingId, tomorrow.occurrence, { time: '23:59' })
  await a.meetings.editOccurrence(roomA, meetingId, tomorrow.occurrence, {
    title: 'Standup (moved)'
  })
  await a.meetings.cancelMeeting(roomA, meetingId, after.occurrence)
  await t.exception(
    a.meetings.editOccurrence(roomA, meetingId, '2020-01-01', { time: '10:00' }),
    /Not an/
  )
  await t.exception(
    a.meetings.editOccurrence(roomA, meetingId, tomorrow.occurrence, {}),
    /change something/
  )
  const [, [withChanges]] = await changed
  t.alike(withChanges.changes[tomorrow.occurrence], { time: '23:59', title: 'Standup (moved)' })
  const [, moved, cancelled] = await soon(b)
  t.is(moved.title, 'Standup (moved)')
  t.is(moved.time, '23:59')
  t.ok(moved.changed)
  t.ok(cancelled.cancelled, 'listed, as cancelled')
  await until(() => cardsById.size === 3 && cardsNow().every((m) => m.text))
  t.alike(
    cardsNow().map((m) => [m.meeting.action, m.meeting.occurrence, m.text]),
    [
      ['changed', tomorrow.occurrence, 'Changed “Standup”'],
      ['changed', tomorrow.occurrence, 'Changed “Standup (moved)”'],
      ['cancelled', after.occurrence, 'Cancelled “Standup”']
    ]
  )

  // A calendar file for the series, and for one occurrence
  const stamp = (date) => date.replace(/-/g, '') + 'T' + first.time.replace(':', '') + '00'
  const ics = (await b.meetings.getIcs(roomB, meetingId)).replace(/\r\n /g, '')
  t.ok(ics.includes('RRULE:FREQ=DAILY'))
  t.ok(ics.includes('DTSTART;TZID=UTC:' + stamp(meeting.date)))
  t.ok(ics.includes('EXDATE;TZID=UTC:' + stamp(after.occurrence)), 'without the one called off')
  t.ok(ics.includes('RECURRENCE-ID;TZID=UTC:' + stamp(tomorrow.occurrence)), 'with the moved one')
  t.ok(ics.includes('ORGANIZER;CN=lia:urn:capy:' + idA.hex))
  t.ok(ics.includes('ATTENDEE;CN=victor;PARTSTAT=ACCEPTED:urn:capy:' + idB.hex))
  t.ok(ics.includes('LOCATION:Capy · Design'))
  t.ok(ics.includes('1. Yesterday (5 min)'), 'the agenda in the description')
  const one = await b.meetings.getIcs(roomB, meetingId, tomorrow.occurrence)
  t.ok(one.includes('SUMMARY:Standup (moved)'))
  t.absent(one.includes('RRULE'))
  await t.exception(b.meetings.getIcs(roomB, meetingId, '2020-01-01'), /Not an occurrence/)

  // The whole series, called off: still listed, as cancelled
  await a.meetings.editMeeting(roomA, meetingId, onNow({ title: 'Daily' }))
  await a.meetings.cancelMeeting(roomA, meetingId)
  await a.meetings.editMeeting(roomA, meetingId, onNow({ title: 'Daily, still off' }))
  await until(async () => (await b.meetings.getMeetings(roomB))[0].title === 'Daily, still off')
  const [off] = await b.meetings.getMeetings(roomB)
  t.ok(off.cancelled, 'an edit keeps it called off')
  t.ok((await soon(b)).every((item) => item.cancelled))
})

test('should mark decisions and tasks in a call at its clock, and keep them with their meeting (11.8)', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const meetingId = await a.meetings.scheduleMeeting(roomA, onNow({ minutes: 15 }))
  await until(async () => (await b.meetings.getMeetings(roomB)).length === 1)
  const [item] = await soon(a)
  const ref = { meetingId, occurrence: item.occurrence }

  await t.exception(a.tasks.markDecision(roomA, { text: 'x' }), /Join the call first/)
  await t.exception(a.tasks.markTask(roomA, { title: 'x' }), /Join the call first/)
  a.calls.joinCall(roomA, ref)
  await a._live.get(roomA).call.linking
  const callId = a._live.get(roomA).call.id
  await until(async () => (await soon(b))[0].callId === callId)
  b.calls.joinCall(roomB, ref)
  await b._live.get(roomB).call.linking
  await pause(400)

  // Anyone in the call marks a moment of its clock, with a line or none
  const first = await a.tasks.markDecision(roomA, { text: '  We ship\non Friday ' })
  t.ok(/^\d{15}-[0-9a-f]{8}$/.test(first.id))
  t.ok(first.momentMs >= 350 && first.momentMs < 5000, 'ms since the call began')
  const bare = await a.tasks.markDecision(roomA)
  const earlier = await a.tasks.markDecision(roomA, { text: 'Earlier', momentMs: 10 })
  t.is(earlier.momentMs, 10, 'at the moment asked for')
  const future = await a.tasks.markDecision(roomA, { text: 'Not yet', momentMs: 9e9 })
  t.ok(future.momentMs < 60000, 'never ahead of the call')
  const theirs = await b.tasks.markDecision(roomB, {
    text: 'Bea owns the beta',
    momentMs: Number.NaN
  })
  await t.exception(
    a.tasks.markDecision(roomA, { text: 'x'.repeat(301) }),
    /text must be up to 300/
  )

  for (const [account, room] of [
    [a, roomA],
    [b, roomB]
  ]) {
    await until(
      async () => (await account.tasks.getDecisions(room)).groups[0]?.decisions.length === 5
    )
  }
  for (const [account, room] of [
    [a, roomA],
    [b, roomB]
  ]) {
    const log = await account.tasks.getDecisions(room)
    t.is(log.groups.length, 1, 'one meeting')
    const [group] = log.groups
    t.alike(
      { callId: group.callId, meetingId: group.meetingId, occurrence: group.occurrence },
      { callId, meetingId, occurrence: item.occurrence },
      'it belongs to the occurrence the call was'
    )
    t.is(group.title, 'Standup')
    t.alike(
      group.decisions.map((decision) => decision.text).sort(),
      ['Earlier', 'We ship on Friday', '', 'Bea owns the beta', 'Not yet'].sort()
    )
    const moments = group.decisions.map((decision) => decision.momentMs)
    t.alike(
      moments,
      [...moments].sort((x, y) => x - y),
      'in the order they were marked in the call'
    )
    t.alike(
      log.meetings.map((one) => [one.filter, one.scheduled, one.count]),
      [[meetingId, true, 5]]
    )
  }
  const byId = new Map(
    (await a.tasks.getDecisions(roomA)).groups[0].decisions.map((d) => [d.id, d])
  )
  t.is(byId.get(first.id).by, idA.hex)
  t.is(byId.get(theirs.id).by, idB.hex)
  t.is(byId.get(bare.id).text, '')

  // Only the author changes one, and a withdrawn one is gone for good
  await t.exception(
    b.tasks.editDecision(roomB, { callId, id: first.id, text: 'mine now' }),
    /Only its author/
  )
  await t.exception(
    b.tasks.editDecision(roomB, { callId, id: first.id }, { withdraw: true }),
    /Only its author/
  )
  await t.exception(
    a.tasks.editDecision(roomA, { callId, id: '001700000000000-00000000' }),
    /Not a decision/
  )
  await t.exception(a.tasks.editDecision(roomA, null), /must be an object/)
  await a.tasks.editDecision(roomA, { callId, id: first.id, text: 'We ship on Monday' })
  await until(async () =>
    (await b.tasks.getDecisions(roomB)).groups[0].decisions.some(
      (d) => d.text === 'We ship on Monday'
    )
  )
  await a.tasks.editDecision(roomA, { callId, id: first.id, text: 'We ship on Tuesday' }) // twice in a row
  await a.tasks.editDecision(roomA, { callId, id: bare.id, text: 'Now with words' })
  await a.tasks.editDecision(roomA, { callId, id: earlier.id }, { withdraw: true })
  await until(async () => (await b.tasks.getDecisions(roomB)).groups[0].decisions.length === 4)
  const after = (await b.tasks.getDecisions(roomB)).groups[0].decisions
  t.ok(
    after.some((d) => d.text === 'We ship on Tuesday' && d.momentMs === first.momentMs),
    'the moment stays'
  )
  t.ok(after.some((d) => d.text === 'Now with words'))
  t.absent(after.some((d) => d.text === 'Earlier'))
  await t.exception(
    a.tasks.editDecision(roomA, { callId, id: earlier.id, text: 'back' }),
    /Not a decision/
  )

  // A task marked in the call: the room's task, with the moment and the meeting
  const taskId = await b.tasks.markTask(roomB, { title: 'Send the deck', momentMs: 0 })
  await until(async () => (await a.tasks.getTasks(roomA)).some((task) => task.id === taskId))
  const task = (await a.tasks.getTasks(roomA)).find((one) => one.id === taskId)
  t.alike(
    { callId: task.callId, meetingId: task.meetingId, by: task.by },
    { callId, meetingId: meetingId + '@' + item.occurrence, by: idB.hex }
  )
  t.ok(task.momentMs >= 1, 'a moment of at least a millisecond')
  await a.tasks.setTask(roomA, { id: taskId, done: true })
  await until(async () => (await b.tasks.getTasks(roomB)).find((one) => one.id === taskId)?.done)
  t.is(
    (await b.tasks.getTasks(roomB)).find((one) => one.id === taskId).momentMs,
    task.momentMs,
    'checking it off keeps it'
  )
  const plain = await a.tasks.setTask(roomA, { title: 'Not marked' })
  t.is((await a.tasks.getTasks(roomA)).find((one) => one.id === plain).momentMs, null)
  await t.exception(a.tasks.setTask(roomA, { title: 'x', momentMs: 5 }), /momentMs must be a time/)

  // The call's notes show the moments, and the room finds them
  const notes = await a.history.getNotes(roomA, callId)
  t.alike(
    notes.marks.map((mark) => [mark.kind, mark.text]),
    notes.marks
      .map((mark) => [mark.kind, mark.text, mark.momentMs])
      .sort((x, y) => x[2] - y[2])
      .map(([kind, text]) => [kind, text])
  )
  t.is(notes.marks.filter((mark) => mark.kind === 'decision').length, 4)
  t.alike(notes.marks.find((mark) => mark.kind === 'task').text, 'Send the deck')
  const found = await a.tasks.search(roomA, 'monday tuesday ship')
  t.is(found.calls.length, 0, 'every word of the query')
  const hits = (await a.tasks.search(roomA, 'tuesday')).calls[0].hits
  t.alike(
    hits.map((hit) => [hit.kind, hit.key, hit.startMs]),
    [['decision', idA.hex, first.momentMs]]
  )
  const docs = await a.tasks.getIndexDocs(roomA)
  t.ok(docs.some((doc) => doc.meta.kind === 'decisions' && doc.text.includes('Bea owns the beta')))

  await b.calls.leaveCall(roomB)
  await a.calls.leaveCall(roomA)
  await until(async () => (await a.history.getInsights(roomA)).meetings[0]?.decisions === 4)
  t.is((await a.history.getInsights(roomA)).series[0]?.decisions ?? 4, 4)
  await a.tasks.setMinutes(roomA, { callId, minutes: { title: 'Standup, noted' }, model: 'x' })
  t.is(
    (await a.tasks.getDecisions(roomA)).groups[0].title,
    'Standup',
    'the scheduled meeting’s title'
  )
  await t.exception(a.tasks.markDecision(roomA, { text: 'late' }), /Join the call first/)
  // the author changes theirs after the call
  await a.tasks.editDecision(roomA, { callId, id: bare.id, text: 'After the call' })
  await until(async () =>
    (await b.tasks.getDecisions(roomB)).groups[0].decisions.some((d) => d.text === 'After the call')
  )
  const [anonymousSwarm] = await createSwarms(t, 1)
  const { account: anonymous } = await openAccount(t, anonymousSwarm)
  const room = await anonymous.roomList.addRoom('Design', { at: 1 })
  await t.exception(
    anonymous.tasks.markDecision(room, { text: 'x' }),
    /Marking a moment needs an identity/
  )
  await t.exception(
    anonymous.tasks.editDecision(room, { callId, id: first.id }),
    /Decisions need an identity/
  )
})

test('should list a room’s meetings one by one, and a repeating one over time (11.4)', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  a.talkEvery = b.talkEvery = 100
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const meetingId = await a.meetings.scheduleMeeting(roomA, onNow({ minutes: 15 }))
  await until(async () => (await b.meetings.getMeetings(roomB)).length === 1)
  const [item] = await soon(a)
  const ref = { meetingId, occurrence: item.occurrence }

  // Nothing yet: no meeting held
  t.alike((await a.history.getInsights(roomA)).meetings, [])

  a.calls.joinCall(roomA, ref)
  await a._live.get(roomA).call.linking
  const callId = a._live.get(roomA).call.id
  await until(async () => (await soon(b))[0].callId === callId)
  b.calls.joinCall(roomB, ref)
  await b._live.get(roomB).call.linking
  a.calls.setSpeaking(roomA, true)
  await pause(900)
  a.calls.setSpeaking(roomA, false)
  b.calls.setSpeaking(roomB, true)
  await pause(200)
  b.calls.setSpeaking(roomB, false)
  await b.calls.leaveCall(roomB)
  await a.calls.leaveCall(roomA)
  await a.tasks.setTask(roomA, { title: 'Send the notes', callId, meetingId })
  await a.tasks.setTask(roomA, { title: 'Book the room', callId, dueAt: 1000 })
  await a.tasks.setTask(roomA, { title: 'Another', callId: '001700000000000-0a1b2c3d' }) // another call's
  await a.tasks.setTask(roomA, { title: 'Dropped', callId, deleted: true })
  await a.tasks.setMinutes(roomA, { callId, minutes: { title: 'Standup, noted' }, model: 'x' })

  await until(async () => {
    const seen = await b.history.getInsights(roomB)
    return (
      seen.meetings[0]?.people.length === 2 && seen.meetings[0].people.every((p) => p.talkMs > 0)
    )
  })
  await until(async () => (await b.history.getInsights(roomB)).meetings[0].tasks.total === 2)
  const [mine, theirs] = [await a.history.getInsights(roomA), await b.history.getInsights(roomB)]
  t.alike(mine.meetings, theirs.meetings, 'the same meeting, the same numbers, for both')
  t.alike(mine.series, theirs.series)
  const [held] = mine.meetings
  t.is(held.callId, callId)
  t.is(held.meetingId, meetingId)
  t.is(held.occurrence, item.occurrence)
  t.is(held.plannedMs, 15 * 60000)
  t.is(held.title, 'Standup')
  t.alike(held.tasks, { total: 2, done: 0, late: 1 })
  t.ok(held.durationMs > 0)
  t.alike(held.people.map((person) => person.key).sort(), [idA.hex, idB.hex].sort())
  t.ok(held.people[0].talkMs > held.people[1].talkMs)
  t.is(mine.series.length, 1)
  t.is(mine.series[0].held, 1)
  t.is(mine.series[0].freq, 'daily')
  t.alike(mine.you, [], 'no transcript of yours')

  // Your speaking over the meetings: yours alone, from your own transcript
  const words = Array.from({ length: 30 }, (_, i) => 'palavra' + i).join(' ')
  await a.tasks.addSegment(roomA, { callId, startMs: 0, endMs: 20000, text: words, lang: 'pt' })
  await b.tasks.addSegment(roomB, { callId, startMs: 20000, endMs: 40000, text: words, lang: 'pt' })
  await until(async () => (await a.history.getInsights(roomA)).you.length === 1)
  const [you] = (await a.history.getInsights(roomA)).you
  t.is(you.callId, callId)
  t.is(you.words, 30)
  await until(async () => (await b.history.getInsights(roomB)).you.length === 1)
  const [bYou] = (await b.history.getInsights(roomB)).you
  t.is(bYou.words, 30, 'B reads their own words')
  t.absent(
    JSON.stringify(await a.history.getInsights(roomA)).includes(words),
    'never anyone’s words'
  )
  await t.exception(a.history.getInsights('nope'), /Room not found/)
})

test('should make a call joined from a meeting that occurrence, its agenda shared', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  const meetingId = await a.meetings.scheduleMeeting(roomA, onNow())
  await until(async () => (await b.meetings.getMeetings(roomB)).length === 1)
  const [item] = await soon(a)
  const ref = { meetingId, occurrence: item.occurrence }

  const started = next(a, 'agenda', (id, agenda) => id === roomA && agenda.meeting !== null)
  a.calls.joinCall(roomA, ref)
  await a._live.get(roomA).call.linking
  const callId = a._live.get(roomA).call.id
  const [, first] = await started
  t.is(first.callId, callId)
  t.alike(
    { ...first.meeting, start: typeof first.meeting.start },
    {
      id: meetingId,
      occurrence: meetingId + '@' + item.occurrence,
      date: item.occurrence,
      title: 'Standup',
      template: 'meeting',
      start: 'number',
      minutes: 30,
      agenda: first.meeting.agenda,
      repeats: true // it repeats, so it has a "Last time"
    }
  )
  t.is(first.meeting.start, item.start)
  t.is(first.agenda.current, -1, 'not started')
  t.alike(
    first.agenda.items.map((i) => [i.title, i.done, i.spent]),
    [
      ['Yesterday', false, 0],
      ['Today', false, 0],
      ['Blockers', false, 0]
    ]
  )
  t.is(first.agenda.by, null)

  // B sees the call is that occurrence, and joins it from there
  await until(async () => (await soon(b))[0].callId === callId)
  t.is((await soon(b))[1].callId, null, "tomorrow's isn't")
  const moved = next(b, 'agenda', (id, agenda) => id === roomB && agenda.agenda.current === 1)
  b.calls.joinCall(roomB, ref)
  await b._live.get(roomB).call.linking

  // A checks the first item off: the agenda moves on to the second for both
  const items = first.agenda.items.map((i, n) => (n === 0 ? { ...i, done: true, spent: 1000 } : i))
  await a.meetings.setAgenda(roomA, { callId, agenda: { items, current: 1, since: Date.now() } })
  const [, onB] = await moved
  t.is(onB.callId, callId)
  t.ok(onB.agenda.items[0].done)
  t.is(onB.agenda.items[0].spent, 1000)
  t.is(onB.agenda.by, idA.hex)
  t.is(onB.meeting.id, meetingId)
  t.is(onB.meeting.template, 'meeting', 'and the kind of meeting it is')

  await b.calls.leaveCall(roomB)
  await a.calls.leaveCall(roomA)
  const notes = await b.history.getNotes(roomB, callId)
  t.is(notes.meeting.id, meetingId, 'the notes know the meeting')
  t.is(notes.meeting.title, 'Standup')
  t.is(notes.agenda.current, 1)

  await t.exception(a.meetings.setAgenda(roomA, { callId: 'x', agenda: { items } }), /call id/)
  await t.exception(a.meetings.setAgenda(roomA, { callId, agenda: { items: 'x' } }), /agenda/)
  await t.exception(a.meetings.getAgenda(roomA, 'x'), /call id/)
  t.exception(
    () => a.calls.joinCall(roomA, { meetingId: 'x', occurrence: item.occurrence }),
    /meetingId/
  )
})

test('should make a call during a meeting that meeting, and no other call', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const { account } = await openAccount(t, swarm, { identity })
  const roomId = await account.roomList.addRoom('Design', { at: 1 })
  const once = onNow({ repeat: { freq: 'none' }, agenda: [] })
  const meetingId = await account.meetings.scheduleMeeting(roomId, once)

  account.calls.joinCall(roomId) // not from the meeting, but while it's on
  await account._live.get(roomId).call.linking
  const callId = account._live.get(roomId).call.id
  await account.calls.leaveCall(roomId)
  const notes = await account.history.getNotes(roomId, callId)
  t.is(notes.meeting.id, meetingId)
  t.is(notes.agenda, null, 'a meeting without an agenda gives the call none')

  const later = await account.roomList.addRoom('Later', { at: 2 })
  await account.meetings.scheduleMeeting(later, onNow({ repeat: { freq: 'none' } }, 5 * 3600000))
  account.calls.joinCall(later)
  await account._live.get(later).call.linking
  const other = account._live.get(later).call.id
  const items = [{ id: 'x', title: 'Whatever comes up' }]
  await account.meetings.setAgenda(later, { callId: other, agenda: { items } })
  await account.calls.leaveCall(later)
  const adHoc = await account.history.getNotes(later, other)
  t.is(adHoc.meeting, null, 'a call outside any meeting is none')
  t.alike(
    adHoc.agenda.items.map((i) => i.title),
    ['Whatever comes up'],
    'but it can have an agenda of its own'
  )
})

test('should refuse meetings that break the rules, and read the ones it cannot place', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [identity, stranger] = [await newIdentity(), await newIdentity()]
  const { account } = await openAccount(t, swarm, { identity })
  await account.roomList.setProfile({ name: 'lia', look: 2, status: '' })
  const roomId = await account.roomList.addRoom('Design', { at: 1 })
  const room = account.roomOpen._room(roomId)

  await t.exception(
    account.meetings.scheduleMeeting(roomId, onNow({ tz: 'Mars/Olympus_Mons' })),
    /tz/
  )
  await t.exception(account.meetings.scheduleMeeting(roomId, { title: 'No date' }), /date/)
  await t.exception(account.meetings.editMeeting(roomId, 'nope', onNow()), /meetingId/)
  const missing = '001760000000000-ffffffff'
  await t.exception(account.meetings.editMeeting(roomId, missing, onNow()), /Meeting not found/)
  await t.exception(account.meetings.getUpcoming({ from: 2, to: 1 }), /to after from/)
  await t.exception(
    account.meetings.rsvp(roomId, missing, '2026-10-19', 'yes'),
    /Meeting not found/
  )

  // Someone without a profile here scheduled one, long ago, in a zone this runtime doesn't know
  const theirs = '001700000000000-0a1b2c3d'
  const data = {
    ...onNow({ repeat: { freq: 'none' } }),
    date: '2026-01-05',
    tz: 'Mars/Olympus_Mons'
  }
  await signedInto(room, '@capy/set-meeting', 'meeting', stranger, { id: theirs, at: 1, data })
  const [listed] = await account.meetings.getMeetings(roomId)
  t.is(listed.organizer, stranger.hex)
  t.ok(listed.canEdit, "the room's owner may change it")
  t.alike(await soon(account), [], 'no dates for a zone it cannot place')
  await t.exception(account.meetings.getIcs(roomId, theirs), /time zone/i)
  const callId = '001760000300000-0b1c2d3e'
  await room.meetings.setCallMeeting({ callId, meetingId: theirs, occurrence: '2026-01-05' })
  await room.base.update()
  const { meeting } = await account.meetings.getAgenda(roomId, callId)
  t.is(meeting.title, 'Standup')
  t.is(meeting.start, null, 'when it began, unknown')

  // The owner fixes its zone; the organizer stays who scheduled it
  await account.meetings.editMeeting(roomId, theirs, { ...data, tz: 'UTC' })
  const [fixed] = await account.meetings.getMeetings(roomId)
  t.is(fixed.organizer, stranger.hex)
  t.is(fixed.by, identity.hex)
  const ics = (await account.meetings.getIcs(roomId, theirs)).replace(/\r\n /g, '')
  t.ok(ics.includes('ORGANIZER;CN=' + stranger.hex.slice(0, 4) + ':'), 'named by its tag')
  t.absent(ics.includes('ATTENDEE'), 'nobody answered')

  // Cards from messages another app wrote: only what reads as one
  const byText = {}
  account.on('messages', (id, list) => {
    for (const m of list) byText[m.text] = m.meeting
  })
  await room.messages.addMessage('bad', { at: 5, meeting: { id: 'nope' } })
  await room.messages.addMessage('odd', {
    at: 6,
    meeting: { id: theirs, action: 'exploded', occurrence: 7 }
  })
  await until(() => 'bad' in byText && 'odd' in byText)
  t.is(byText.bad, null)
  t.alike(byText.odd, { id: theirs, action: 'scheduled', occurrence: null })

  // An app with nobody signed in sees meetings, and may change none
  const [elsewhere] = await createSwarms(t, 1)
  const { account: anonymous } = await openAccount(t, elsewhere)
  const open = await anonymous.roomList.addRoom('Open', { at: 1 })
  await t.exception(anonymous.meetings.scheduleMeeting(open, onNow()), /need an identity/)
  const openRoom = anonymous.roomOpen._room(open)
  await signedInto(openRoom, '@capy/set-meeting', 'meeting', stranger, { id: theirs, at: 1, data })
  t.absent((await anonymous.meetings.getMeetings(open))[0].canEdit)
})
