const test = require('brittle')
const { createSwarms, newIdentity, next } = require('./helpers')
const { openAccount, twoPeople, notesWhen, until } = require('./helpers/account')
const b4a = require('b4a')
const AccountHistory = require('../workers/lib/account-history')
const { speakingOf } = require('../workers/lib/notes')

test('should give a call one id, and keep what each said and when each was in it', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)

  const started = next(a, 'call', (id, people, callId) => id === roomA && callId !== null)
  const seen = next(b, 'call', (id, people, callId) => id === roomB && callId !== null)
  a.calls.joinCall(roomA)
  const [, , callId, callMs] = await started
  t.ok(/^\d{15}-[0-9a-f]{8}$/.test(callId), 'a call id, shaped like a message id')
  t.ok(callMs >= 0 && callMs < 1000, 'that began just now')
  const [, , seenId, seenMs] = await seen
  t.is(seenId, callId, 'B sees the call A is in, with its id, before joining it')
  t.ok(seenMs >= 0)

  await new Promise((resolve) => setTimeout(resolve, 300))
  const joined = next(b, 'call', (id, people) => id === roomB && people.some((p) => p.me))
  b.calls.joinCall(roomB)
  const [, , joinedId, joinedMs] = await joined
  t.is(joinedId, callId, 'B joins the same call')
  t.ok(joinedMs >= 250, 'and counts time from when A began it')

  await a.tasks.addSegment(roomA, {
    callId,
    startMs: 0,
    endMs: 1500,
    text: 'Morning! Can you hear me?',
    lang: 'en'
  })
  await b.tasks.addSegment(roomB, {
    callId,
    startMs: 2000,
    endMs: 4000,
    text: 'Loud and clear',
    lang: 'en'
  })
  const elsewhere = { callId: '001700000000000-0a1b2c3d', startMs: 0, endMs: 1, text: '' }
  await t.exception(b.tasks.addSegment(roomB, elsewhere), /Not a call you were in/)
  await t.exception(b.tasks.addSegment(roomB, { callId, startMs: 5, endMs: 1, text: '' }), /times/)

  const during = await notesWhen(a, roomA, callId, (notes) => notes.segments.length === 2)
  t.is(during.endedAt, null, 'still going')
  t.is((await a.history.getCalls(roomA))[0].endedAt, null)

  const listed = next(a, 'calls', (id, calls) => {
    return id === roomA && calls[0]?.people.length === 2 && calls[0].endedAt !== null
  })
  await b.calls.leaveCall(roomB)
  const late = { callId, startMs: 4500, endMs: 5000, text: 'bye', lang: 'en' }
  await b.tasks.addSegment(roomB, late)
  await a.calls.leaveCall(roomA)
  const [, calls] = await listed
  t.alike(
    calls.map(({ id, people, minutes }) => ({ id, people: people.sort(), minutes })),
    [{ id: callId, people: [idA.hex, idB.hex].sort(), minutes: null }]
  )
  t.ok(calls[0].startedAt === Number(callId.slice(0, 15)), 'it began when its id says')

  const notes = await notesWhen(
    a,
    roomA,
    callId,
    (n) => n.segments.length === 3 && n.people.length === 2
  )
  t.alike(
    notes.segments.map(({ key, text }) => [key, text]),
    [
      [idA.hex, 'Morning! Can you hear me?'],
      [idB.hex, 'Loud and clear'],
      [idB.hex, 'bye']
    ],
    "both people's segments, by start"
  )
  const bWas = notes.people.find((person) => person.key === idB.hex)
  t.ok(bWas.joinedMs >= 250 && bWas.leftMs > bWas.joinedMs, 'when B was in, on the call clock')
  t.ok(notes.endedAt >= notes.startedAt, 'it ended')
  t.is(notes.insights.people.length, 2)
  t.is(notes.insights.people.find((p) => p.key === idA.hex).questions, 1)
  t.is(notes.minutes, null)

  const written = next(a, 'calls', (id, list) => id === roomA && list[0]?.minutes !== null)
  await b.tasks.setMinutes(roomB, {
    callId,
    minutes: { title: 'Standup' },
    model: 'QWEN3_1_7B_INST_Q4'
  })
  const [, withMinutes] = await written
  t.alike(withMinutes[0].minutes, { title: 'Standup' })
  const read = await notesWhen(a, roomA, callId, (n) => n.minutes !== null)
  t.alike(
    { title: read.minutes.title, by: read.minutes.by, model: read.minutes.model },
    { title: 'Standup', by: idB.hex, model: 'QWEN3_1_7B_INST_Q4' }
  )
  t.ok(read.minutes.at > 0)

  await t.exception(a.history.getNotes(roomA, 'nope'), /call id/)
  await t.exception(b.tasks.setMinutes(roomB, { callId, minutes: [] }), /must be an object/)

  const moments = await a.history.getMoments(roomA, callId, {
    decisions: ['Loud and clear', 'Hire a designer'],
    actionItems: [{ task: 'Bye' }, { task: 'Can you hear me' }],
    openQuestions: ['Can you hear me?']
  })
  t.alike(moments, {
    decisions: [{ key: idB.hex, startMs: 2000 }, null],
    actionItems: [{ key: idB.hex, startMs: 4500 }, null],
    openQuestions: [{ key: idA.hex, startMs: 0 }],
    topics: []
  })
  await t.exception(a.history.getMoments(roomA, 'nope', {}), /call id/)
})

