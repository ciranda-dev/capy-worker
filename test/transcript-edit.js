const test = require('brittle')
const b4a = require('b4a')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { record } = require('../workers/lib/checks')
const transcript = require('../workers/lib/transcript')
const { createSwarms, newIdentity, next } = require('./helpers')
const { openRoom } = require('./helpers/room')
const { openAccount, twoPeople, notesWhen, until } = require('./helpers/account')
const { openAccount: openSecure } = require('./helpers/secure')
const { counted } = require('../workers/lib/room-view')
const { MAX_CALL_SEGMENTS } = require('../workers/lib/rules')
const { COUNT } = require('../workers/lib/limits')

const { spelled, promptOf, echoes, transcriptOf, lineEditOf, speakerNameOf, glossaryTermOf } =
  transcript
const CALL = '001700000000000-0a1b2c3d'
const KEY = b4a.alloc(32, 1)

test('a heard name gets the room’s spelling, a plain word stays as it is', (t) => {
  const terms = ['João', 'QVAC', 'Kolo FFI', 'Will', 'OpenAI', 'Isa', 'IT']
  t.is(spelled('joao said hi', terms), 'João said hi', 'accents')
  t.is(spelled('ask Joao, then go.', terms), 'ask João, then go.', 'punctuation stays')
  t.is(spelled('we use Q VAC and qVAC', terms), 'we use QVAC and QVAC', 'spaces and case')
  t.is(spelled('the kolo-ffi build', terms), 'the Kolo FFI build', 'a hyphen')
  t.is(spelled('Kolo ffi builds', terms), 'Kolo FFI builds', 'a name of two words')
  t.is(spelled('Open AI shipped', terms), 'OpenAI shipped', 'two words heard for one')
  t.is(spelled('I will go', terms), 'I will go', 'a lowercase word is a word')
  t.is(spelled('it works', terms), 'it works', 'an acronym that is a word too')
  t.is(spelled('It works', terms), 'It works', 'at the start of a sentence too')
  t.is(spelled('Is a thing', terms), 'Is a thing')
  t.is(spelled('this is a test', terms), 'this is a test', 'plain words never join into a name')
  t.is(spelled('Joao, QVAC', []), 'Joao, QVAC', 'no terms, no change')
  t.is(spelled('Q, vac', terms), 'Q, vac', 'no joining across a comma')
  t.is(spelled('two  spaces', terms), 'two  spaces')
})

test('the Whisper prompt lists the names once and stays short', (t) => {
  t.is(promptOf(['Ana', 'ana', 'QVAC', '', 7, 'x']), 'Ana, QVAC.', 'one of each, nothing odd')
  t.is(promptOf([]), '')
  const many = Array.from({ length: 300 }, (_, i) => 'Name' + i)
  t.ok(promptOf(many).length <= 601, 'cut at the limit')
  t.ok(echoes('Ana, QVAC.', 'Ana, QVAC.'), 'the prompt said back is dropped')
  t.ok(echoes('ana qvac', 'Ana, QVAC.'))
  t.absent(echoes('Ana said QVAC works', 'Ana, QVAC.'))
  t.absent(echoes('anything', ''))
})

test('edits and names are laid over the signed lines when read', (t) => {
  const other = b4a.alloc(32, 2)
  const segments = [
    { callId: CALL, key: KEY, startMs: 0, text: 'helo' },
    { callId: CALL, key: KEY, startMs: 900, text: 'same' },
    { callId: CALL, key: other, startMs: 0, text: 'mine' },
    { callId: CALL, key: KEY, startMs: 2000, text: 'hi', voice: 2, name: 'Voice 2' },
    { callId: CALL, key: KEY, startMs: 3000, text: 'me', voice: 1, name: null }
  ]
  const edits = [
    { callId: CALL, speaker: KEY, startMs: 0, text: 'hello', key: other },
    { callId: CALL, speaker: KEY, startMs: 900, text: 'same', key: KEY }
  ]
  const names = [
    { callId: CALL, speaker: KEY, voice: 2, name: 'Rui' },
    { callId: CALL, speaker: KEY, voice: 1, name: 'Spoof' }
  ]
  const read = transcriptOf(segments, edits, names)
  t.alike(
    { text: read[0].text, original: read[0].original, editedBy: read[0].editedBy },
    { text: 'hello', original: 'helo', editedBy: other },
    'the edit, with the line as said and who changed it'
  )
  t.is(read[1], segments[1], 'an edit back to what was said is no edit')
  t.is(read[2], segments[2], 'another speaker’s line at the same moment is untouched')
  t.is(read[3].name, 'Rui', 'one rename names every line of that voice')
  t.is(read[4].name, null, 'the device owner’s own voice is never renamed')
})

