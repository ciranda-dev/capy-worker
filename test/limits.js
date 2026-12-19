// A limit on everything a person types or sends, and on every record a device signs,
// from one table (workers/lib/limits.js). These tests hold each row of it:
// the worker's check before it signs, and every device's apply (or read) check, at the limit and one
// past it; a record type or a field that comes without a limit; the counts per person that are new
// in 1.0.12; names without what turns them around; a sealed message longer than a message can be.
// The window's side of each row is the app's test/limits.js.
const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const BlindPairing = require('blind-pairing')
const idEnc = require('hypercore-id-encoding')
const Room = require('../workers/lib/room')
const RoomGuard = require('../workers/lib/room-guard')
const Account = require('../workers/lib/account')
const Dispatch = require('../spec/dispatch')
const limits = require('../workers/lib/limits')
const rules = require('../workers/lib/rules')
const { record, fragmentId } = require('../workers/lib/checks')
const trust = require('../workers/lib/trust')
const actions = require('../workers/lib/actions')
const files = require('../workers/lib/files')
const poll = require('../workers/lib/poll')
const tasks = require('../workers/lib/tasks')
const decisions = require('../workers/lib/decisions')
const library = require('../workers/lib/library')
const roomfiles = require('../workers/lib/roomfiles')
const breakout = require('../workers/lib/breakout')
const deck = require('../workers/lib/deck')
const Feedback = require('../workers/lib/feedback')
const { signable } = require('../workers/lib/identity')
const { createSwarms, newIdentity, webp } = require('./helpers')

const { TEXT, COUNT, BYTES, PER_PERSON, PER_MEETING, PER_CLIP, RECORDS } = limits
const SPEC = path.join(__dirname, '..', 'spec')
// Written by their code points: a source file never holds one as it is (Trojan Source)
const RLO = String.fromCharCode(0x202e) // right-to-left override
const LRI = String.fromCharCode(0x2066) // left-to-right isolate
const RLM = String.fromCharCode(0x200f) // right-to-left mark
const C1 = String.fromCharCode(0x85) // a C1 control (next line)
const ZWJ = String.fromCharCode(0x200d) // a joiner, which emoji need: it stays
const KEY = b4a.alloc(32, 7)
const HEX = 'ab'.repeat(32)
const CALL = '001760000000000-0a1b2c3d'
const a = (n) => 'a'.repeat(n)

// ---- The table itself

test('every record a device writes names its limits, field by field (16w)', (t) => {
  const schema = JSON.parse(fs.readFileSync(path.join(SPEC, 'schema', 'schema.json'))).schema
  const routes = JSON.parse(fs.readFileSync(path.join(SPEC, 'dispatch', 'dispatch.json'))).schema
  const structs = new Map(schema.map((s) => ['@' + s.namespace + '/' + s.name, s]))
  const SHAPES = ['key', 'id', 'time', 'flag', 'enum', 'proof', 'apply', 'block']
  const HOW_MANY = ['one per key', 'once', 'creator', 'account', 'chat']
  const named = (bound) => {
    const [group, name] = String(bound).split('.')
    return name !== undefined && limits[group]?.[name] !== undefined
  }
  let missing = 0
  for (const route of routes) {
    const entry = RECORDS[route.name]
    if (!entry) {
      missing++
      t.fail(route.name + ' is a record with no limits in limits.RECORDS')
      continue
    }
    const fields = structs.get(route.requestType).fields.map((field) => field.name)
    for (const field of fields) {
      const bound = entry.fields[field]
      if (bound === undefined) {
        missing++
        t.fail(`${route.name}'s ${field} has no limit in limits.RECORDS`)
      } else if (!SHAPES.includes(bound) && !named(bound)) {
        missing++
        t.fail(`${route.name}'s ${field} names ${bound}, which is no limit`)
      }
    }
    for (const field of Object.keys(entry.fields)) {
      if (!fields.includes(field)) t.fail(`${route.name} has no field ${field}`)
    }
    if (!HOW_MANY.includes(entry.count) && !named(entry.count)) {
      missing++
      t.fail(route.name + ' says nothing of how many of it there may be')
    }
  }
  t.is(missing, 0, `${routes.length} records, every field bounded and every count said`)
  t.alike(
    Object.keys(RECORDS).sort(),
    routes.map((route) => route.name).sort(),
    'and no entry for a record that is none'
  )
})