test('should go with the smaller id when two people start a call at once', async (t) => {
  const { a, b, roomA, roomB } = await twoPeople(t)
  await new Promise((resolve) => setTimeout(resolve, 200))
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  const ids = [a._live.get(roomA).call.id, b._live.get(roomB).call.id]
  t.not(ids[0], ids[1], 'two ids at first')
  const smaller = ids.sort()[0]
  const settled = (account, roomId) =>
    next(account, 'call', (id, people, callId) => id === roomId && callId === smaller)
  await Promise.all([
    a._live.get(roomA).call.id === smaller ? null : settled(a, roomA),
    b._live.get(roomB).call.id === smaller ? null : settled(b, roomB)
  ])
  t.is(a._live.get(roomA).call.id, smaller)
  t.is(b._live.get(roomB).call.id, smaller)
  const switcher = a._live.get(roomA).calls.size === 2 ? a : b
  t.is(switcher._live.get(switcher === a ? roomA : roomB).calls.size, 2, 'it may add to both')
})

test('should take the earliest start among the people in a call, and skip old apps', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm, { identity: await newIdentity() })
  const id = await account.roomList.addRoom('Design', { at: 1 })
  const presence = account._live.get(id).presence
  const now = Date.now()
  const callId = '001700000000000-0a1b2c3d'
  Object.defineProperty(presence, 'call', {
    get: () =>
      new Map([
        [
          'old',
          { since: now - 1000, speaking: false, video: false, callId: null, start: now - 1000 }
        ],
        ['p1', { since: now - 500, speaking: false, video: false, callId, start: now - 3000 }],
        ['p2', { since: now - 400, speaking: false, video: false, callId, start: now - 4000 }]
      ])
  })
  const announced = next(account, 'call', (room, people, joined) => joined === callId)
  account.calls.joinCall(id)
  const [, , joinedId, callMs] = await announced
  t.is(joinedId, callId)
  t.ok(callMs >= 4000 && callMs < 4500, 'the call began 4 s ago, as the earliest saw it')
})

test('should list minutes without a title with an empty one', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm, { identity: await newIdentity() })
  const id = await account.roomList.addRoom('Design', { at: 1 })
  const callId = '001700000000000-0a1b2c3d'
  const listed = next(account, 'calls', (room, calls) => room === id && calls.length === 1)
  await account.tasks.setMinutes(id, { callId, minutes: { summary: 'Short and sweet' } })
  const [, [call]] = await listed
  t.alike(
    { id: call.id, people: call.people, segments: call.segments, minutes: call.minutes },
    { id: callId, people: [], segments: 0, minutes: { title: '' } }
  )
  t.is(call.endedAt, call.startedAt, 'nothing says how long it lasted')
})

