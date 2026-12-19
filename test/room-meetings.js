const test = require('brittle')
const b4a = require('b4a')
const Dispatch = require('../spec/dispatch')
const { MAX_AT } = require('../workers/lib/tasks')
const { createSwarms, newIdentity } = require('./helpers')
const { id, openRoom, textsOf, writer } = require('./helpers/room')

const MEETING_ID = '001760000000000-0a1b2c3d'

const CALL_ID = '001760000300000-0b1c2d3e'

function standup(fields = {}) {
  return {
    title: 'Standup',
    description: '',
    date: '2026-10-19',
    time: '09:30',
    tz: 'America/Sao_Paulo',
    minutes: 15,
    repeat: { freq: 'weekdays', days: [], until: null },
    agenda: [{ id: 'a', title: 'Yesterday', minutes: 5, owner: null, notes: '' }],
    template: 'standup',
    cancelled: false,
    ...fields
  }
}

test('should keep the recap of a call once: the first copy wins, and nothing forged (11.20)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  const write = writer(room)
  const callId = '001700000000000-0a1b2c3d'
  const data = (lengthMs) => ({ lengthMs, plannedMin: 15, people: ['a'.repeat(64)] })
  const recap = async (fields, identity = idA, signer = identity) => {
    await write(
      '@capy/set-recap',
      'recap',
      identity,
      { callId, at: 10, data: data(1000), ...fields },
      signer
    )
    await room.base.update()
  }

  t.is(await room.meetings.getRecap(callId), null)
  await room.meetings.setRecap(callId, data(60000))
  await room.base.update()
  const first = await room.meetings.getRecap(callId)
  t.is(first.data.lengthMs, 60000)
  t.alike(first.key, idA.key)

  await recap({ data: data(5000) }, idB)
  await room.meetings.setRecap(callId, data(7000))
  await room.base.update()
  t.is((await room.meetings.getRecap(callId)).data.lengthMs, 60000, 'the first copy wins')
  t.alike((await room.meetings.getRecap(callId)).key, idA.key)

  const other = '001700000099999-ffffffff'
  await recap({ callId: other, data: data(-1) })
  await recap({ callId: other, data: { ...data(1), people: ['x'] } })
  await recap({ callId: 'nope' })
  await recap({ callId: other }, idB, idA)
  await recap({ callId: other, at: Number.MAX_SAFE_INTEGER })
  t.is(await room.meetings.getRecap(other), null, 'nothing forged or broken')
  await recap({ callId: other, data: data(2000) }, idB)
  t.is((await room.meetings.getRecap(other)).data.lengthMs, 2000, 'a good one from another member')
  t.alike(
    (await room.meetings.getRecaps()).map((item) => item.callId).sort(),
    [callId, other].sort()
  )
})

