const test = require('brittle')
const b4a = require('b4a')
const Dispatch = require('../spec/dispatch')
const { signable, verify } = require('../workers/lib/identity')
const { isTaskRecord } = require('../workers/lib/tasks')
const { createSwarms, newIdentity } = require('./helpers')
const { id, openRoom, textsOf, sleep } = require('./helpers/room')
const qa = require('../workers/lib/qa')
const { COUNT, PER_PERSON } = require('../workers/lib/limits')

test("should keep a call's signed segments, attendance and minutes, and nothing forged", async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  const callId = '001700000000000-0a1b2c3d'
  const other = '001700000099999-ffffffff'
  const forge = (route, kind, fields) => {
    const record = { ...fields, key: idB.key }
    record.proof = idA.sign(signable[kind](room.hex, record))
    return room.base.append(Dispatch.encode(route, record))
  }

  await room.calls.addSegment({ callId, startMs: 2000, endMs: 3000, text: 'second', lang: 'en' })
  await room.calls.addSegment({ callId, startMs: 0, endMs: 1500, text: 'first', lang: 'en' })
  await room.calls.addSegment({
    callId: other,
    startMs: 0,
    endMs: 100,
    text: 'elsewhere',
    lang: ''
  })
  await forge('@capy/add-segment', 'segment', {
    callId,
    startMs: 500,
    endMs: 600,
    text: 'not mine',
    lang: ''
  })

  await room.calls.setAttendance({ callId, joinedMs: 100, leftMs: 5000 })
  await room.calls.setAttendance({ callId, joinedMs: 8000, leftMs: 9000 })
  await forge('@capy/set-attendance', 'attendance', { callId, joinedMs: 0, leftMs: 1 })

  await room.calls.setMinutes({ callId, minutes: { title: 'Standup' }, model: 'QWEN3' })
  await sleep(5)
  await room.calls.setMinutes({ callId, minutes: { title: 'Standup, again' }, model: 'QWEN3' })
  const stale = { callId, key: idA.key, at: 1, model: 'old', minutes: { title: 'old' } }
  stale.proof = idA.sign(signable.minutes(room.hex, stale))
  await room.base.append(Dispatch.encode('@capy/set-minutes', stale))
  await forge('@capy/set-minutes', 'minutes', {
    callId,
    at: Date.now() + 60000,
    model: 'x',
    minutes: { title: 'forged' }
  })
  await room.base.update()

  t.alike(
    (await room.calls.getSegments(callId)).map((segment) => segment.text),
    ['first', 'second'],
    "only this call's, by start, and not the forged one"
  )
  t.is((await room.calls.getSegments()).length, 3, 'every call')
  const [attendance] = await room.calls.getAttendance(callId)
  t.alike(
    { joinedMs: attendance.joinedMs, leftMs: attendance.leftMs },
    { joinedMs: 100, leftMs: 9000 },
    'from when they first came to when they last left'
  )
  t.is((await room.calls.getAttendance()).length, 1, 'the forged one counts for nothing')
  const minutes = await room.calls.getMinutes(callId)
  t.is(minutes.minutes.title, 'Standup, again', 'the newest wins; an older or forged one loses')
  t.alike(minutes.key, idA.key)
  t.is(minutes.model, 'QWEN3')
  t.is((await room.calls.getAllMinutes()).length, 1)
  t.is(await room.calls.getMinutes(other), null)
})

test("should keep a call's talking batches by person and moment, and nothing forged (11.4)", async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  const callId = '001700000000000-0a1b2c3d'
  const other = '001700000099999-ffffffff'
  await room.calls.addTalk({ callId, intervals: [[5000, 6000]] })
  await room.calls.addTalk({
    callId,
    intervals: [
      [0, 1500],
      [2000, 3000]
    ]
  })
  await room.calls.addTalk({ callId: other, intervals: [[0, 100]] })
  await room.calls.addTalk({ callId, intervals: [[5000, 9000]] })
  const forged = { callId, startMs: 100, intervals: [[100, 900]], key: idB.key }
  forged.proof = idA.sign(signable.talk(room.hex, forged))
  await room.base.append(Dispatch.encode('@capy/add-talk', forged))
  await room.base.update()

  const talks = await room.calls.getTalks(callId)
  t.alike(
    talks.map((talk) => [talk.startMs, talk.intervals]),
    [
      [
        0,
        [
          [0, 1500],
          [2000, 3000]
        ]
      ],
      [5000, [[5000, 6000]]]
    ],
    "this call's, by first moment; the first copy of a moment and the forged one lose"
  )
  t.alike(talks[0].key, idA.key)
  t.is((await room.calls.getTalks()).length, 3, 'every call')
  t.is((await room.calls.getTalks('001700000000001-0000000a')).length, 0)
})

