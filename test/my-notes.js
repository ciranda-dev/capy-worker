const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const Session = require('../workers/lib/session')
const createIPCHandler = require('../workers/lib/ipc')
const { MyNotes, MAX_POINTS, linesOf, expandedOf, keptOf } = require('../workers/lib/my-notes')
const { filesMessage } = require('../workers/lib/files')
const { openAccount: secureAccount } = require('./helpers/secure')
const { TEXT, COUNT } = require('../workers/lib/limits')
const { createSwarms, newIdentity, memoryWords, waitFor, storage } = require('./helpers')

const ROOM = 'ab'.repeat(16)
const OTHER = 'cd'.repeat(16)
const CALL = '000001700000000-abcdef01'
const CLIP = '000001700000500-abcdef05'
const LATER = '000001700000100-abcdef02'

const line = (id, text, ms) => ({ id, text, ms })
const expanded = (notes, fields = {}) => ({
  model: 'QWEN3_1_7B_INST_Q4',
  key: 'k1',
  notes,
  ...fields
})

const exists = (file) =>
  fs.promises.stat(file).then(
    () => true,
    () => false
  )

test('lines: one line each, a shared note’s length and count, an id and a moment each', (t) => {
  t.alike(linesOf([line('b1', 'pricing', 1200), line('b2', '', 0)]), [
    line('b1', 'pricing', 1200),
    line('b2', '', 0)
  ])
  t.alike(
    linesOf([{ ...line('b1', 'x', 5), extra: true }]),
    [line('b1', 'x', 5)],
    'only its fields'
  )
  const long = 'é'.repeat(TEXT.noteBlock.max)
  t.is(linesOf([line('b1', long, 0)])[0].text, long, 'a shared note’s length fits')
  const many = Array.from({ length: COUNT.noteBlocks }, (_, i) => line('b' + i, 'x', i))
  t.is(linesOf(many).length, COUNT.noteBlocks)

  t.exception(() => linesOf('x'), /up to 200 lines/)
  t.exception(() => linesOf([...many, line('bz', 'x', 0)]), /up to 200 lines/)
  t.exception(() => linesOf([null]), /needs an id/)
  t.exception(() => linesOf([line('../x', 'x', 0)]), /needs an id/)
  t.exception(() => linesOf([line('b1', long + 'é', 0)]), /up to 500 characters/)
  t.exception(() => linesOf([line('b1', 'two\nlines', 0)]), /one line/)
  t.exception(() => linesOf([line('b1', 7, 0)]), /one line/)
  t.exception(() => linesOf([line('b1', 'x', -1)]), /moment of the call/)
  t.exception(() => linesOf([line('b1', 'x', 1.5)]), /moment of the call/)
  t.exception(() => linesOf([line('b1', 'x', 7 * 3600 * 1000)]), /moment of the call/)
  t.exception(() => linesOf([line('b1', 'x', 0), line('b1', 'y', 1)]), /an id of its own/)
})

test('expanded: the model, its key and up to a few points a line, each with its moment', (t) => {
  const points = [{ text: 'Twenty percent off', ms: 61000 }]
  t.alike(expandedOf(expanded([{ id: 'b1', points }])), expanded([{ id: 'b1', points }]))
  t.alike(
    expandedOf(expanded([{ id: 'b1', points: [] }], { extra: 1 })),
    expanded([{ id: 'b1', points: [] }])
  )
  const most = Array.from({ length: MAX_POINTS }, () => points[0])
  t.is(expandedOf(expanded([{ id: 'b1', points: most }])).notes[0].points.length, MAX_POINTS)

  t.exception(() => expandedOf(null), /must be an object/)
  t.exception(() => expandedOf([]), /must be an object/)
  t.exception(() => expandedOf(expanded([], { model: '' })), /needs its model/)
  t.exception(() => expandedOf(expanded([], { key: 'a b' })), /needs its key/)
  t.exception(() => expandedOf(expanded([], { key: 3 })), /needs its key/)
  t.exception(() => expandedOf(expanded('x')), /up to 200 lines/)
  const all = Array.from({ length: COUNT.noteBlocks + 1 }, (_, i) => ({ id: 'b' + i, points: [] }))
  t.exception(() => expandedOf(expanded(all)), /up to 200 lines/)
  t.exception(() => expandedOf(expanded([{ id: '/', points: [] }])), /needs an id/)
  t.exception(() => expandedOf(expanded([{ id: 'b1', points: 'x' }])), /up to 5 points/)
  t.exception(() => expandedOf(expanded([{ id: 'b1', points: [...most, points[0]] }])), /up to 5/)
  t.exception(() => expandedOf(expanded([{ id: 'b1', points: [null] }])), /a point is one line/)
  t.exception(
    () => expandedOf(expanded([{ id: 'b1', points: [{ text: 'a\nb', ms: 0 }] }])),
    /a point is one line/
  )
  t.exception(
    () => expandedOf(expanded([{ id: 'b1', points: [{ text: 'a', ms: -5 }] }])),
    /a point is one line/
  )
  t.exception(
    () =>
      expandedOf(
        expanded([
          { id: 'b1', points: [] },
          { id: 'b1', points: [] }
        ])
      ),
    /expanded once/
  )
})