test('should let only the organizer and the owner change a meeting, and anyone answer', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB, idC] = [await newIdentity(), await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  await room.people.setOwner() // A owns the room; B organizes; C is just in it
  const write = writer(room)
  const meeting = (identity, at, data, signer) =>
    write('@capy/set-meeting', 'meeting', identity, { id: MEETING_ID, at, data }, signer)

  // B schedules it, naming A as organizer: the room names whoever signed it
  await write('@capy/set-meeting', 'meeting', idB, {
    id: MEETING_ID,
    at: 10,
    data: standup(),
    organizer: idA.key
  })
  await meeting(idC, 20, standup({ title: 'By C' }))
  await meeting(idB, 5, standup({ title: 'Older' }))
  await meeting(idB, 40, standup({ title: 'Forged' }), idC)
  await meeting(idA, 30, standup({ title: 'By the owner' }))
  await room.base.update()
  const kept = await room.meetings.getMeeting(MEETING_ID)
  t.is(kept.data.title, 'By the owner', "the owner's change wins")
  t.alike(kept.organizer, idB.key, 'B still organizes it')
  t.alike(kept.key, idA.key, 'and A wrote it last')
  t.is((await room.meetings.getMeetings()).length, 1)

  const change = (identity, occurrence, at, data, signer) =>
    write(
      '@capy/set-occurrence',
      'occurrence',
      identity,
      { meetingId: MEETING_ID, occurrence, at, data },
      signer
    )
  await change(idB, '2026-10-20', 1, { time: '11:00' })
  await change(idB, '2026-10-20', 0, { time: '12:00' })
  await change(idC, '2026-10-22', 1, { cancelled: true })
  await change(idA, '2026-10-21', 1, { cancelled: true })
  await change(idB, '2026-10-24', 1, { cancelled: true }) // a Saturday: not one of its dates
  await change(idB, '2026-10-23', 1, { cancelled: true }, idC)
  // The bigger key wins a tie, whichever comes first in the log
  const [low, high] = b4a.compare(idA.key, idB.key) < 0 ? [idA, idB] : [idB, idA]
  await change(high, '2026-10-26', 5, { title: 'High' })
  await change(low, '2026-10-26', 5, { title: 'Low' })
  await write('@capy/set-occurrence', 'occurrence', idB, {
    meetingId: '001760000000000-ffffffff',
    occurrence: '2026-10-20',
    at: 1,
    data: { cancelled: true }
  })
  await room.base.update()
  const changes = await room.meetings.getChanges(MEETING_ID)
  t.alike(
    changes.map((c) => [c.occurrence, c.data]),
    [
      ['2026-10-20', { time: '11:00' }],
      ['2026-10-21', { cancelled: true }],
      ['2026-10-26', { title: 'High' }]
    ]
  )

  const rsvp = (identity, occurrence, answer, at, signer) =>
    write(
      '@capy/set-rsvp',
      'rsvp',
      identity,
      { meetingId: MEETING_ID, occurrence, answer, at },
      signer
    )
  await rsvp(idC, '2026-10-20', 'yes', 2)
  await rsvp(idC, '2026-10-20', 'no', 1)
  await rsvp(idB, '2026-10-20', 'no', 3, idC)
  await rsvp(idC, '2026-10-22', 'definitely', 1)
  await rsvp(idC, '2026-10-25', 'yes', 1) // a Sunday
  await rsvp(idB, '2026-10-20', 'maybe', 1)
  await room.base.update()
  const answers = (await room.meetings.getRsvps(MEETING_ID)).map((r) => [
    b4a.toString(r.key, 'hex'),
    r.answer
  ])
  t.alike(
    answers.sort(),
    [
      [idB.hex, 'maybe'],
      [idC.hex, 'yes']
    ].sort()
  )

  const link = (identity, fields, signer) =>
    write('@capy/set-call-meeting', 'callMeeting', identity, fields, signer)
  const first = { callId: CALL_ID, meetingId: MEETING_ID, occurrence: '2026-10-21', at: 1 }
  await link(idB, first, idC) // forged, though it would have been the first
  await link(idC, { callId: CALL_ID, meetingId: MEETING_ID, occurrence: '2026-10-20', at: 1 })
  await link(idB, { callId: CALL_ID, meetingId: MEETING_ID, occurrence: '2026-10-22', at: 2 })
  const other = '001760000900000-0c1d2e3f'
  await link(idB, { callId: other, meetingId: MEETING_ID, occurrence: '2026-10-25', at: 1 })
  await link(idB, {
    callId: other,
    meetingId: '001760000000000-ffffffff',
    occurrence: '2026-10-20',
    at: 1
  })
  await room.meetings.setCallMeeting({
    callId: 'nope',
    meetingId: MEETING_ID,
    occurrence: '2026-10-20'
  })
  await room.base.update()
  const linked = await room.meetings.getCallMeeting(CALL_ID)
  t.is(linked.occurrence, '2026-10-20', 'the first link wins')
  t.alike(linked.key, idC.key)
  t.is(
    await room.meetings.getCallMeeting(other),
    null,
    'a link to what is not an occurrence counts for nothing'
  )

  // A call's agenda: the later one in the log wins, whatever time it claims
  const items = [
    { id: 'a', title: 'Yesterday', minutes: 5, owner: null, notes: '', done: false, spent: 0 }
  ]
  const agenda = (identity, at, data, signer) =>
    write('@capy/set-call-agenda', 'callAgenda', identity, { callId: CALL_ID, at, data }, signer)
  await agenda(idC, Number.MAX_SAFE_INTEGER, { items, current: 0, since: 5 })
  await agenda(idB, 1, { items: [{ ...items[0], done: true }], current: -1, since: 9 })
  await agenda(idC, 2, { items, current: 3, since: 0 })
  await agenda(idA, 3, { items, current: 0, since: 0 }, idC)
  await room.base.update()
  const state = await room.meetings.getCallAgenda(CALL_ID)
  t.alike(state.key, idB.key, 'a time far ahead freezes nothing')
  t.ok(state.data.items[0].done)
})