test('should keep decisions marked in calls: only the author changes one, and nothing forged (11.8)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  const callId = '001700000000000-0a1b2c3d'
  const other = '001700000099999-ffffffff'
  const mark = (fields, identity = idA, signer = identity) => {
    const data = {
      callId,
      text: '',
      momentMs: 1000,
      deleted: false,
      at: 10,
      ...fields,
      key: identity.key
    }
    data.proof = signer.sign(signable.decision(room.hex, data))
    return room.base.append(Dispatch.encode('@capy/set-decision', data))
  }

  await room.calls.setDecision({
    id: id(1),
    callId,
    text: 'Ship on Friday',
    momentMs: 61000,
    deleted: false,
    at: 10
  })
  await room.calls.setDecision({ id: id(2), callId, text: '', momentMs: 5, deleted: false, at: 11 })
  await room.calls.setDecision({
    id: id(3),
    callId: other,
    text: 'Elsewhere',
    momentMs: 0,
    deleted: false,
    at: 12
  })
  await room.calls.setDecision({
    id: id(1),
    callId,
    text: 'Ship on Monday',
    momentMs: 61000,
    deleted: false,
    at: 20
  })
  await mark({ id: id(1), text: 'old', momentMs: 61000, at: 15 })
  await mark({ id: id(1), text: 'Bea took it', momentMs: 61000, at: 30 }, idB)
  await mark({ id: id(1), text: 'moved', momentMs: 62000, at: 40 })
  await mark({ id: id(4), text: 'Bea’s', momentMs: 7 }, idB)
  await mark({ id: id(4), text: 'A takes it', momentMs: 7, at: 50 })
  await mark({ id: id(5), text: 'forged' }, idB, idA)
  await mark({ id: id(6), text: 'long ' + 'x'.repeat(300) })
  await mark({ id: id(6), text: 'two\nlines' })
  await mark({ id: id(6), text: 'gone', deleted: true })
  await mark({ id: id(6), momentMs: 6 * 60 * 60 * 1000 + 1 })
  await room.calls.setDecision({ id: id(2), callId, text: '', momentMs: 5, deleted: true, at: 21 })
  await room.calls.setDecision({
    id: id(2),
    callId,
    text: 'back',
    momentMs: 5,
    deleted: false,
    at: 22
  })
  await room.base.update()

  const records = await room.calls.getDecisions(callId)
  t.alike(
    records.map((record) => [
      record.id,
      record.text,
      record.deleted,
      b4a.equals(record.key, idA.key)
    ]),
    [
      [id(1), 'Ship on Monday', false, true],
      [id(2), '', true, true],
      [id(4), 'Bea’s', false, false]
    ],
    'the author’s edit and withdrawal, and nothing forged, replayed or cut'
  )
  t.is((await room.calls.getDecisions()).length, 4, 'every call')
  t.is((await room.calls.getDecision(other, id(3))).text, 'Elsewhere')
  t.is(await room.calls.getDecision(callId, id(9)), null)
})

test('should keep a person to 100 decisions a call, withdrawn ones included (11.8)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const idA = await newIdentity()
  const { room } = await openRoom(t, swarm, { identity: idA })
  const callId = '001700000000000-0a1b2c3d'
  const batch = []
  for (let i = 0; i < 102; i++) {
    const data = room.meetings._sign(
      { id: id(i), callId, text: '', momentMs: i, deleted: i % 2 === 0, at: 1 },
      'decision'
    )
    batch.push(Dispatch.encode('@capy/set-decision', data))
  }
  await room.base.append(batch)
  await room.base.update()
  t.is((await room.calls.getDecisions(callId)).length, 100)
  await room.calls.setDecision({
    id: id(1),
    callId,
    text: 'edited',
    momentMs: 1,
    deleted: false,
    at: 2
  })
  await room.base.update()
  t.is((await room.calls.getDecision(callId, id(1))).text, 'edited')
})