test("should share a call's canvas live, keep it in the room, and push it to who watches", async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  const started = next(a, 'call', (id, people, callId) => id === roomA && callId !== null)
  a.calls.joinCall(roomA)
  const [, , boardId] = await started
  const joined = next(a, 'call', (id, people) => id === roomA && people.length === 2)
  b.calls.joinCall(roomB)
  await joined

  const svc = { id: 'svc', data: { type: 'component', kind: 'service', x: 0, y: 0 }, at: 10 }
  const live = next(b, 'canvas-live', (id, message) => id === roomB && message.ops)
  const sending = setInterval(() => a.boards.sendCanvas(roomA, { boardId, ops: [svc] }), 100)
  const [, message] = await live
  clearInterval(sending)
  t.is(message.from, idA.hex)
  t.alike(message.ops, [{ ...svc, deleted: false }], 'B gets the edit as it happens')

  b.boards.watchCanvas(roomB, boardId)
  b.boards.watchCanvas(roomB, boardId)
  const kept = next(b, 'canvas', (id, board, elements) => id === roomB && elements.length === 1)
  await a.boards.saveCanvas(roomA, { boardId, elements: [svc] })
  const [, keptBoard, elements] = await kept
  t.is(keptBoard, boardId)
  t.alike(elements, [{ ...svc, deleted: false, by: idA.hex }], 'and once it settles, from the room')
  t.alike(await b.boards.getCanvas(roomB, boardId), elements)
  b.boards.unwatchCanvas(roomB, boardId)

  t.exception(() => a.boards.sendCanvas(roomA, { boardId: 'x', cursor: null }), /call id/)
  await t.exception(a.boards.saveCanvas(roomA, { boardId: 'x', elements: [svc] }), /call id/)
  await t.exception(a.boards.saveCanvas(roomA, { boardId, elements: [] }), /1 to 200/)
  await t.exception(a.boards.getCanvas(roomA, 'x'), /call id/)
  t.exception(() => a.boards.watchCanvas(roomA, 'x'), /call id/)

  const many = Array.from({ length: 201 }, (_, i) => ({ ...svc, id: 'e' + i }))
  const saved = await a.boards.saveBoard(roomA, {
    name: 'Design',
    template: 'design',
    elements: many
  })
  t.not(saved, boardId)
  t.alike(
    (await a.boards.getBoards(roomA)).map(({ id, name, count }) => ({ id, name, count })),
    [{ id: saved, name: 'Design', count: 201 }]
  )
  t.is((await a.boards.getCanvas(roomA, saved)).length, 201, 'every element, in batches')
  let seen = []
  while (seen.length === 0) {
    seen = await b.boards.getBoards(roomB)
    if (seen.length === 0) await new Promise((resolve) => setTimeout(resolve, 50))
  }
  t.is(seen[0].by, idA.hex)
  await t.exception(b.boards.removeBoard(roomB, saved), /whoever saved/)
  await a.boards.removeBoard(roomA, saved)
  t.alike(await a.boards.getBoards(roomA), [], 'out of the library')
  await t.exception(a.boards.removeBoard(roomA, saved), /isn’t in the library/)
  await t.exception(a.boards.saveBoard(roomA, { name: '', elements: [svc] }), /name/)

  const [other] = await createSwarms(t, 1)
  const { account: anonymous } = await openAccount(t, other)
  const room = await anonymous.roomList.addRoom('Design', { at: 1 })
  await t.exception(
    anonymous.boards.saveCanvas(room, { boardId, elements: [svc] }),
    /needs an identity/
  )
  await t.exception(
    anonymous.boards.saveBoard(room, { name: 'x', elements: [svc] }),
    /needs an identity/
  )
  await t.exception(anonymous.boards.removeBoard(room, saved), /isn’t in the library/)
})