test('should keep a daily check-in per person and occurrence, the newest change winning (11.5)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB, idC] = [await newIdentity(), await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  await room.people.setOwner()
  const write = writer(room)
  await write('@capy/set-meeting', 'meeting', idA, { id: MEETING_ID, at: 1, data: standup() })
  const answers = { yesterday: 'Fixed it', today: 'Docs', blockers: 'Waiting on design' }
  const checkin = (identity, occurrence, at, fields = {}, signer, meetingId = MEETING_ID) =>
    write(
      '@capy/set-checkin',
      'checkin',
      identity,
      { meetingId, occurrence, at, ...answers, ...fields },
      signer
    )

  await checkin(idB, '2026-10-20', 5, { today: 'Newest' })
  await checkin(idB, '2026-10-20', 3, { today: 'Older' })
  await checkin(idB, '2026-10-21', 1)
  await checkin(idC, '2026-10-20', 1, { yesterday: '' })
  await checkin(idB, '2026-10-22', 1, {}, idC)
  await checkin(idB, '2026-10-24', 1) // a Saturday: not an occurrence
  await checkin(idB, '2026-10-20', 9, {}, idB, '001760000000000-ffffffff')
  await checkin(idB, '2026-10-26', 1, { today: ' padded' })
  await checkin(idB, '2026-10-26', 1, { blockers: 'x'.repeat(601) })
  await checkin(idB, '2026-10-26', MAX_AT + 1)
  await room.meetings.setCheckin({ meetingId: MEETING_ID, occurrence: '2026-10-22', ...answers })
  await room.meetings.setCheckin({
    meetingId: MEETING_ID,
    occurrence: '2026-10-22',
    ...answers,
    today: 'A changed it'
  })
  await room.base.update()

  const kept = await room.meetings.getCheckins(MEETING_ID)
  t.alike(
    kept.map((entry) => [b4a.toString(entry.key, 'hex'), entry.occurrence, entry.today]).sort(),
    [
      [idA.hex, '2026-10-22', 'A changed it'],
      [idB.hex, '2026-10-20', 'Newest'],
      [idB.hex, '2026-10-21', 'Docs'],
      [idC.hex, '2026-10-20', 'Docs']
    ].sort(),
    'the newest of each, nothing forged, nothing off the meeting’s dates'
  )
  t.is((await room.meetings.getCheckins()).length, 4)
  t.is((await room.meetings.getCheckins('001760000000000-ffffffff')).length, 0)
  t.is((await room.meetings.getCheckin(idC.key, MEETING_ID, '2026-10-20')).yesterday, '')
  t.is(await room.meetings.getCheckin(idC.key, MEETING_ID, '2026-10-21'), null)

  // At the same moment the later one in the log wins, and so does one at the very limit
  await checkin(idC, '2026-10-21', 7, { today: 'First' })
  await checkin(idC, '2026-10-21', 7, { today: 'Second' })
  await checkin(idC, '2026-10-22', MAX_AT, { today: 'Far ahead' })
  await checkin(idC, '2026-10-22', MAX_AT, { today: 'Still later' })
  await room.base.update()
  t.is((await room.meetings.getCheckin(idC.key, MEETING_ID, '2026-10-21')).today, 'Second')
  t.is((await room.meetings.getCheckin(idC.key, MEETING_ID, '2026-10-22')).today, 'Still later')
  await room.meetings.setCheckin({ meetingId: MEETING_ID, occurrence: '2026-10-22', ...answers })
  t.is(
    (await room.meetings.getCheckin(idA.key, MEETING_ID, '2026-10-22')).today,
    'Docs',
    'a later one'
  )

  await room.people.setMute(idC.key, true)
  await checkin(idC, '2026-10-27', 20, { today: 'while muted' })
  await room.base.update()
  t.is(
    await room.meetings.getCheckin(idC.key, MEETING_ID, '2026-10-27'),
    null,
    'nothing while muted'
  )
  t.is(
    (await room.meetings.getCheckin(idC.key, MEETING_ID, '2026-10-21')).today,
    'Second',
    'what was'
  )
  await room.people.setMute(idC.key, false)
  await checkin(idC, '2026-10-27', 21, { today: 'back' })
  await room.base.update()
  t.is((await room.meetings.getCheckin(idC.key, MEETING_ID, '2026-10-27')).today, 'back')
})