test('a file is only a file: what doesn’t hold up reads as nothing', (t) => {
  const empty = { lines: [], expanded: null }
  t.alike(keptOf(null), empty)
  t.alike(keptOf([]), empty)
  t.alike(keptOf({ lines: 'x', expanded: { model: 1 } }), empty)
  t.alike(keptOf({ lines: [line('b1', 'x', 0)], expanded: null }), {
    lines: [line('b1', 'x', 0)],
    expanded: null
  })
  t.alike(keptOf({ lines: [], expanded: expanded([]) }), { lines: [], expanded: expanded([]) })
  t.alike(
    keptOf({ lines: [line('b1', 'x', 0)], expanded: { model: 1 } }),
    { lines: [line('b1', 'x', 0)], expanded: null },
    'a stale expansion keeps the lines'
  )
})

test('store: a file per call, written whole and in order, apart per room and call', async (t) => {
  const dir = path.join(await t.tmp(), 'my-notes', 'f'.repeat(64))
  const notes = new MyNotes(dir)
  t.alike(await notes.get(ROOM, CALL), { lines: [], expanded: null }, 'nothing yet')

  const saves = [
    notes.setLines(ROOM, CALL, [line('b1', 'pri', 1000)]),
    notes.setLines(ROOM, CALL, [line('b1', 'pricing', 1000)]),
    notes.setLines(ROOM, CALL, [line('b1', 'pricing', 1000), line('b2', 'hiring', 90000)])
  ]
  const reading = notes.get(ROOM, CALL)
  const kept = await Promise.all(saves)
  t.alike(await reading, kept[2], 'a read waits for the save on its way')
  t.alike(kept[2], {
    lines: [line('b1', 'pricing', 1000), line('b2', 'hiring', 90000)],
    expanded: null
  })
  const file = path.join(dir, ROOM, CALL + '.json')
  t.alike(JSON.parse(await fs.promises.readFile(file, 'utf8')), kept[2], 'on disk')
  t.absent(await exists(file + '.tmp'), 'nothing left beside it')
  t.is((await fs.promises.stat(file)).mode & 0o777, 0o600, 'this user’s only')

  const points = expanded([{ id: 'b1', points: [{ text: 'Twenty percent off', ms: 61000 }] }])
  t.alike((await notes.setExpanded(ROOM, CALL, points)).lines, kept[2].lines)
  const after = await notes.setLines(ROOM, CALL, [line('b1', 'pricing!', 1000)])
  t.alike(after, { lines: [line('b1', 'pricing!', 1000)], expanded: points })
  t.alike(await notes.get(ROOM, CALL), after, 'read back')

  const both = '000001700000300-abcdef04'
  const lines2 = [line('b1', 'pricing?', 1000)]
  await Promise.all([notes.setExpanded(ROOM, both, points), notes.setLines(ROOM, both, lines2)])
  t.alike(await notes.get(ROOM, both), { lines: lines2, expanded: points }, 'both saves kept')

  const odd = '000001700000200-abcdef03'
  await fs.promises.mkdir(path.join(dir, ROOM, odd + '.json'), { recursive: true })
  await t.exception(notes.get(ROOM, odd), /EISDIR/, 'a file that can’t be read is no empty one')
  await t.exception(notes.setLines(ROOM, odd, lines2), /EISDIR/)
  await fs.promises.rm(path.join(dir, ROOM, odd + '.json'), { recursive: true })

  await notes.setLines(ROOM, LATER, [line('b9', 'later', 5)])
  await notes.setLines(OTHER, CALL, [line('b8', 'other room', 5)])
  t.alike((await notes.get(ROOM, CALL)).lines, after.lines)
  t.alike((await notes.get(OTHER, CALL)).lines, [line('b8', 'other room', 5)])

  await t.exception(notes.setLines(ROOM, CALL, [line('b1', 'x\ny', 0)]), /one line/)
  await t.exception(notes.setExpanded(ROOM, CALL, {}), /needs its model/)
  t.alike(await notes.get(ROOM, CALL), after)

  await fs.promises.mkdir(file + '.tmp')
  await t.exception(notes.setLines(ROOM, CALL, [line('b1', 'y', 0)]))
  await fs.promises.rmdir(file + '.tmp')
  t.alike((await notes.setLines(ROOM, CALL, [line('b1', 'z', 0)])).lines, [line('b1', 'z', 0)])

  await fs.promises.writeFile(path.join(dir, ROOM, LATER + '.json'), '{"lines":')
  t.alike(await notes.get(ROOM, LATER), { lines: [], expanded: null })

  await t.exception(notes.get('../' + ROOM, CALL), /not a room id/)
  await t.exception(notes.get(7, CALL), /not a room id/)
  await t.exception(notes.get(ROOM, '../x'), /callId must be a call id/)

  const writing = notes.setLines(ROOM, CALL, [line('b1', 'last', 0)])
  await notes.purgeRoom(ROOM)
  await writing
  t.absent(await exists(path.join(dir, ROOM)), 'the room’s notes are gone')
  t.ok(await exists(path.join(dir, OTHER)), 'another room’s stay')
  await notes.purgeRoom(ROOM)
  t.pass('a room with nothing goes too')
  await notes.purgeRoom('room-a')
  await notes.purgeRoom(null)
  t.pass('an id that can’t have notes has none to purge')

  const last = notes.setLines(OTHER, CALL, [line('b1', 'on its way', 0)])
  await notes.close()
  t.alike((await last).lines, [line('b1', 'on its way', 0)])
  await fs.promises.rm(dir, { recursive: true, force: true })
  await t.exception(notes.setLines(OTHER, CALL, [line('b1', 'late', 0)]), /closed/)
  await t.exception(notes.setExpanded(OTHER, CALL, expanded([])), /closed/)
  t.absent(await exists(dir), 'nothing written again after the erase')
})