test('should lock a call’s board for everyone, and drop live changes to it from who may not (D73)', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const boardId = '001700000000000-0a1b2c3d'
  t.is(await a.boards.getCanvasLock(roomA, boardId), null, 'not locked')

  a.boards.watchCanvas(roomA, boardId)
  const pushed = next(a, 'canvas', (id, board, elements, lock) => id === roomA && lock !== null)
  await a.boards.lockCanvas(roomA, { boardId, locked: true })
  const [, , , lock] = await pushed
  t.alike(lock, { by: idA.hex, at: lock.at, may: true }, 'locked by A, who may unlock it')
  await a.boards.lockCanvas(roomA, { boardId, locked: true })
  a.boards.unwatchCanvas(roomA, boardId)

  let seen = null
  while (seen === null) {
    seen = await b.boards.getCanvasLock(roomB, boardId)
    if (seen === null) await new Promise((resolve) => setTimeout(resolve, 50))
  }
  t.alike(seen, { by: idA.hex, at: lock.at, may: false })
  await t.exception(b.boards.lockCanvas(roomB, { boardId, locked: false }), /Only whoever locked/)
  await b.boards.lockCanvas(roomB, { boardId, locked: true })

  const heard = []
  a.on('canvas-live', (id, message) =>
    heard.push(message.from + (message.ops ? ':ops' : ':cursor'))
  )
  const presence = a._live.get(roomA).presence
  const ops = [{ id: 'svc', data: { type: 'sticky' }, at: 5, deleted: false }]
  presence.emit('canvas', { from: idB.hex, boardId, ops })
  presence.emit('canvas', { from: idB.hex, boardId, cursor: null })
  presence.emit('canvas', { from: idA.hex, boardId, ops })
  presence.emit('canvas', { from: idB.hex, boardId: '001700000099999-ffffffff', ops })
  for (let i = 0; i < 50 && heard.length < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  await new Promise((resolve) => setTimeout(resolve, 100))
  t.alike(heard.sort(), [idA.hex + ':ops', idB.hex + ':cursor', idB.hex + ':ops'].sort())

  await a.boards.lockCanvas(roomA, { boardId, locked: false })
  t.is(await a.boards.getCanvasLock(roomA, boardId), null)
  await a.boards.lockCanvas(roomA, { boardId, locked: false })

  await t.exception(a.boards.lockCanvas(roomA, { boardId: 'x', locked: true }), /call id/)
  await t.exception(a.boards.lockCanvas(roomA, { boardId, locked: 'yes' }), /true or false/)
  await t.exception(a.boards.lockCanvas(roomA), /call id/)
  await t.exception(a.boards.getCanvasLock(roomA, 'x'), /call id/)
  const [other] = await createSwarms(t, 1)
  const { account: anonymous } = await openAccount(t, other)
  const room = await anonymous.roomList.addRoom('Design', { at: 1 })
  await t.exception(
    anonymous.boards.lockCanvas(room, { boardId, locked: true }),
    /needs an identity/
  )
})