test("should keep the room's tasks, the newest change of each, and nothing forged or out of bounds", async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  const task = (fields) => ({
    id: '001700000000000-0a1b2c3d',
    title: 'Write the notes',
    owner: '',
    due: '',
    dueAt: 0,
    done: false,
    deleted: false,
    callId: '',
    meetingId: '',
    at: 10,
    ...fields
  })
  const record = (fields, { identity = idA, signer = identity } = {}) => {
    const signed = { ...task(fields), key: identity.key }
    signed.proof = signer.sign(signable.task(room.hex, signed))
    return room.base.append(Dispatch.encode('@capy/set-task', signed))
  }

  await room.calls.setTasks([
    task({}),
    task({ id: '001700000000001-0a1b2c3d', title: 'Book the room' })
  ])
  await room.calls.setTasks([task({ done: true, at: 20 })])
  await room.calls.setTasks([task({ title: 'older', at: 15 })])
  await record({ title: 'forged', at: 99 }, { identity: idB, signer: idA })
  await record({ title: 'x'.repeat(301), at: 98 })
  await record({ title: 'two\nlines', at: 97 })
  await record({ title: ' padded', at: 96 })
  await record({ owner: 'o'.repeat(65), at: 95 })
  await record({ due: 'd'.repeat(61), at: 94 })
  await record({ dueAt: Date.UTC(3001, 0), at: 93 })
  await record({ at: Date.UTC(3001, 0) })
  await record({ id: 'not-a-task', at: 92 })
  await record({ callId: 'nope', at: 91 })
  await record({ meetingId: 'nope', at: 90 })
  await record({ title: '', at: 89 })
  await record({ title: 'at the limit', at: Date.UTC(3000, 0, 1) })
  await record({ id: '001700000000001-0a1b2c3d', title: 'tie, first', at: Date.UTC(3000, 0, 1) })
  await record(
    { id: '001700000000001-0a1b2c3d', title: 'tie, later', at: Date.UTC(3000, 0, 1) },
    { identity: idB }
  )
  await room.base.update()

  const tasks = new Map((await room.calls.getTasks()).map((one) => [one.id, one]))
  t.is(tasks.size, 2)
  const first = await room.calls.getTask('001700000000000-0a1b2c3d')
  t.is(first.title, 'at the limit', 'nothing forged or out of bounds replaced it')
  t.absent(first.done, 'the change at the limit wins over the checked one')
  t.alike(first.key, idA.key)
  t.is(tasks.get('001700000000001-0a1b2c3d').title, 'tie, later', 'a tie goes to the later change')
  t.alike(tasks.get('001700000000001-0a1b2c3d').key, idB.key)
  t.is(await room.calls.getTask('001700000000002-0a1b2c3d'), null)
})

test('should keep only valid task changes from a peer that runs a modified app', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = await openRoom(t, swarmA, { identity: idA })
  const b = await openRoom(t, swarmB, { invite: await a.room.getInvite(), identity: idB })
  const id = '001700000000000-0a1b2c3d'
  const fields = {
    id,
    title: 'Ship the Linux build',
    owner: '',
    due: '',
    dueAt: 0,
    done: false,
    deleted: false,
    callId: '',
    meetingId: '',
    at: Date.now()
  }
  await a.room.calls.setTasks([fields])
  await waitForTask(b.room, id, (one) => one.title === 'Ship the Linux build')

  const evil = (changes, key = idB.key) => {
    const signed = { ...fields, ...changes, key }
    signed.proof = idB.sign(signable.task(b.room.hex, signed))
    return b.room.base.append(Dispatch.encode('@capy/set-task', signed))
  }
  await evil({ title: 'forged as A', at: fields.at + 10 }, idA.key)
  await evil({ title: 'x'.repeat(5000), at: fields.at + 20 })
  await evil({ deleted: true, at: Date.UTC(5000, 0) })
  await b.room.base.append(b4a.from('garbage'))
  await b.room.calls.setTasks([{ ...fields, done: true, at: fields.at + 30 }])
  await b.room.messages.addMessage('after all that', { at: 1 })

  t.alike(await textsOf(a.room, 1), ['after all that'], "A's room still applies")
  const seen = await waitForTask(a.room, id, (one) => one.done)
  t.is(seen.title, 'Ship the Linux build', 'none of the bad changes took')
  t.absent(seen.deleted)
  t.alike(seen.key, idB.key, "B's honest change did")
  const there = await b.room.calls.getTask(id)
  t.is(there.title, seen.title, 'both peers end with the same task')
  t.is(there.at, seen.at)
})