async function openAccount(t, swarm, identity, { keeps = true } = {}) {
  const dir = await storage(t)
  const store = new Corestore(dir)
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    keysDir: dir + '-keys',
    myNotesDir: keeps ? path.join(dir + '-my-notes', identity.hex) : null
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return account
}

test('ipc: the window reads and saves your notes and the AI’s points, nothing in the room', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const a = await openAccount(t, swarm, await newIdentity())
  const roomId = await a.roomList.addRoom('Design', { at: 1 })
  const sent = []
  const handle = createIPCHandler({
    session: { requireAccount: () => a },
    write: (data) => sent.push(JSON.parse(data))
  })
  const ask = async (msg) => {
    const before = sent.length
    await handle(JSON.stringify(msg))
    return sent.slice(before)
  }
  const room = a.rooms.get(roomId)
  const length = room.base.local.length
  t.ok(Number.isInteger(length) && length > 0, 'the room’s own records are there')

  t.alike(await ask({ type: 'get-my-notes', roomId, callId: CALL }), [
    { type: 'my-notes', roomId, callId: CALL, lines: [], expanded: null }
  ])
  const lines = [line('b1', 'pricing', 1000)]
  t.alike(await ask({ type: 'set-my-notes', roomId, callId: CALL, lines }), [
    { type: 'my-notes', roomId, callId: CALL, lines, expanded: null }
  ])
  const points = expanded([{ id: 'b1', points: [{ text: 'Twenty percent off', ms: 1000 }] }])
  t.alike(await ask({ type: 'set-my-notes-expanded', roomId, callId: CALL, expanded: points }), [
    { type: 'my-notes', roomId, callId: CALL, lines, expanded: points }
  ])
  t.alike(await ask({ type: 'get-my-notes', roomId, callId: CALL }), [
    { type: 'my-notes', roomId, callId: CALL, lines, expanded: points }
  ])
  t.is(room.base.local.length, length, 'nothing went into the room')

  const [refused] = await ask({
    type: 'set-my-notes',
    roomId,
    callId: CALL,
    lines: [line('b1', 'x'.repeat(501), 0)]
  })
  t.alike(refused, {
    type: 'error',
    request: 'set-my-notes',
    roomId,
    message: 'a line is one line of up to 500 characters'
  })
  const clipId = await a.transfers.startClip(roomId, { kind: 'voice' })
  await a.transfers.addClipChunk(roomId, clipId, b4a.from('opus'))
  await a.transfers.endClip(roomId, clipId, { duration: 1000, waveform: [] })
  t.alike(await ask({ type: 'get-voice-pending' }), [
    { type: 'voice-pending', clips: [{ roomId, clipId }] }
  ])
  t.alike(
    await ask({ type: 'set-voice-text', roomId, clipId, text: 'Ship it' }),
    [{ type: 'voice-text', roomId, clipId }],
    'a transcript kept on this device is said back, so the window indexes it after'
  )
  t.alike(
    await ask({ type: 'set-voice-text', roomId, clipId: CLIP, text: 'x' }),
    [
      {
        type: 'error',
        request: 'set-voice-text',
        roomId,
        message: 'That is not a voice message of this room'
      }
    ],
    'a transcript is refused for anything but a voice message of the room'
  )
  const [unknown] = await ask({ type: 'get-my-notes', roomId: OTHER, callId: CALL })
  t.is(unknown.type, 'error', 'not a room of yours')

  const file = path.join(a.myNotes.dir, roomId, CALL + '.json')
  t.ok(await exists(file))
  await a.roomSettings.leaveRoom(roomId)
  t.absent(await exists(path.join(a.myNotes.dir, roomId)), 'gone with the room')
})