test("should share a call's notes: typing live, blocks kept in the room, a checkbox a task (11.7)", async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const started = next(a, 'call', (id, people, callId) => id === roomA && callId !== null)
  a.calls.joinCall(roomA)
  const [, , callId] = await started
  const joined = next(a, 'call', (id, people) => id === roomA && people.length === 2)
  b.calls.joinCall(roomB)
  await joined

  const typing = next(b, 'note-live', (id, message) => id === roomB && message.note)
  const sending = setInterval(
    () => a.boards.sendNote(roomA, { callId, note: { id: 'b1', text: 'Ship the thi' } }),
    100
  )
  const [, live] = await typing
  clearInterval(sending)
  t.is(live.from, idA.hex)
  t.alike(live.note, { id: 'b1', text: 'Ship the thi' })
  t.is(live.boardId, callId)

  b.boards.watchNote(roomB, callId)
  b.boards.watchNote(roomB, callId)
  const kept = next(b, 'note', (id, call, blocks) => id === roomB && blocks.length === 2)
  const check = { id: 'b1', kind: 'check', text: 'Ship the thing @victor', pos: 'i' }
  await a.boards.saveNote(roomA, {
    callId,
    ops: [check, { id: 'b2', kind: 'heading', text: 'Notes', pos: 'a' }]
  })
  const [, , blocks] = await kept
  t.alike(
    blocks.map((block) => [block.id, block.kind, block.by, block.base]),
    [
      ['b2', 'heading', idA.hex, 0],
      ['b1', 'check', idA.hex, 0]
    ],
    'in order, attributed to the editor'
  )
  t.alike(await b.boards.getNote(roomB, callId), blocks)

  const seen = blocks[1]
  await b.boards.saveNote(roomB, { callId, ops: [{ ...check, text: 'Ship it', base: seen.at }] })
  await until(async () => (await a.boards.getNote(roomA, callId))[1].by === idB.hex)
  t.is((await a.boards.getNote(roomA, callId))[1].text, 'Ship it')

  await a.boards.saveNote(roomA, {
    callId,
    ops: [
      {
        ...check,
        text: 'Ship it',
        owner: idB.hex,
        base: (await a.boards.getNote(roomA, callId))[1].at
      }
    ]
  })
  const taskId = await a.boards.noteTask(roomA, { callId, id: 'b1' })
  t.is(await a.boards.noteTask(roomA, { callId, id: 'b1' }), taskId, 'once')
  const [task] = await a.tasks.getTasks(roomA)
  t.alike(
    { id: task.id, title: task.title, owner: task.owner, callId: task.callId, done: task.done },
    { id: taskId, title: 'Ship it', owner: idB.hex, callId, done: false }
  )
  t.is((await a.boards.getNote(roomA, callId))[1].task, taskId, 'and the block says so')
  await t.exception(a.boards.noteTask(roomA, { callId, id: 'b2' }), /Only a checkbox/)
  await t.exception(a.boards.noteTask(roomA, { callId, id: 'nope' }), /Only a checkbox/)
  await t.exception(a.boards.noteTask(roomA, { callId: 'x', id: 'b1' }), /call id/)
  b.boards.unwatchNote(roomB, callId)

  const lines = Array.from({ length: 50 }, (_, n) => ({
    id: 'l' + n,
    kind: 'text',
    text: 'x',
    pos: 'm' + String(n).padStart(2, '0')
  }))
  for (let i = 0; i < 3; i++) {
    await a.boards.saveNote(roomA, {
      callId,
      ops: lines.map((line) => ({ ...line, id: line.id + i }))
    })
  }
  await t.exception(
    a.boards.saveNote(roomA, {
      callId,
      ops: lines.map((line) => ({ ...line, id: line.id + 'z' }))
    }),
    /up to 200 lines/
  )
  const kept2 = (await a.boards.getNote(roomA, callId)).filter((block) => block.id.startsWith('l'))
  await a.boards.saveNote(roomA, {
    callId,
    ops: kept2.slice(0, 50).map((block) => ({ ...block, deleted: true, text: '', base: block.at }))
  })
  await a.boards.saveNote(roomA, {
    callId,
    ops: lines.map((line) => ({ ...line, id: line.id + 'z' }))
  })
  t.is(
    (await a.boards.getNote(roomA, callId)).filter((block) => !block.deleted).length,
    152,
    'removed lines make room'
  )
  const full = a.rooms.get(roomA).calls
  const count = full.countNoteEdits
  full.countNoteEdits = () => Promise.resolve(5000)
  await t.exception(a.boards.saveNote(roomA, { callId, ops: [check] }), /as many changes/)
  full.countNoteEdits = count
  await t.exception(a.boards.saveNote(roomA, { callId: 'x', ops: [check] }), /call id/)
  await t.exception(a.boards.saveNote(roomA, { callId, ops: [] }), /1 to 50/)
  await t.exception(a.boards.getNote(roomA, 'x'), /call id/)
  t.exception(() => a.boards.watchNote(roomA, 'x'), /call id/)
  t.exception(() => a.boards.sendNote(roomA, { callId: 'x', note: null }), /call id/)

  const [other] = await createSwarms(t, 1)
  const { account: anonymous } = await openAccount(t, other)
  const room = await anonymous.roomList.addRoom('Design', { at: 1 })
  await t.exception(anonymous.boards.saveNote(room, { callId, ops: [check] }), /need an identity/)
  await t.exception(anonymous.boards.noteTask(room, { callId, id: 'b1' }), /need an identity/)
})