test('should keep who assigned a task, and an older worker applies the same log the same way', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  const appended = []
  const append = room.base.append.bind(room.base)
  room.base.append = (value) => {
    appended.push(...[value].flat())
    return append(value)
  }
  const task = (fields) => ({
    id: '001700000000000-0a1b2c3d',
    title: 'Ship the beta',
    owner: '',
    due: '',
    dueAt: 0,
    done: false,
    deleted: false,
    callId: '',
    meetingId: '',
    ...fields
  })
  const record = (fields, { identity = idB, assigner = null } = {}) => {
    const signed = { ...task(fields), key: identity.key }
    signed.proof = identity.sign(signable.task(room.hex, signed))
    if (assigner) signed.assignProof = assigner.sign(signable.taskAssigned(room.hex, signed))
    return room.base.append(Dispatch.encode('@capy/set-task', signed))
  }
  const assignedBy = async () => {
    await room.base.update()
    return (await room.calls.getTask(task({}).id)).assignedBy
  }

  await room.calls.setTasks([{ ...task({ owner: 'bea', at: 10 }), assigned: true }])
  t.alike(await assignedBy(), idA.key, 'whoever gave it its owner')
  await record({ owner: 'bea', title: 'Ship the beta today', at: 20 })
  t.alike(
    await assignedBy(),
    idA.key,
    'a change that signs nothing of it, as an older app, keeps it'
  )
  await record({ owner: 'cy', at: 30 }, { assigner: idA })
  t.is(await assignedBy(), null, 'signed by someone else than the change')
  await record({ owner: 'cy', at: 40 }, { assigner: idB })
  t.alike(await assignedBy(), idB.key)
  const old = (await room.calls.getTask(task({}).id)).assignProof
  await room.base.append(
    Dispatch.encode('@capy/set-task', {
      ...task({ owner: 'dan', at: 50 }),
      key: idB.key,
      proof: idB.sign(signable.task(room.hex, { ...task({ owner: 'dan', at: 50 }) })),
      assignProof: old
    })
  )
  t.is(await assignedBy(), null, 'a proof of an earlier change does not move to a later one')
  await record({ owner: '', at: 60 }, { assigner: idB })
  t.is(await assignedBy(), null, 'nobody is assigned nothing')

  const older = new Map()
  for (const buffer of appended) {
    const { name, value } = Dispatch.decode(buffer, { version: 42 })
    if (name !== '@capy/set-task') continue
    t.is(value.assignProof, null, 'an older worker reads none')
    const signer = verify(value.proof, signable.task(room.hex, value))
    if (!isTaskRecord(value) || signer !== b4a.toString(value.key, 'hex')) continue
    if (older.has(value.id) && older.get(value.id).at > value.at) continue
    older.set(value.id, value)
  }
  const strip = ({ assignedBy, assignProof, ...fields }) => fields
  const now = await room.calls.getTask(task({}).id)
  t.is(older.size, 1)
  t.alike(strip(older.get(now.id)), strip(now), 'it took every change this worker took')
})

async function waitForTask(room, id, filter) {
  while (true) {
    const updated = new Promise((resolve) => room.once('update', resolve))
    const task = await room.calls.getTask(id)
    if (task && filter(task)) return task
    await updated
  }
}

test('should keep the voices a person names in a call, signed apart, in place of the lines they cover', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  const callId = '001700000000000-0a1b2c3d'

  await room.calls.addSegment({
    callId,
    startMs: 0,
    endMs: 900,
    text: 'live, all as me',
    lang: 'en'
  })
  await room.base.update()
  t.alike(
    (await room.calls.getSegments(callId)).map((segment) => segment.text),
    ['live, all as me']
  )

  await room.calls.addVoices([
    { callId, startMs: 10, endMs: 400, text: 'Hello all', lang: 'en', voice: 1, name: null },
    { callId, startMs: 500, endMs: 900, text: 'Hi', lang: 'en', voice: 2, name: 'Ana' }
  ])
  const unsigned = { callId, key: idA.key, startMs: 950, endMs: 990, text: 'odd', lang: '' }
  unsigned.proof = idA.sign(signable.segment(room.hex, unsigned))
  Object.assign(unsigned, { voice: 3, name: 'Bruno', voiceProof: idB.sign(b4a.from('x')) })
  await room.base.append(Dispatch.encode('@capy/add-segment', unsigned))
  await room.base.update()

  const said = await room.calls.getSegments(callId)
  t.alike(
    said.map(({ text, voice, name }) => [text, voice, name]),
    [
      ['Hello all', 1, null],
      ['Hi', 2, 'Ana'],
      ['odd', 0, null]
    ],
    'the named voices stand for the plain line they cover, and a voice nobody signed stays a plain line'
  )
  const renamed = { callId, key: idA.key, startMs: 1000, endMs: 1100, text: 'renamed', lang: '' }
  renamed.proof = idA.sign(signable.segment(room.hex, renamed))
  Object.assign(renamed, { voice: 2, name: 'Ana' })
  renamed.voiceProof = idA.sign(signable.segmentVoice(room.hex, renamed))
  renamed.name = 'Bruno'
  const theirs = { callId, key: idA.key, startMs: 1200, endMs: 1300, text: 'theirs', lang: '' }
  theirs.proof = idA.sign(signable.segment(room.hex, theirs))
  Object.assign(theirs, { voice: 3, name: 'Carla' })
  theirs.voiceProof = idB.sign(signable.segmentVoice(room.hex, theirs))
  await room.base.append(Dispatch.encode('@capy/add-segment', renamed))
  await room.base.append(Dispatch.encode('@capy/add-segment', theirs))
  await room.base.update()
  t.alike(
    (await room.calls.getSegments(callId))
      .filter((segment) => segment.startMs >= 1000)
      .map(({ text, voice, name }) => [text, voice, name]),
    [
      ['renamed', 0, null],
      ['theirs', 0, null]
    ],
    'a name changed after signing, or a voice signed by someone else, stays a plain line'
  )
  const other = { callId, key: idA.key, startMs: 2000, endMs: 2100, text: 'old app', lang: '' }
  other.proof = idA.sign(signable.segment(room.hex, other))
  await room.base.append(Dispatch.encode('@capy/add-segment', other))
  await room.base.update()
  t.is(
    (await room.calls.getSegments(callId)).at(-1).text,
    'old app',
    'a plain line no voice covers stays: nothing said is lost'
  )
})