test('the shapes of an edit, a name and a term', (t) => {
  const edit = { callId: CALL, speaker: KEY, startMs: 0, text: 'ok' }
  t.ok(lineEditOf(edit))
  t.exception(() => lineEditOf({ ...edit, text: '' }), /one line/)
  t.exception(() => lineEditOf({ ...edit, text: 'a\nb' }), /one line/)
  t.exception(() => lineEditOf({ ...edit, text: ' padded' }), /one line/)
  t.exception(() => lineEditOf({ ...edit, text: 'a'.repeat(2001) }), /one line/)
  t.exception(() => lineEditOf({ ...edit, speaker: b4a.alloc(31) }), /speaker/)
  t.exception(() => lineEditOf({ ...edit, callId: 'x' }), /callId/)
  const name = { callId: CALL, speaker: KEY, voice: 1, name: 'Bo' }
  t.ok(speakerNameOf(name))
  t.exception(
    () => speakerNameOf({ ...name, voice: 0 }),
    /voice/,
    'a member’s own lines keep their name'
  )
  t.exception(() => speakerNameOf({ ...name, voice: 9 }), /voice/)
  t.exception(() => speakerNameOf({ ...name, name: 'a'.repeat(25) }), /name/)
  t.exception(() => speakerNameOf({ ...name, name: ' Bo' }), /name/)
  t.ok(glossaryTermOf({ term: 'QVAC' }))
  t.exception(() => glossaryTermOf({ term: 'a'.repeat(41) }), /term/)
  t.exception(() => glossaryTermOf({ term: 'QVAC', deleted: 'yes' }), /deleted/)
  t.ok(record.segmentEdit({ ...edit, key: KEY, at: 1 }))
  t.absent(record.segmentEdit({ ...edit, key: KEY, at: -1 }))
})

test('a room keeps the newest edit of a line, a name per voice and the glossary, and nothing forged', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  const forge = (route, kind, fields) => {
    const data = { ...fields, key: idB.key }
    data.proof = idA.sign(signable[kind](room.hex, data))
    return room.base.append(Dispatch.encode(route, data))
  }
  await room.calls.addSegment({
    callId: CALL,
    startMs: 0,
    endMs: 900,
    text: 'helo kwak',
    lang: 'en'
  })
  await room.calls.editLine({ callId: CALL, speaker: idA.key, startMs: 0, text: 'hello QVAC' })
  await room.calls.editLine({ callId: CALL, speaker: idA.key, startMs: 0, text: 'Hello QVAC.' })
  await room.calls.editLine({ callId: CALL, speaker: idA.key, startMs: 50, text: 'never said' })
  await forge('@capy/set-segment-edit', 'segmentEdit', {
    callId: CALL,
    speaker: idA.key,
    startMs: 0,
    text: 'forged',
    at: Date.now() + 60000
  })
  await room.calls.nameSpeaker({ callId: CALL, speaker: idA.key, voice: 2, name: 'Rui' })
  await room.calls.nameSpeaker({ callId: CALL, speaker: idA.key, voice: 2, name: 'Rui Costa' })
  await room.calls.setGlossaryTerm({ term: 'QVAC', deleted: false })
  await room.calls.setGlossaryTerm({ term: 'Kolo', deleted: false })
  await room.calls.setGlossaryTerm({ term: 'Kolo', deleted: true })
  await forge('@capy/set-glossary-term', 'glossaryTerm', { term: 'Spam', deleted: false, at: 1 })
  await forge('@capy/set-speaker-name', 'speakerName', {
    callId: CALL,
    speaker: idA.key,
    voice: 3,
    name: 'Spoof',
    at: 1
  })
  await room.calls.setGlossaryTerm({ term: 'Ghost', deleted: true })
  await room.calls.setGlossaryTerm({ term: 'QVAC', deleted: false })
  await room.base.update()

  const [line] = await room.calls.getSegments(CALL)
  t.is(line.text, 'Hello QVAC.', 'the newest edit, the forged one lost')
  t.is(line.original, 'helo kwak', 'what was said is kept')
  t.alike(line.editedBy, idA.key)
  t.is(
    (await room.base.view.find('@capy/segment-edits', {}).toArray()).length,
    1,
    'no edit of a line nobody said'
  )
  const names = await room.base.view.find('@capy/speaker-names', {}).toArray()
  t.alike(
    names.map((one) => [one.voice, one.name]),
    [[2, 'Rui Costa']],
    'one name per voice, the newest'
  )
  t.alike(
    (await room.calls.getGlossary()).map((one) => one.term),
    ['QVAC'],
    'a removed term is gone, a forged one never came'
  )
  t.is(
    await counted(room.base.view, 'glossary'),
    1,
    'a removed term frees its place; removing none takes none'
  )
})