test('should keep the transcripts of voice messages one file a room, only good ones', async (t) => {
  const dir = path.join(await t.tmp(), 'my-notes', 'f'.repeat(64))
  const notes = new MyNotes(dir)
  t.alike(await notes.getVoiceTexts(ROOM), {}, 'nothing yet')
  const said = 'é'.repeat(TEXT.voiceText.max)
  const saving = notes.setVoiceText(ROOM, CLIP, said)
  t.alike(await notes.getVoiceTexts(ROOM), { [CLIP]: said }, 'a read waits for the save on its way')
  t.alike(await saving, { [CLIP]: said })
  t.alike(await notes.setVoiceText(ROOM, CALL, 'Send Bea\nthe invoice'), {
    [CLIP]: said,
    [CALL]: 'Send Bea\nthe invoice'
  })
  const file = path.join(dir, ROOM, 'voice.json')
  t.is((await fs.promises.stat(file)).mode & 0o777, 0o600, 'this user’s only')
  await t.exception(notes.setVoiceText(ROOM, '../x', 'x'), /voice message id/)
  await t.exception(notes.setVoiceText(ROOM, CLIP, said + 'é'), /up to 8000 characters/)
  await t.exception(notes.setVoiceText(ROOM, CLIP, 7), /up to 8000 characters/)
  t.alike(await notes.dropVoiceTexts(ROOM, [CLIP, LATER]), { [CALL]: 'Send Bea\nthe invoice' })
  t.alike(await notes.getVoiceTexts(OTHER), {}, 'a room of its own')
  t.is(await notes.dropVoiceTexts(OTHER, [CLIP]), null, 'nothing to drop')
  t.absent(await exists(path.join(dir, OTHER)), 'writes nothing, so a room left stays gone')

  await fs.promises.writeFile(file, '{"' + CLIP + '":"kept","__proto__":"x","' + LATER + '":7}')
  t.alike(await notes.getVoiceTexts(ROOM), { [CLIP]: 'kept' }, 'only a message id and its words')
  await fs.promises.writeFile(file, '["kept"]')
  t.alike(await notes.getVoiceTexts(ROOM), {})
  await notes.purgeRoom(ROOM)
  t.absent(await exists(file), 'gone with the room')
})