test('the table counts in the unit apply counts in, never cutting (16w)', (t) => {
  const { lengthOf, measure, fits } = limits
  t.is(lengthOf('abc'), 3)
  t.is(lengthOf('😀'), 2, 'an emoji is 2 UTF-16 units')
  t.is(lengthOf('😀', 'points'), 1, 'and one code point')
  t.is(lengthOf('a' + String.fromCharCode(0xd83d), 'points'), 2, 'a lone surrogate counts once')
  t.is(lengthOf(String.fromCharCode(0xd83d) + 'b', 'points'), 2, 'one before a letter too')
  t.is(lengthOf(5), 0, 'what is no text is nothing')
  t.alike(measure('abc', { max: 5 }), { left: 2, over: 0 })
  t.alike(measure('abcdefg', { max: 5 }), { left: 0, over: 2 })
  t.alike(measure(null, { max: 5 }), { left: 5, over: 0 })
  // a nickname: 24 code points and 64 units, whichever is used up first
  const family = '👨' + ZWJ + '👩' + ZWJ + '👧' + ZWJ + '👦' // 7 code points, 11 units
  t.alike(measure(family.repeat(3), TEXT.nickname), { left: 3, over: 0 })
  t.alike(measure(family.repeat(6), TEXT.nickname), { left: 0, over: 18 })
  t.alike(measure('😀'.repeat(33), { max: 40, count: 'points', units: 64 }), { left: 0, over: 2 })
  t.ok(fits(a(4096), TEXT.message))
  t.absent(fits(a(4097), TEXT.message))
  t.absent(fits(' ', TEXT.message), 'at least one character once trimmed')
  t.absent(fits(5, TEXT.message))
  t.absent(fits('a\nb', TEXT.roomName), 'one line')
  t.ok(fits('a\nb', TEXT.checkin), 'a line break where lines are taken')
  t.absent(fits('a\tb', TEXT.checkin), 'but no other control')
  t.absent(fits('1\n2\n3\n4\n5\n6\n7\n8\n9', TEXT.checkin), 'and no more lines than it says')
})

test('a name keeps what people chose, without what turns it around (16w)', (t) => {
  const { cleanName, shownName, hasUnseen } = limits
  t.is(cleanName('An' + RLO + 'a'), 'Ana', 'an override')
  t.is(cleanName(LRI + 'Bo' + RLM), 'Bo', 'an isolate and a mark')
  t.is(cleanName('Ca' + C1 + 'rla\u0007'), 'Carla', 'C0 and C1 controls')
  t.is(cleanName('  Dee  '), 'Dee', 'trimmed')
  t.is(cleanName('Ana\tLu\n'), 'Ana Lu', 'a tab is a space: two words stay two')
  const family = '👨' + ZWJ + '👩' + ZWJ + '👧'
  t.is(cleanName('Eve ' + family), 'Eve ' + family, 'a joiner stays: emoji need it')
  t.is(cleanName('سارة'), 'سارة', 'Arabic as typed')
  t.is(cleanName(5), '')
  t.is(limits.unmarked(' Gu' + RLO + 'y' + C1 + ' '), 'Guy', 'what a room’s name signs without')
  t.is(limits.unmarked('two\nlines'), 'two\nlines', 'a line break stays, for apply to refuse')
  t.is(limits.unmarked(5), 5, 'what is no text stays what it is')
  t.is(shownName(RLO + RLO), '…', 'a name of nothing else shows something')
  t.is(shownName('Fay'), 'Fay')
  t.ok(hasUnseen('a' + RLO))
  t.absent(hasUnseen('a'))
  t.absent(hasUnseen(null))
})

// ---- Each row: the worker's check before it signs, and apply's (or every reader's) check

test('profile: nickname, status and photo (16w)', (t) => {
  const { nickProblem, isValidStatus } = rules
  t.is(nickProblem(a(24)), null)
  t.is(nickProblem(a(25)), 'long')
  t.is(nickProblem('ab'), 'short')
  t.is(nickProblem('😀'.repeat(24)), null, 'counted in code points: 24 emoji')
  t.is(nickProblem('ab' + RLO + RLM), 'short', 'counted without what a name never keeps')
  t.is(nickProblem(RLO.repeat(5)), 'short')
  t.ok(isValidStatus(a(TEXT.status.max)))
  t.absent(isValidStatus(a(TEXT.status.max + 1)))
  const profile = (fields) => ({
    key: KEY,
    name: 'Ana',
    look: 0,
    status: '',
    at: 1,
    photo: null,
    ...fields
  })
  t.ok(record.profile(profile()) && trust.isProfileRecord(profile()), 'apply takes a profile')
  t.absent(trust.isProfileRecord(profile({ name: a(25) })), 'not a longer name')
  t.absent(trust.isProfileRecord(profile({ name: 'ab' + RLO })), 'nor one that is too short shown')
  t.absent(record.profile(profile({ name: '😀'.repeat(24) + a(17) })), 'nor more than 64 units')
  t.absent(record.profile(profile({ status: a(81) })), 'nor a longer status')
  t.ok(trust.isProfileRecord(profile({ photo: webp({ size: BYTES.photo }) })), 'a 32 KB photo')
  t.absent(trust.isProfileRecord(profile({ photo: webp({ size: BYTES.photo + 2 }) })))
  t.absent(trust.isProfileRecord(profile({ photo: webp({ width: 513 }) })), 'nor a bigger one')
  t.ok(trust.isContactRecord({ key: KEY, by: KEY, name: a(TEXT.contactName.max) }))
  t.absent(trust.isContactRecord({ key: KEY, by: KEY, name: a(TEXT.contactName.max + 1) }))
})