test("should skip what a changed app writes, and keep the room's view going for everyone", async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = await openRoom(t, swarmA, { identity: idA })
  const b = await openRoom(t, swarmB, { invite: await a.room.getInvite(), identity: idB })
  const evil = b.room // B runs a changed app: it writes anything to its own core
  const write = writer(evil)
  const meeting = (id, data) => write('@capy/set-meeting', 'meeting', idB, { id, at: 1, data })

  await evil.base.append(b4a.from('not an operation'))
  await evil.base.append(b4a.from([200, 1, 2, 3]))
  const valid = Dispatch.encode('@capy/set-meeting', {
    id: MEETING_ID,
    at: 1,
    data: standup(),
    key: idB.key,
    proof: b4a.alloc(64)
  })
  await evil.base.append(valid.subarray(0, 12))
  await evil.base.append(Dispatch.encode('@capy/add-writer', { key: b4a.alloc(5) }))
  // Signed properly, so only the rules can refuse these
  const ids = (n) => '00176000000000' + n + '-0a1b2c3d'
  await meeting(ids(1), null)
  await meeting(ids(2), standup({ title: 'x'.repeat(1000) }))
  await meeting(ids(3), standup({ tz: 'America/Sao_Paulo\r\nX-INJECT:1' }))
  await meeting(ids(4), standup({ date: '2026-02-30' }))
  await meeting(
    ids(5),
    standup({ agenda: Array.from({ length: 31 }, (_, i) => ({ id: 'a' + i, title: 'x' })) })
  )
  await meeting(ids(6), standup({ agenda: [{ id: 'a', title: 'x', owner: 'me' }] }))
  await meeting(ids(7), standup({ junk: 'x'.repeat(70000) }))
  await meeting(ids(8), standup({ repeat: { freq: 'hourly' } }))
  await meeting(ids(9), 'Standup')
  await meeting('not-a-meeting-id', standup())
  await write('@capy/set-occurrence', 'occurrence', idB, {
    meetingId: MEETING_ID,
    occurrence: '2026-1-1',
    at: 1,
    data: { cancelled: true }
  })
  await write('@capy/set-rsvp', 'rsvp', idB, {
    meetingId: 'x'.repeat(10000),
    occurrence: '2026-10-20',
    answer: 'yes',
    at: 1
  })
  await write('@capy/set-call-agenda', 'callAgenda', idB, {
    callId: CALL_ID,
    at: 1,
    data: { items: [], junk: 'x'.repeat(70000) }
  })
  await write('@capy/set-call-agenda', 'callAgenda', idB, {
    callId: 'x',
    at: 1,
    data: { items: [] }
  })
  await evil.messages.addMessage('still here', { at: 2 })
  await evil.meetings.setMeeting(MEETING_ID, standup())
  await a.room.messages.addMessage('me too', { at: 3 })

  const texts = await textsOf(a.room, 2)
  t.alike(texts, ['still here', 'me too'], "A's view went on past all of it")
  while ((await a.room.meetings.getMeetings()).length === 0) await a.room.base.update()
  t.alike(
    (await a.room.meetings.getMeetings()).map((m) => m.id),
    [MEETING_ID],
    'only the meeting that keeps the rules'
  )
  t.alike(
    (await b.room.meetings.getMeetings()).map((m) => m.id),
    [MEETING_ID],
    'the same on the writer'
  )
  t.is((await a.room.base.view.find('@capy/meeting-changes', {}).toArray()).length, 0)
  t.is((await a.room.base.view.find('@capy/rsvps', {}).toArray()).length, 0)
  t.is((await a.room.base.view.find('@capy/call-agendas', {}).toArray()).length, 0)
  await a.room.messages.addMessage('and on', { at: 4 })
  t.alike(await textsOf(b.room, 3), ['still here', 'me too', 'and on'], 'both keep going')
})