test('should find a voice message by its transcript and index pictures by their captions, nothing in the room', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const a = await openAccount(t, swarm, await newIdentity())
  const roomId = await a.roomList.addRoom('Design', { at: 1 })
  const room = a.rooms.get(roomId)
  const voice = async (comment) => {
    const clipId = await a.transfers.startClip(roomId, { kind: 'voice', comment })
    await a.transfers.addClipChunk(roomId, clipId, b4a.from('opus'))
    await a.transfers.endClip(roomId, clipId, { duration: 2400, waveform: [10, 90] })
    return clipId
  }
  const picture = async (text) => {
    const upload = await a.transfers.startFile(roomId, {
      name: 'board.png',
      type: 'image/png',
      size: 3
    })
    await a.transfers.writeFile(roomId, upload, b4a.from('png'))
    const photo = await a.transfers.endFile(roomId, upload)
    return await a.transfers.addFiles(roomId, filesMessage({ text, files: [photo] }))
  }
  const clipId = await voice()
  const other = await voice()
  const board = await picture('The whiteboard after the retro')
  await picture('')
  await room.calls.setAttendance({ callId: CALL, joinedMs: 0, leftMs: 60000 })
  const comment = await voice({ callId: CALL, momentMs: 6000 })
  const kinds = async (query) =>
    (await a.tasks.search(roomId, query)).messages.map((message) => [message.id, message.kind])

  t.alike(await kinds('invoice'), [], 'nothing until it is transcribed')
  const length = room.base.local.length
  await a.tasks.setVoiceText(roomId, clipId, 'Send Bea the invoice\nby Friday')
  await a.tasks.setVoiceText(roomId, other, 'Lunch at noon')
  await a.tasks.setVoiceText(roomId, comment, 'Lunch is on the call too')
  t.is(room.base.local.length, length, 'nothing went into the room')
  t.alike(await kinds('invoice'), [[clipId, 'voice']])
  const lunch = (await a.tasks.search(roomId, 'lunch')).messages
  t.alike(
    lunch.map((hit) => [hit.id, hit.callId]),
    [
      [comment, CALL],
      [other, undefined]
    ],
    'a comment in its call'
  )
  t.alike(await kinds('whiteboard'), [[board, 'picture']])

  const docs = await a.tasks.getIndexDocs(roomId)
  t.alike(
    docs.map((doc) => [doc.id, doc.meta]),
    [
      [clipId + '/voice/0', { callId: '', startMs: 0, messageId: clipId, kind: 'voice' }],
      [other + '/voice/0', { callId: '', startMs: 0, messageId: other, kind: 'voice' }],
      [board + '/picture/0', { callId: '', startMs: 0, messageId: board, kind: 'picture' }],
      [comment + '/voice/0', { callId: CALL, startMs: 0, messageId: comment, kind: 'voice' }]
    ],
    'a picture with no caption has nothing to read'
  )
  t.ok(docs[0].text.endsWith('\nSomeone: Send Bea the invoice by Friday'))

  await t.exception(a.tasks.setVoiceText(roomId, board, 'x'), /not a voice message/)
  await t.exception(a.tasks.setVoiceText(roomId, 'nope', 'x'), /not a voice message/)
  await t.exception(a.tasks.setVoiceText(roomId, CLIP, 'x'), /not a voice message/)
  const video = await a.transfers.startClip(roomId)
  await t.exception(a.tasks.setVoiceText(roomId, video, 'x'), /not a voice message/, 'nor a video')
  await t.exception(a.tasks.setVoiceText(roomId, clipId, 'x'.repeat(8001)), /up to 8000/)
  t.alike(
    (await a.tasks.search(roomId, 'invoice', { voice: false })).messages,
    [],
    'a search for outside agents leaves the transcripts out'
  )

  await a.myNotes.setVoiceText(roomId, CLIP, 'A message this room never had')
  await a.messages.deleteMessage(roomId, clipId)
  await t.exception(a.tasks.setVoiceText(roomId, clipId, 'again'), /not a voice message/)
  t.alike(
    (await a.tasks.getIndexDocs(roomId)).map((doc) => doc.meta.messageId),
    [other, board, comment],
    'a deleted one leaves the index'
  )
  t.alike(
    await a.myNotes.getVoiceTexts(roomId),
    { [other]: 'Lunch at noon', [comment]: 'Lunch is on the call too' },
    'and this device'
  )
  await a.tasks.setPictureText(roomId, board, 'Retro notes')
  const getMessages = room.messages.getMessages
  room.messages.getMessages = () => Promise.resolve([])
  await a.tasks.getIndexDocs(roomId)
  room.messages.getMessages = getMessages
  t.alike(
    Object.keys(await a.myNotes.getVoiceTexts(roomId)).sort(),
    [other, comment, board].sort(),
    'the words of messages older than a search reads stay'
  )
})