test('room: name, rename and picture (16w)', (t) => {
  t.ok(rules.isValidName(a(64)))
  t.absent(rules.isValidName(a(65)))
  t.absent(rules.isValidName('  '))
  t.ok(record.room({ id: 'x', name: a(64), invite: 'y' }))
  t.absent(record.room({ id: 'x', name: a(65), invite: 'y' }))
  t.absent(record.room({ id: 'x', name: 'a\nb', invite: 'y' }), 'one line')
  const rename = { key: KEY, name: a(64), at: 1, proof: b4a.alloc(64) }
  t.ok(record.rename(rename))
  t.absent(record.rename({ ...rename, name: a(65) }))
  const photo = { key: KEY, photo: webp({ size: BYTES.photo }), at: 1, proof: b4a.alloc(64) }
  t.ok(record.roomPhoto(photo))
  t.absent(record.roomPhoto({ ...photo, photo: webp({ size: BYTES.photo + 2 }) }))
})

test('messages: text, caption, thread reply, mentions, files, reactions, stickers (16w)', (t) => {
  t.ok(rules.isValidText(a(4096)))
  t.absent(rules.isValidText(a(4097)))
  const message = { id: CALL, text: a(4096), info: {}, box: null, deleted: null }
  t.ok(record.message(message))
  t.absent(record.message({ ...message, text: a(4097) }))
  t.absent(record.message({ ...message, box: b4a.alloc(BYTES.block + 1) }), 'a box past a block')
  // a caption is a message's text
  const blob = { key: idEnc.normalize(b4a.alloc(32, 1)), blockOffset: 0, blockLength: 1 }
  const file = {
    name: 'a.txt',
    type: 'text/plain',
    size: 1,
    blob: { ...blob, byteOffset: 0, byteLength: 1 }
  }
  t.is(files.filesMessage({ text: a(4096), files: [file] }).text.length, 4096)
  t.exception(() => files.filesMessage({ text: a(4097), files: [file] }), /at most 4096/)
  t.is(files.filesMessage({ files: Array(10).fill(file) }).files.length, 10, '10 files')
  t.exception(() => files.filesMessage({ files: Array(11).fill(file) }), /1 to 10 files/)
  t.is(files.filesView(Array(11).fill(file)).length, 10, 'and every device shows 10 at most')
  // A file's size, as each place holds it, the table's own numbers
  t.is(files.SEND_FILE, BYTES.file, 'an ordinary message: 10 MB')
  t.is(BYTES.file, 10e6)
  t.is(files.SEND_SIZE, '10 MB', 'as the worker says it')
  t.is(files.MAX_CLIP, BYTES.clip, 'a video message: 10 MB too')
  t.is(BYTES.clip, BYTES.file)
  t.is(files.MAX_FILE, BYTES.olderFile, 'what older apps sent, still shown')
  t.is(files.MAX_BIG_FILE, BYTES.bigFile, 'a big file: no cap but a size counted exactly')
  t.is(BYTES.bigFile, Number.MAX_SAFE_INTEGER)
  t.is(roomfiles.MAX_SIZE, BYTES.bigFile, "a room's Files: no cap of their own either")
  t.is(roomfiles.OLDER_MAX, BYTES.olderRoomFile, 'and the 10 GiB an app before 1.0.15 holds')
  // a thread reply is a message that names its thread: the same text, the same checks
  t.alike(actions.extrasOf({ thread: CALL }, 'hi'), { reply: CALL, thread: CALL })
  // mentions: 20 a message, each an '@name' of 80 units at most
  const at = (i) => ({ key: HEX, start: i * 3, end: i * 3 + 2 })
  const text = '@a '.repeat(21)
  t.is(
    actions.mentionsOf(
      Array.from({ length: 20 }, (_, i) => at(i)),
      text
    ).length,
    20
  )
  t.exception(() =>
    actions.mentionsOf(
      Array.from({ length: 21 }, (_, i) => at(i)),
      text
    )
  )
  t.ok(actions.isMessageInfo({ mentions: [{ key: HEX, start: 0, end: 80 }] }))
  t.absent(actions.isMessageInfo({ mentions: [{ key: HEX, start: 0, end: 81 }] }), 'apply')
  // a reaction is one emoji, of 32 units at most; a sticker a name of 32 at most
  t.ok(actions.isReactionEmoji('👍'.repeat(16)))
  t.absent(actions.isReactionEmoji('👍'.repeat(17)))
  t.ok(actions.isSticker('a'.repeat(32)))
  t.absent(actions.isSticker('a'.repeat(33)))
  t.is(COUNT.reactionsPerMessage, 20, 'a device puts 20 different emoji on a message (attacks.js)')
})