test('should read a call that is no meeting’s, its marks and notes with nothing missing (12.7)', async (t) => {
  const { a, roomA } = await twoPeople(t)
  const started = next(a, 'call', (id, people, callId) => id === roomA && callId !== null)
  a.calls.joinCall(roomA)
  const [, , callId] = await started
  await a._live.get(roomA).call.linking
  await new Promise((resolve) => setTimeout(resolve, 400))

  for (const text of ['one', 'two', 'three', 'four']) {
    await a.tasks.markDecision(roomA, { text, momentMs: 100 })
  }
  const marked = await a.tasks.markTask(roomA, { title: 'Plain', momentMs: 100 })
  t.is((await a.tasks.getTasks(roomA)).find((task) => task.id === marked).meetingId, '')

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

test('should name the voices a computer heard in a call once, at free moments, and show them in the notes', async (t) => {
  const { a, idA, roomA } = await twoPeople(t)
  const started = next(a, 'call', (id, people, callId) => id === roomA && callId !== null)
  a.calls.joinCall(roomA)
  const [, , callId] = await started
  await a.tasks.addSegment(roomA, { callId, startMs: 0, endMs: 3000, text: 'Hi both', lang: 'en' })
  const early = [{ callId, startMs: 0, endMs: 1000, text: 'Hi both', lang: 'en', voice: 1 }]
  await t.exception(a.tasks.addVoices(roomA, { callId, segments: early }), /once the call is over/)
  await a.calls.leaveCall(roomA)

  const voices = [
    { callId, startMs: 0, endMs: 1000, text: 'Hi both', lang: 'en', voice: 1 },
    { callId, startMs: 1200, endMs: 3000, text: 'Hello', lang: 'en', voice: 2, name: ' Ana\n' }
  ]
  await t.exception(
    a.tasks.addVoices(roomA, { callId, segments: [{ ...voices[0], voice: 9 }] }),
    /voice must be 1 to 8/
  )
  await t.exception(
    a.tasks.addVoices(roomA, { callId: '001700000000000-0a1b2c3d', segments: voices }),
    /Not a call you were in/
  )
  await a.tasks.addVoices(roomA, { callId, segments: voices })
  const notes = await notesWhen(a, roomA, callId, (n) => n.segments.some((s) => s.voice))
  t.alike(
    notes.segments.map(({ key, startMs, text, voice, name }) => [key, startMs, text, voice, name]),
    [
      [idA.hex, 1, 'Hi both', 1, null],
      [idA.hex, 1200, 'Hello', 2, 'Ana']
    ],
    'the line at a taken moment moves on by a millisecond, and the name is cleaned'
  )
  t.alike(
    notes.you,
    speakingOf([{ text: 'Hi both', startMs: 1, endMs: 1000, lang: 'en' }]),
    'only the voice left unnamed counts as what you said'
  )
  await a.tasks.addVoices(roomA, {
    callId,
    segments: [{ ...voices[1], name: 'Someone else' }]
  })
  const again = await notesWhen(a, roomA, callId, (n) => n.segments.length === 2)
  t.alike(
    again.segments.map((segment) => segment.name),
    [null, 'Ana'],
    'saving again, after a lost answer, keeps the first names'
  )
})

test('should leave out of the marks an answer whose question is gone or whose author is blocked', async (t) => {
  const blocked = b4a.alloc(32, 2)
  const questions = new Map([
    ['q1', { text: 'Anyone?', anon: true, key: b4a.alloc(32, 1) }],
    ['q3', { text: 'Blocked?', anon: false, key: blocked }]
  ])
  const answered = (id, answeredMs) => ({ id, answered: true, answeredMs, hidden: false })
  const room = {
    calls: {
      getDecisions: () => Promise.resolve([]),
      getTasks: () => Promise.resolve([]),
      getQuestionMarks: () =>
        Promise.resolve([answered('q1', 300), answered('q2', 200), answered('q3', 100)]),
      getQuestion: (callId, id) => Promise.resolve(questions.get(id) || null)
    }
  }
  const history = new AccountHistory({
    contactBook: { _blocked: () => new Set([b4a.toString(blocked, 'hex')]) }
  })
  t.alike(await history._marksOf(room, '001700000000000-0a1b2c3d'), [
    { kind: 'question', id: 'q1', momentMs: 300, text: 'Anyone?', by: '' }
  ])
})