test('a rename and an edit lay over the voices the room heard, and a line they cover stays out', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const idA = await newIdentity()
  const { room } = await openRoom(t, swarm, { identity: idA })
  await room.calls.addSegment({
    callId: CALL,
    startMs: 0,
    endMs: 900,
    text: 'all of it',
    lang: 'en'
  })
  await room.calls.addVoices([
    { callId: CALL, startMs: 10, endMs: 400, text: 'Hello all', lang: 'en', voice: 1, name: null },
    { callId: CALL, startMs: 500, endMs: 900, text: 'Hi', lang: 'en', voice: 2, name: 'Voice 2' }
  ])
  await room.calls.nameSpeaker({ callId: CALL, speaker: idA.key, voice: 2, name: 'Ana' })
  await room.calls.editLine({ callId: CALL, speaker: idA.key, startMs: 500, text: 'Hi there' })
  await room.base.update()

  const said = await room.calls.getSegments(CALL)
  t.alike(
    said.map(({ text, voice, name }) => [text, voice, name]),
    [
      ['Hello all', 1, null],
      ['Hi there', 2, 'Ana']
    ],
    'the plain line under the voices is not read twice'
  )
  t.is(said[1].original, 'Hi')
})

test('only who said a line or a moderator edits it; a rename joins the room’s glossary', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const started = next(a, 'call', (id, people, callId) => id === roomA && callId !== null)
  a.calls.joinCall(roomA)
  const [, , callId] = await started
  await until(() => b._live.get(roomB).presence.call.size > 0, 'B hears the call')
  const joined = next(
    b,
    'call',
    (id, people, at) => id === roomB && at === callId && people.some((p) => p.me)
  )
  b.calls.joinCall(roomB)
  await joined
  await a.tasks.addSegment(roomA, { callId, startMs: 0, endMs: 900, text: 'ask joao', lang: 'en' })
  await b.tasks.addSegment(roomB, { callId, startMs: 1000, endMs: 1900, text: 'sure', lang: 'en' })
  await notesWhen(b, roomB, callId, (notes) => notes.segments.length === 2)

  const line = { callId, speaker: idA.hex, startMs: 0, text: 'Ask João' }
  await t.exception(b.tasks.editLine(roomB, line), /Only who said it/, 'not someone else’s words')
  await t.exception(a.tasks.editLine(roomA, { ...line, startMs: 5 }), /No such line/)
  await t.exception(a.tasks.editLine(roomA, { ...line, speaker: 'nope' }), /speaker/)
  const changed = next(b, 'transcript-changed', (id) => id === roomB)
  await a.tasks.editLine(roomA, line)
  await changed
  const notes = await notesWhen(b, roomB, callId, (n) => n.segments[0].text === 'Ask João')
  t.alike(
    notes.segments.map(({ text, original, editedBy }) => [text, original, editedBy]),
    [
      ['Ask João', 'ask joao', idA.hex],
      ['sure', undefined, undefined]
    ],
    'the edit reaches the room with the line as said'
  )
  t.absent(notes.mayCorrect, 'a member corrects only their own lines')
  t.ok((await a.history.getNotes(roomA, callId)).mayCorrect, 'the owner corrects anyone’s')
  const bRoom = b.roomOpen._room(roomB)
  await bRoom.calls.editLine({ callId, speaker: idA.key, startMs: 0, text: 'forged' })
  await bRoom.calls.nameSpeaker({ callId, speaker: idA.key, voice: 2, name: 'Spoof' })
  await a.tasks.editLine(roomA, { ...line, speaker: idB.hex, startMs: 1000, text: 'Sure.' })
  const after = await notesWhen(b, roomB, callId, (n) => n.segments[1].text === 'Sure.')
  t.is(
    after.segments[0].text,
    'Ask João',
    'a member who signs an edit of another’s line is refused by every device'
  )
  const view = a.roomOpen._room(roomA).base.view
  t.is(
    (await view.find('@capy/speaker-names', {}).toArray()).length,
    0,
    'and so is their name for another’s voice'
  )

  await t.exception(
    a.tasks.nameSpeaker(roomA, { callId, speaker: idA.hex, voice: 2, name: 'Rui' }),
    /Only a voice the room named/,
    'a voice with no name is her own'
  )
  const voice = { callId, startMs: 3000, endMs: 3500, text: 'oi', lang: 'pt', voice: 2 }
  await a.roomOpen._room(roomA).calls.addVoices([{ ...voice, name: 'Voice 2' }])
  const told = next(b, 'glossary', (id, terms) => id === roomB && terms.includes('Rui'))
  await a.tasks.nameSpeaker(roomA, { callId, speaker: idA.hex, voice: 2, name: 'Rui' })
  await told
  await a.tasks.setGlossaryTerm(roomA, { term: 'QVAC' })
  await until(async () => (await b.tasks.getGlossary(roomB)).length === 2)
  t.alike(await b.tasks.getGlossary(roomB), ['QVAC', 'Rui'], 'newest first, for the prompt')
  await t.exception(
    a.tasks.nameSpeaker(roomA, { callId, speaker: idA.hex, voice: 0, name: 'Lia' }),
    /voice/
  )
  await t.exception(
    b.tasks.nameSpeaker(roomB, { callId, speaker: idA.hex, voice: 2, name: 'Spoof' }),
    /Only who heard it/,
    'a member names only the voices their own computer heard'
  )
})