test('a call: polls, decisions, tasks, notes, transcript, canvas, breakouts, a PDF (16w)', (t) => {
  // Polls: a question of 140, 2 to 6 options of 60
  const fields = { kind: 'poll', question: a(140), options: ['x', a(60)] }
  t.ok(poll.fieldsOf(fields))
  t.exception(() => poll.fieldsOf({ ...fields, question: a(141) }), /1 to 140/)
  t.exception(() => poll.fieldsOf({ ...fields, options: ['x', a(61)] }), /1 to 60/)
  t.exception(() => poll.fieldsOf({ ...fields, options: ['1', '2', '3', '4', '5', '6', '7'] }))
  const result = {
    id: 'a1b2c3d4',
    kind: 'poll',
    question: a(140),
    options: ['x', 'y'],
    anon: false,
    ref: '',
    starter: HEX,
    momentMs: 0,
    tally: [0, 0],
    votes: []
  }
  t.ok(poll.pollResultOk(result), 'apply takes a result')
  t.absent(poll.pollResultOk({ ...result, question: a(141) }))
  t.absent(poll.pollResultOk({ ...result, options: ['x', a(61)] }))
  // Decisions
  const decision = { id: CALL, callId: CALL, text: a(300), momentMs: 1 }
  t.is(decisions.decisionOf(decision).text.length, 300)
  t.exception(() => decisions.decisionOf({ ...decision, text: a(301) }), /up to 300/)
  const marked = { ...decision, deleted: false, at: 1 }
  t.ok(decisions.isDecisionRecord(marked))
  t.absent(decisions.isDecisionRecord({ ...marked, text: a(301) }))
  // Tasks
  const task = { id: CALL, title: a(300), owner: a(64), due: a(60) }
  t.ok(tasks.taskOf(task))
  t.exception(() => tasks.taskOf({ ...task, title: a(301) }), /1 to 300/)
  t.exception(() => tasks.taskOf({ ...task, owner: a(65) }), /up to 64/)
  t.exception(() => tasks.taskOf({ ...task, due: a(61) }), /up to 60/)
  const kept = {
    ...tasks.taskOf(task),
    at: 1
  }
  t.ok(tasks.isTaskRecord(kept))
  t.absent(tasks.isTaskRecord({ ...kept, title: a(301) }))
  t.absent(tasks.isTaskRecord({ ...kept, owner: a(65) }))
  t.absent(tasks.isTaskRecord({ ...kept, due: a(61) }))
  // Shared notes: a block is one line of 500
  const block = { id: 'b1', kind: 'text', text: a(500), pos: 'a' }
  t.ok(rules.noteBlockOf(block))
  t.exception(() => rules.noteBlockOf({ ...block, text: a(501) }), /up to 500/)
  t.exception(() => rules.noteDraftOf({ id: 'b1', text: a(501) }), /up to 500/, 'over presence')
  // the transcript (4): an utterance of 2000
  const segment = { callId: CALL, startMs: 0, endMs: 1, text: a(2000) }
  t.ok(rules.segmentOf(segment))
  t.exception(() => rules.segmentOf({ ...segment, text: a(2001) }), /up to 2000/)
  // The canvas: an element is 16 KB of JSON at most, whatever text it holds
  const element = (text) => ({ id: 'e1', data: { type: 'text', text }, at: 1 })
  t.ok(rules.canvasOpsOf([element(a(TEXT.canvasText.max))]))
  t.exception(() => rules.canvasOpsOf([element(a(BYTES.canvasElement))]), /16384/)
  t.exception(() => rules.canvasOpsOf(Array(201).fill(element('x'))), /1 to 200/)
  // A board saved to the library: its name 80
  const saved = { name: a(80), elements: [{}] }
  t.ok(library.savedOf(saved))
  t.exception(() => library.savedOf({ ...saved, name: a(81) }), /1 to 80/)
  const board = { id: CALL, name: a(80), template: '', from: '', count: 1, deleted: false, at: 1 }
  t.ok(library.isBoardRecord(board))
  t.absent(library.isBoardRecord({ ...board, name: a(81) }))
  // A line to every breakout group, over presence; a PDF's name
  t.is(breakout.lineOf(a(200)), a(200))
  t.is(breakout.lineOf(a(201)), null)
  t.is(deck.MAX_NAME, TEXT.deckName.max)
})