test('should drop a correction, a question, a mark or a vote that the room may not keep', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const idA = await newIdentity()
  const { room } = await openRoom(t, swarm, { identity: idA })
  const callId = '001700000000000-0a1b2c3d'
  const kept = []
  const apply = (route, kind, fields, rows) => {
    const view = {
      get: (name, key) =>
        Promise.resolve((name === '@capy/counters' ? rows[key.name] : rows[name]) || null),
      findOne: (name) => Promise.resolve(rows[name] || null),
      find: () => ({ async *[Symbol.asyncIterator]() {} }),
      insert: (name) => Promise.resolve(kept.push(name))
    }
    const record = room.meetings._sign(fields, kind)
    return room.router.dispatch(Dispatch.encode(route, record), {
      view,
      base: null,
      from: room.base.local.key
    })
  }
  const secure = { '@capy/room-settings': { capacity: 2 } }
  const muted = { '@capy/mutes': { muted: true } }
  const newer = { at: 5, key: idA.key }
  const full = (kind) => ({ ['person/' + kind + '/' + idA.hex]: { count: PER_PERSON[kind] } })

  const line = { '@capy/segments': { callId, startMs: 0, key: idA.key } }
  const edit = { callId, speaker: idA.key, startMs: 0, text: 'Hello.', at: 1 }
  for (const rows of [
    secure,
    muted,
    { ...line, '@capy/segment-edits': newer },
    { ...line, ...full('lineEdits') }
  ]) {
    await apply('@capy/set-segment-edit', 'segmentEdit', edit, rows)
  }
  const name = { callId, speaker: idA.key, voice: 2, name: 'Rui', at: 1 }
  for (const rows of [secure, muted, { '@capy/speaker-names': newer }, full('speakerNames')]) {
    await apply('@capy/set-speaker-name', 'speakerName', name, rows)
  }
  const term = { term: 'QVAC', deleted: false, at: 1 }
  for (const rows of [
    secure,
    muted,
    { '@capy/glossary': newer },
    { glossary: { count: COUNT.glossaryTerms } },
    full('glossary')
  ]) {
    await apply('@capy/set-glossary-term', 'glossaryTerm', term, rows)
  }

  const id = qa.newQuestionId()
  const question = { callId, id, momentMs: 0, text: 'Why?', anon: false }
  await apply('@capy/set-call-question', 'callQuestion', question, secure)
  const asked = { '@capy/call-questions': { ...question, key: idA.key } }
  const mark = { ...qa.UNMARKED, callId, id, at: 1 }
  for (const rows of [{}, { ...asked, ...muted }, asked]) {
    await apply('@capy/set-question-mark', 'questionMark', mark, rows)
  }
  const vote = { callId, id, up: false, at: 1 }
  for (const rows of [{}, { ...asked, '@capy/question-votes': newer }]) {
    await apply('@capy/set-question-vote', 'questionVote', vote, rows)
  }
  t.alike(kept, [], 'secure, muted, older, past a limit, of no question or no withdrawal')
})