test('should read the words on a picture on this device and index them with its caption', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const a = await openAccount(t, swarm, await newIdentity())
  const roomId = await a.roomList.addRoom('Design', { at: 1 })
  const room = a.rooms.get(roomId)
  const picture = async (text) => {
    const upload = await a.transfers.startFile(roomId, {
      name: 'board.png',
      type: 'image/png',
      size: 3
    })
    await a.transfers.writeFile(roomId, upload, b4a.from('png'))
    const photo = await a.transfers.endFile(roomId, upload)
    return await a.transfers.addFiles(roomId, filesMessage({ text, files: [photo] }))
  }
  const board = await picture('The whiteboard')
  const bare = await picture('')
  const clipId = await a.transfers.startClip(roomId, { kind: 'voice' })
  await a.transfers.addClipChunk(roomId, clipId, b4a.from('opus'))
  await a.transfers.endClip(roomId, clipId, { duration: 2400, waveform: [10, 90] })

  t.alike(
    (await a.tasks.getPicturePending()).map((one) => one.messageId).sort(),
    [board, bare].sort(),
    'its pictures, never a voice message'
  )
  t.alike(
    await a.tasks.getPicturePending([board]),
    [{ roomId, messageId: bare }],
    'but those it tried'
  )
  const length = room.base.local.length
  await a.tasks.setPictureText(roomId, board, 'Q3 roadmap: hiring')
  await a.tasks.setPictureText(roomId, bare, 'Invoice 2041')
  t.is(room.base.local.length, length, 'nothing went into the room')
  t.alike(await a.tasks.getPicturePending(), [], 'each read once')
  const kinds = async (query) =>
    (await a.tasks.search(roomId, query)).messages.map((message) => [message.id, message.kind])
  t.alike(await kinds('roadmap'), [[board, 'picture']], 'the room’s search finds its words')
  t.alike(await kinds('invoice'), [[bare, 'picture']], 'a picture with no caption too')
  const docs = await a.tasks.getIndexDocs(roomId)
  const read = docs.find((doc) => doc.meta.messageId === board)
  t.ok(read.text.endsWith('The whiteboard Q3 roadmap: hiring'), 'ask past meetings reads both')
  await t.exception(a.tasks.setPictureText(roomId, clipId, 'x'), /not a picture/)
  await t.exception(a.tasks.setPictureText(roomId, 'nope', 'x'), /not a picture/)

  const sent = []
  const handle = createIPCHandler({
    session: { requireAccount: () => a },
    write: (data) => sent.push(JSON.parse(data))
  })
  await handle(JSON.stringify({ type: 'get-picture-pending' }))
  t.alike(sent.pop(), { type: 'picture-pending', pictures: [] })
  await handle(
    JSON.stringify({ type: 'set-picture-text', roomId, messageId: board, text: 'Again' })
  )
  t.alike(sent.pop(), { type: 'picture-text', roomId, messageId: board })
})