test('meetings: title, description, agenda, check-ins (16w)', (t) => {
  const meeting = {
    title: a(120),
    description: a(2000),
    date: '2026-01-01',
    time: '09:30',
    tz: 'UTC',
    minutes: 15,
    repeat: { freq: 'none' },
    agenda: Array.from({ length: 30 }, (_, i) => ({ id: 'i' + i, title: a(120), notes: a(500) }))
  }
  t.ok(rules.meetingOf(meeting))
  t.exception(() => rules.meetingOf({ ...meeting, title: a(121) }), /title must be 1 to 120/)
  t.exception(() => rules.meetingOf({ ...meeting, description: a(2001) }), /0 to 2000/)
  const items = meeting.agenda
  t.exception(() => rules.meetingOf({ ...meeting, agenda: [...items, { id: 'x', title: 'x' }] }))
  const long = [{ ...items[0], title: a(121) }]
  t.exception(() => rules.meetingOf({ ...meeting, agenda: long }), /1 to 120/)
  const noted = [{ ...items[0], notes: a(501) }]
  t.exception(() => rules.meetingOf({ ...meeting, agenda: noted }), /0 to 500/)
  // A check-in: each field 600 characters and 8 lines
  const ref = { meetingId: CALL, occurrence: '2026-01-01' }
  t.ok(rules.checkinOf({ ...ref, today: a(600) }))
  t.exception(() => rules.checkinOf({ ...ref, today: a(601) }), /up to 600/)
  t.exception(() => rules.checkinOf({ ...ref, today: '1\n2\n3\n4\n5\n6\n7\n8\n9' }), /8 lines/)
  t.ok(rules.isCheckinText(a(600)))
  t.absent(rules.isCheckinText(a(601)), 'apply')
})

test('names of things, the Join field, Search & ask, feedback (16w)', (t) => {
  // a file's name in a message, and in a room's Files
  t.is(files.cleanName(a(201)).length, 200, 'a name from disk is shortened to 200')
  t.is(files.cleanName('invoice' + RLO + 'fdp.exe'), 'invoicefdp.exe', 'nor turned around')
  t.is(roomfiles.nameOf(a(200)), a(200))
  t.ok(roomfiles.isName(a(200)))
  t.absent(roomfiles.isName(a(201)), 'apply')
  t.is(roomfiles.nameOf('a' + RLO + 'b.txt'), 'ab.txt', 'no override in a name it signs')
  // A device's name (the account's)
  const device = { key: KEY, name: a(40), platform: 'mac', origin: 'created', at: 1, seen: 1 }
  t.ok(record.device(device))
  t.absent(record.device({ ...device, name: a(41) }))
  // the Join field's invite: z32, 256 at most
  t.ok(rules.isValidInvite('y'.repeat(256)))
  t.absent(rules.isValidInvite('y'.repeat(257)))
  // Feedback: each field 4000, a screenshot 1 MB
  t.is(Feedback.LIMITS.text, TEXT.feedback.max)
  t.is(Feedback.LIMITS.screenshot, BYTES.screenshot)
  // Ask's question: the box takes 1000
  t.is(require('../workers/lib/ask').QUESTION_MAX, TEXT.ask.max)
})

// ---- Counts per person, in apply (new in 1.0.12)

async function lone(t, swarm, { name = 'Ours', identity = null } = {}) {
  const store = new Corestore(await t.tmp())
  identity = identity || (await newIdentity())
  const room = new Room(store, swarm, { name, identity })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  await room.details.addRoomInfo()
  return room
}

// Runs fn with limits[group][name] lowered to n, as every device of the test then counts
async function lowered(group, name, n, fn) {
  const was = group[name]
  group[name] = n
  try {
    await fn()
  } finally {
    group[name] = was
  }
}

const id = (i) => String(1760000000000 + i).padStart(15, '0') + '-0a1b2c3d'
const DAILY = {
  title: 'Daily',
  description: '',
  date: '2026-01-01',
  time: '09:30',
  tz: 'UTC',
  minutes: 15,
  repeat: { freq: 'daily', days: [], until: null },
  agenda: [],
  template: 'standup',
  cancelled: false
}
const day = (i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10)
const counter = async (room, name) =>
  (await room.base.view.get('@capy/counters', { name }))?.count ?? 0