test('the voices of a call keep to its limits, an edited line counting as said, and a removed term goes', async (t) => {
  t.timeout(120000)
  const [swarm] = await createSwarms(t, 1)
  const idA = await newIdentity()
  const { account: a } = await openAccount(t, swarm, { identity: idA })
  const roomId = await a.roomList.addRoom('Design', { at: 1 })
  const started = next(a, 'call', (id, people, callId) => id === roomId && callId !== null)
  a.calls.joinCall(roomId)
  const [, , callId] = await started
  const said = 'x'.repeat(2000)
  await a.tasks.addSegment(roomId, { callId, startMs: 0, endMs: 900, text: said, lang: 'en' })
  await a.calls.leaveCall(roomId)
  await a.tasks.editLine(roomId, { callId, speaker: idA.hex, startMs: 0, text: 'Short.' })
  await t.exception(
    a.tasks.editLine(roomId, { callId, speaker: idA.hex, startMs: 0, text: 7 }),
    /one line/
  )

  const voice = (startMs, text) => ({ startMs, endMs: startMs, text, lang: 'en', voice: 1 })
  for (const segments of ['x', [], new Array(MAX_CALL_SEGMENTS + 1).fill(voice(0, 'a'))]) {
    await t.exception(a.tasks.addVoices(roomId, { callId, segments }), /segments must be 1 to/)
  }
  const full = Array.from({ length: 500 }, (_, i) => voice(i * 10, i ? said : said.slice(1000)))
  await t.exception(
    a.tasks.addVoices(roomId, { callId, segments: full }),
    /too many lines/,
    'the edited line counts as said'
  )

  await a.tasks.setGlossaryTerm(roomId, { term: 'QVAC' })
  await a.tasks.setGlossaryTerm(roomId, { term: 'qvac' })
  await a.tasks.setGlossaryTerm(roomId, { term: 'Ghost', deleted: true })
  await a.tasks.setGlossaryTerm(roomId, { term: 'QVAC', deleted: true })
  await a.tasks.setGlossaryTerm(roomId, { term: 'QVAC', deleted: true })
  const room = a.roomOpen._room(roomId)
  await room.base.update()
  t.alike(await a.tasks.getGlossary(roomId), [])
  const glossary = room.calls.getGlossary
  room.calls.getGlossary = () =>
    Promise.resolve(Array.from({ length: COUNT.glossaryTerms }, (_, i) => ({ term: 'T' + i })))
  await t.exception(a.tasks.setGlossaryTerm(roomId, { term: 'More' }), /is full/)
  room.calls.getGlossary = glossary
  t.is(
    await counted(room.base.view, 'glossary-changes'),
    2,
    'a term kept twice or removed when not there writes nothing'
  )
})

test('an edit, a name and the prompt refuse what is not theirs', (t) => {
  t.exception(() => lineEditOf({ callId: CALL, speaker: KEY, startMs: -1, text: 'ok' }), /startMs/)
  const name = { callId: CALL, speaker: KEY, voice: 1, name: 'Bo' }
  t.exception(() => speakerNameOf({ ...name, callId: 'x' }), /callId/)
  t.exception(() => speakerNameOf({ ...name, speaker: 'nope' }), /speaker/)
  t.is(promptOf('QVAC'), '', 'terms that are no list are none')
  t.is(spelled('qvac', null), 'qvac')
})

test('should need an identity to correct a transcript or name its voices, and keep no glossary in a secure room', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm)
  const roomId = await account.roomList.addRoom('Design', { at: 1 })
  const line = { callId: CALL, speaker: b4a.toString(KEY, 'hex'), startMs: 0, text: 'Hi.' }
  await t.exception(account.tasks.editLine(roomId, line), /Corrections need an identity/)
  const segments = [{ startMs: 0, endMs: 900, text: 'Hi', lang: 'en', voice: 1 }]
  await t.exception(
    account.tasks.addVoices(roomId, { callId: CALL, segments }),
    /Voices need an identity/
  )

  const { account: secure } = await openSecure(t, swarm)
  const room = await secure.roomList.addRoom('Private', { at: 1 }, { secure: true, capacity: 2 })
  t.alike(await secure.tasks.getGlossary(room), [])
})