test('should list the voice messages this device can still transcribe, newest first', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const myNotesDir = path.join(await t.tmp(), 'my-notes')
  const { account: a } = await secureAccount(t, swarm, { myNotesDir })
  const roomId = await a.roomList.addRoom('Design', { at: 1 })
  const other = await a.roomList.addRoom('Ops', { at: 2 })
  const secure = await a.roomList.addRoom('Cabinet', { at: 3 }, { secure: true, capacity: 2 })
  const voice = async (id, { chunk = true, end = true } = {}) => {
    const clipId = await a.transfers.startClip(id, { kind: 'voice' })
    if (chunk) await a.transfers.addClipChunk(id, clipId, b4a.from('opus'))
    if (end) await a.transfers.endClip(id, clipId, { duration: 1000, waveform: [] })
    return clipId
  }
  const clips = []
  for (let i = 0; i < 22; i++) clips.push(await voice(roomId))
  const ops = await voice(other)
  await voice(roomId, { end: false })
  await voice(roomId, { chunk: false })
  await a.messages.addMessage(roomId, 'Not a voice message', { at: 3 })
  await a.messages.addMessage(secure, 'Nothing kept here', { at: 4 })
  const newest = clips.slice().reverse()
  const pending = async (skip) => (await a.tasks.getVoicePending(skip)).map((one) => one.clipId)

  t.alike(
    await pending(),
    [newest[0], ops, ...newest.slice(1, 19)],
    'twenty finished voice messages, a room at a time, none still recording or empty'
  )
  t.absent(
    (await a.tasks.getVoicePending()).some((one) => one.roomId === secure),
    'none in a secure room'
  )
  t.alike(await pending([newest[0], ops, 5]), newest.slice(1, 21), 'none the window gave up on')
  t.absent('text' in (await a.transfers.getClip(roomId, newest[0])), 'no words yet')

  await a.tasks.setVoiceText(roomId, newest[0], 'Ship it')
  await a.tasks.setVoiceText(roomId, newest[1], '')
  await a.rooms.get(roomId).cleared.add(newest[2], [])
  t.alike(
    await pending([ops]),
    newest.slice(3, 22),
    'transcribed, heard nothing, or freed here: not again'
  )
  t.is(
    (await a.transfers.getClip(roomId, newest[0])).text,
    'Ship it',
    'the clip comes with its words'
  )
  t.is((await a.transfers.getClip(roomId, newest[1])).text, '', 'or with none heard')
  await a.tasks.setVoiceText(roomId, newest[3], '   ')
  t.alike(
    (await a.tasks.getIndexDocs(roomId)).map((doc) => doc.meta.messageId),
    [newest[0]],
    'nothing heard is nothing to index'
  )

  const { clips: media } = a.rooms.get(roomId)
  const getClip = media.getClip
  media.getClip = () => Promise.reject(new Error('core closed'))
  t.alike(await pending(), [ops], 'a clip that can’t be read is left, the others still come')
  media.getClip = getClip
  const file = path.join(myNotesDir, roomId, 'voice.json')
  await fs.promises.rm(file)
  await fs.promises.mkdir(file)
  t.absent(
    'text' in (await a.transfers.getClip(roomId, newest[0])),
    'unreadable words, the clip still plays'
  )
  t.alike(await pending(), [ops], 'and leave their room out, the others still come')
  const texts = (await a.tasks.search(roomId, 'not a voice')).messages.map((m) => m.text)
  t.ok(texts.includes('Not a voice message'), 'a search reads the room’s own words')
  t.alike((await a.tasks.search(roomId, 'ship')).messages, [], 'nor the words it can’t read')
})

test('a device that keeps no notes says so', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const a = await openAccount(t, swarm, await newIdentity(), { keeps: false })
  const roomId = await a.roomList.addRoom('Solo', { at: 1 })
  await t.exception(a.tasks.getMyNotes(roomId, CALL), /not kept on this device/)
  await t.exception(a.tasks.setMyNotes(roomId, CALL, []), /not kept on this device/)
  await t.exception(a.tasks.setMyNotesExpanded(roomId, CALL, expanded([])), /not kept/)
  await t.exception(a.tasks.setVoiceText(roomId, CLIP, 'x'), /not kept on this device/)
  t.alike((await a.tasks.search(roomId, 'x')).messages, [], 'and searches without them')
  t.alike(await a.tasks.getVoicePending(), [], 'and transcribes nothing by itself')
  await a.roomSettings.leaveRoom(roomId)
  t.pass('and leaves a room as before')
})

test('each identity keeps its notes in a folder of its own, gone with Log out and erase', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const store = new Corestore(path.join(dir, 'corestore'))
  const myNotesDir = path.join(dir, 'my-notes')
  const session = new Session(store, swarm, memoryWords(), {
    eraseDir: path.join(dir, 'erasing'),
    dataDirs: [myNotesDir],
    myNotesDir
  })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  session.newWords()
  await session.create({ name: 'ana', look: 0 })
  const key = session.me.key
  const account = session.requireAccount()
  t.is(account.myNotes.dir, path.join(myNotesDir, key))
  const roomId = await account.roomList.addRoom('Design', { at: 1 })
  await account.tasks.setMyNotes(roomId, CALL, [line('b1', 'mine', 0)])
  t.ok(await exists(path.join(myNotesDir, key, roomId, CALL + '.json')))

  const out = waitFor(session, 'identity')
  const typing = account.tasks.setMyNotes(roomId, LATER, [line('b1', 'still typing', 0)])
  await session.logout({ erase: true })
  await typing.catch(() => {})
  t.is(await out, null)
  t.absent(await exists(path.join(myNotesDir, key)), 'gone with the identity')
})