test('a person keeps PER_PERSON of each kind in a room, on every device (16w)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const room = await lone(t, swarm)
  const done = () => room.base.update()

  await lowered(PER_PERSON, 'tasks', 3, async () => {
    const list = Array.from({ length: 5 }, (_, i) => ({
      id: id(i),
      title: 'Task ' + i,
      owner: '',
      due: '',
      dueAt: 0,
      done: false,
      deleted: false,
      callId: '',
      meetingId: '',
      at: 1000 + i
    }))
    await room.calls.setTasks(list)
    await done()
    t.is((await room.calls.getTasks()).length, 3, 'tasks')
    await room.calls.setTasks([{ ...list[0], title: 'Edited', at: 2000 }])
    await done()
    t.ok(
      (await room.calls.getTasks()).some((task) => task.title === 'Edited'),
      'an edit never counts'
    )
  })

  await lowered(PER_PERSON, 'decisions', 2, async () => {
    for (let i = 0; i < 4; i++) {
      await room.calls.setDecision({
        id: id(i),
        callId: id(100 + i),
        text: 'x',
        momentMs: 1,
        deleted: false,
        at: 1
      })
    }
    await done()
    t.is((await room.calls.getDecisions()).length, 2, 'decisions, over every call')
  })

  await lowered(PER_PERSON, 'meetings', 2, async () => {
    for (let i = 0; i < 4; i++) await room.meetings.setMeeting(id(200 + i), DAILY)
    await done()
    t.is((await room.meetings.getMeetings()).length, 2, 'meetings')
    await room.meetings.setMeeting(id(200), { ...DAILY, title: 'Renamed' })
    await done()
    t.is(
      (await room.meetings.getMeeting(id(200))).data.title,
      'Renamed',
      'a change of one is no new one'
    )
  })

  const meetingId = id(200)
  await lowered(PER_MEETING, 'changes', 2, async () => {
    for (let i = 0; i < 4; i++) {
      await room.meetings.setOccurrence(meetingId, day(i), { cancelled: true })
    }
    await done()
    const changes = await room.base.view.find('@capy/meeting-changes', {}).toArray()
    t.is(changes.length, 2, 'occurrences of one meeting changed one by one')
    await room.meetings.setOccurrence(meetingId, day(0), { cancelled: false })
    await done()
    t.is(await counter(room, 'meeting/changes/' + meetingId), 2, 'a change again is no new one')
  })

  await lowered(PER_PERSON, 'rsvps', 2, async () => {
    for (let i = 0; i < 4; i++) await room.meetings.setRsvp(meetingId, day(i), 'yes')
    await done()
    t.is((await room.base.view.find('@capy/rsvps', {}).toArray()).length, 2, 'answers')
  })

  await lowered(PER_PERSON, 'checkins', 2, async () => {
    for (let i = 0; i < 4; i++) {
      await room.meetings.setCheckin({
        meetingId,
        occurrence: day(i),
        yesterday: '',
        today: 'x',
        blockers: ''
      })
    }
    await done()
    t.is((await room.meetings.getCheckins()).length, 2, 'check-ins, over every meeting')
  })

  await lowered(PER_PERSON, 'calls', 2, async () => {
    for (let i = 0; i < 4; i++) {
      const callId = id(300 + i)
      await room.calls.setAttendance({ callId, joinedMs: 0, leftMs: 1000 })
      await room.calls.setMinutes({ callId, minutes: { title: 'x' }, model: 'm' })
      await room.meetings.setRecap(callId, { lengthMs: 60000, plannedMin: 0, people: [] })
      await room.meetings.setCallAgenda(callId, { items: [], current: -1, since: 0 })
      await room.meetings.setCallMeeting({ callId, meetingId, occurrence: day(i) })
    }
    await room.calls.setAttendance({ callId: id(300), joinedMs: 0, leftMs: 2000 }) // again: no new one
    await room.meetings.setCallAgenda(id(300), { items: [], current: -1, since: 1 })
    await done()
    const all = async (name) => (await room.base.view.find(name, {}).toArray()).length
    t.is(await all('@capy/attendance'), 2, 'calls one is in')
    t.is(await all('@capy/call-minutes'), 2, 'calls one writes the minutes of first')
    t.is(await all('@capy/recaps'), 2, 'recaps')
    t.is(await all('@capy/call-agendas'), 2, 'agendas')
    t.is(await all('@capy/call-meetings'), 2, 'a call’s meeting')
    t.is((await room.base.view.get('@capy/call-agendas', { callId: id(300) })).data.since, 1)
  })

  await lowered(PER_PERSON, 'talks', 3, async () => {
    for (let i = 0; i < 5; i++) {
      await room.calls.addTalk({ callId: CALL, intervals: [[i * 10, i * 10 + 5]] })
    }
    await done()
    t.is((await room.calls.getTalks()).length, 3, 'batches of talking, over every call')
  })

  await lowered(PER_PERSON, 'polls', 2, async () => {
    for (let i = 0; i < 4; i++) {
      await room.calls.setPoll({
        callId: id(400 + i),
        id: 'a1b2c3d' + i,
        kind: 'poll',
        question: 'Q?',
        options: ['a', 'b'],
        anon: false,
        ref: '',
        starter: room.identity.hex,
        momentMs: 0,
        tally: [0, 0],
        votes: []
      })
    }
    await done()
    t.is((await room.calls.getPolls()).length, 2, 'poll results, over every call')
  })

  await lowered(PER_PERSON, 'noteEdits', 3, async () => {
    const blocks = Array.from({ length: 5 }, (_, i) => ({
      id: 'n' + i,
      kind: 'text',
      text: 'x',
      done: false,
      owner: '',
      task: '',
      pos: 'a' + i,
      deleted: false,
      base: 0
    }))
    await room.calls.setNotes(CALL, blocks)
    await done()
    t.is((await room.calls.getNotes(CALL)).length, 3, 'changes to calls’ notes')
  })

  await lowered(PER_PERSON, 'canvas', 3, async () => {
    const elements = Array.from({ length: 5 }, (_, i) => ({
      id: 'e' + i,
      data: { type: 'rect', x: 0, y: 0, w: 1, h: 1 },
      at: 1,
      deleted: false
    }))
    await room.calls.setCanvas(CALL, elements)
    await done()
    t.is((await room.base.view.find('@capy/canvas', {}).toArray()).length, 3, 'canvas elements')
  })
})

test('a person has PER_PERSON.writers devices in a room, and a clip PER_CLIP pieces (16w)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const room = await lone(t, swarm)
  const [{ invite }] = await room.base.view.find('@capy/invites', {}).toArray()
  const topic = b4a.toString(BlindPairing.decodeInvite(invite).discoveryKey, 'hex')
  const join = (identity, writer) => ({
    key: writer,
    identity: identity.key,
    proof: identity.sign(signable.join(topic, { writer }))
  })

  await lowered(PER_PERSON, 'writers', 2, async () => {
    const writers = Array.from({ length: 4 }, () => crypto.randomBytes(32))
    const blocks = writers.map((writer) =>
      Dispatch.encode('@capy/add-writer', join(room.identity, writer))
    )
    blocks.push(Dispatch.encode('@capy/add-writer', join(room.identity, writers[0]))) // again
    await room.base.append(blocks)
    await room.base.update()
    const mine = (await room.base.view.find('@capy/writers', {}).toArray()).filter((w) =>
      b4a.equals(w.identity, room.identity.key)
    )
    t.is(mine.length, 2, 'devices of one identity')
    t.is(
      await counter(room, 'person/writers/' + room.identity.hex),
      2,
      'a writer again counts once'
    )
  })

  await lowered(PER_PERSON, 'anonymousWriters', 1, async () => {
    const blocks = [0, 1, 2].map(() =>
      Dispatch.encode('@capy/add-writer', { key: crypto.randomBytes(32) })
    )
    await room.base.append(blocks)
    await room.base.update()
    t.is(await counter(room, 'person/writers/anonymous'), 1, 'writers that say no identity')
  })

  await lowered(PER_CLIP, 'pieces', 2, async () => {
    const clipId = await room.clips.addClip({ at: 5 })
    const blob = {
      key: idEnc.normalize(crypto.randomBytes(32)),
      blockOffset: 0,
      blockLength: 1,
      byteOffset: 0,
      byteLength: 10
    }
    const pieces = [0, 1, 2, 3].map((fragIdx) =>
      Dispatch.encode('@capy/add-video', {
        id: fragmentId(clipId, fragIdx),
        blob,
        info: { clip: clipId, fragIdx }
      })
    )
    await room.base.append(pieces)
    await room.base.update()
    const kept = await room.base.view
      .find('@capy/videos', { gte: { id: clipId }, lt: { id: clipId + '0' } })
      .toArray()
    t.is(kept.length, 2, 'pieces of a video message')
  })
})

// ---- What every device reads

test('a sealed message longer than a message can be is refused where it opens (16w)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const room = await lone(t, swarm)
  // what only a modified app seals: the worker's own check is before Room#addMessage
  const long = await room.messages.addMessage(a(4097), {
    at: 7,
    mentions: [{ key: HEX, start: 0, end: 2 }]
  })
  const fine = await room.messages.addMessage(a(4096), { at: 8 })
  await room.base.update()
  const refused = await room.getMessage(long)
  t.is(refused.refused, 'long', 'Capy didn’t take it in')
  t.is(refused.text, '', 'and none of its text shows')
  t.absent(refused.info.mentions, 'nor whom it mentions')
  t.absent((await room.getMessage(fine)).refused, 'a message of 4096 is a message')
})

test('names show without what turns them around, as signed (16w)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const room = await lone(t, swarm, { name: 'Our' + RLO + 's' })
  t.is((await room.getRoomInfo()).name, 'Ours', 'the room’s name')
  await room.setProfile({ name: 'An' + RLO + 'a', look: 0, status: '', at: 1, photo: null })
  await room.base.update()
  t.is((await room.people.getProfile(room.identity.key)).name, 'Ana', 'a profile’s name')
  t.alike(
    (await room.getProfiles()).map((profile) => profile.name),
    ['Ana']
  )
  const stored = await room.base.view.get('@capy/profiles', { key: room.identity.key })
  t.is(stored.name, 'An' + RLO + 'a', 'the record stays as signed')
  t.is(await room.people.getProfile(b4a.alloc(32, 9)), null, 'nobody, nothing')
  // a name of nothing a name keeps is too short, on every device
  await room.setProfile({ name: RLO + RLO + RLO + 'ab', look: 0, status: '', at: 2, photo: null })
  await room.base.update()
  t.is((await room.people.getProfile(room.identity.key)).name, 'Ana', 'not taken')
})

// ---- The account: what it signs and lists

async function openAccount(t, swarm, identity) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    keysDir: dir + '-keys'
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return account
}

test('the account signs names without what turns them around, and searches 1000 (16w)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const account = await openAccount(t, swarm, identity)
  await account.roomList.setProfile({ name: 'Bo' + RLO + 'b', look: 1, status: '' })
  t.is(account.profile.name, 'Bob', 'the profile it signs')
  const roomId = await account.roomList.addRoom('Pla' + RLO + 'n' + LRI, { at: 1 })
  t.is(
    (await account.roomList.getRooms()).find((room) => room.id === roomId).name,
    'Plan',
    'a new room'
  )
  await t.exception(
    account.roomList.addRoom(RLO + RLO, { at: 2 }),
    /1 to 64/,
    'a name of nothing else'
  )
  await t.exception(
    account.roomList.addRoom('two\nlines', { at: 2 }),
    /1 to 64/,
    'nor of two lines'
  )
  await t.exception(account.roomList.addRoom(5, { at: 2 }), /1 to 64/, 'nor what is no name')
  await account.roomSettings.renameRoom(roomId, 'Ne' + RLM + 'w')
  t.is(
    (await account.roomList.getRooms()).find((room) => room.id === roomId).name,
    'New',
    'a rename'
  )
  await t.exception(account.roomSettings.renameRoom(roomId, a(65)), /1 to 64/)
  t.ok(await account.tasks.search(roomId, a(TEXT.ask.max)), 'a search of what the box takes')
  await t.exception(account.tasks.search(roomId, a(TEXT.ask.max + 1)), /up to 1000/)
  // a sealed message longer than one, as every device's view shows it
  const room = account.rooms.get(roomId)
  const long = await room.messages.addMessage(a(4097), { at: 9 })
  await room.base.update()
  const [view] = (await account.messages.getOlder(roomId, '999999999999999-g')).filter(
    (m) => m.id === long
  )
  t.is(view.refused, 'long')
  t.is(view.text, '')
})

// ---- The flood guard, per person

test('the guard judges what all of a person’s devices send together (16w)', async (t) => {
  const refused = []
  const kept = []
  const writer = (n, length) => ({
    core: { key: b4a.alloc(32, n), writable: false, length, byteLength: length }
  })
  const hex = (n) => b4a.toString(b4a.alloc(32, n), 'hex')
  const people = { [hex(1)]: 'p', [hex(2)]: 'p', [hex(3)]: null, [hex(4)]: 'q' }
  const room = Object.assign(Object.create(Room.prototype), {
    base: { activeWriters: [writer(1, 60), writer(2, 60), writer(3, 90), writer(4, 90)] },
    judged: { isRefused: () => false, refuse: (key) => refused.push(key) },
    refusals: { add: (key) => Promise.resolve(kept.push(key)) },
    _floodLimits: { blocksPerHour: 1, blockFloor: 100, byteFloor: 1e12, minMs: 1 },
    _seenWriters: new Map()
  })
  room.guard = new RoomGuard(room)
  room.guard._whoseWriter = (key) => Promise.resolve(people[key])
  const at = Date.now() - 60000
  for (const n of [1, 2, 3, 4]) room._seenWriters.set(hex(n), { at, length: 0, bytes: 0 })
  await room.guard._guardWriters()
  t.alike(refused.sort(), [hex(1), hex(2)], 'two devices of one person, each under the floor alone')
  t.alike(kept.sort(), [hex(1), hex(2)], 'and kept refused after a restart')
  t.is(room._seenWriters.get(hex(1)).identity, 'p', 'whose each writer is, looked up once')
  await room.guard._guardWriters()
  t.is(refused.length, 4, 'judged again, as the guard does')
})
