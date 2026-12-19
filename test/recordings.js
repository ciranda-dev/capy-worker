// Recording a call: the pieces the window records go to this device's disk in order, kept
// across a crash, stopped when the disk fills up, saved elsewhere, discarded, and gone with their
// room; the account says who records in the call's roster, and the window drives it over IPC
const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const Session = require('../workers/lib/session')
const createIPCHandler = require('../workers/lib/ipc')
const { Recordings } = require('../workers/lib/recordings')
const { recordingChunk, recordingIdOf } = require('../workers/lib/rules')
const { SPARE, NO_SPACE } = require('../workers/lib/bigfiles')
const { createSwarms, newIdentity, memoryWords } = require('./helpers')

const ROOM = 'room-a'
const CALL = '000001700000000-abcdef01'
const ID = /^\d{15}-[0-9a-f]{8}$/
const base64 = (text) => b4a.toString(b4a.from(text), 'base64')

// A disk with `free` bytes available, which a test changes as it goes
function disk(free = 10 * SPARE) {
  const state = { free }
  state.statfs = async () => ({ bavail: state.free, bsize: 1 })
  return state
}

async function recordings(t, opts = {}) {
  const dir = path.join(await t.tmp(), 'recordings')
  const space = disk()
  return { dir, space, store: new Recordings(dir, { statfs: space.statfs, ...opts }) }
}

const start = (store, fields = {}) =>
  store.start({ roomId: ROOM, callId: CALL, offset: 1500, name: 'Weekly sync', ...fields })

test('rules: a recording’s id and its pieces, as a video message’s', (t) => {
  const id = '000001700000000-0a1b2c3d'
  t.alike(recordingChunk({ id, data: 'AAEC' }), { id, data: b4a.from([0, 1, 2]) })
  t.is(recordingIdOf({ id }), id)
  t.exception(() => recordingIdOf({ id: '../x' }), /id must be a recording id/)
  t.exception(() => recordingChunk({ id: 'nope', data: 'AAEC' }), /id must be a recording id/)
  t.exception(() => recordingChunk({ id, data: '' }), /base64 piece of video/)
  t.exception(() => recordingChunk({ id, data: 'not base64!' }), /base64 piece of video/)
  t.exception(() => recordingChunk({ id, data: 'A'.repeat(1500004) }), /base64 piece of video/)
})

test('should append the pieces in the order they came, even sent at once', async (t) => {
  const { dir, store } = await recordings(t)
  const recording = await start(store, { name: 'a/b‮.webm' })
  t.ok(ID.test(recording.id))
  t.is(recording.name, 'b.webm', 'a name cleaned, ending in .webm')
  t.is(recording.path, path.join(dir, recording.id, 'b.webm'))
  t.alike(
    { ...recording, id: null, path: null, at: null },
    {
      id: null,
      roomId: ROOM,
      name: 'b.webm',
      path: null,
      size: 0,
      callId: CALL,
      offset: 1500,
      at: null,
      ended: false
    }
  )
  t.ok(store.recordingIn(ROOM))
  await t.exception(start(store), /recording this call already/)
  t.is((await start(store, { roomId: 'room-b', name: 'other.WEBM' })).name, 'other.webm')

  const pieces = []
  for (let i = 0; i < 50; i++) pieces.push(b4a.from(`piece ${i};`))
  const kept = await Promise.all(pieces.map((piece) => store.append(ROOM, recording.id, piece)))
  t.ok(kept.every((one) => one === true))
  t.exception(() => store.append('room-b', recording.id, pieces[0]), /Recording not found/)

  const ended = await store.end(ROOM, recording.id)
  t.is(ended.ended, true)
  t.is(ended.size, b4a.concat(pieces).byteLength)
  t.alike(await fs.promises.readFile(recording.path), b4a.concat(pieces), 'in order')
  t.absent(store.recordingIn(ROOM))
  t.exception(() => store.append(ROOM, recording.id, pieces[0]), /Recording not found/)
  t.is((await start(store, { name: '.webm' })).name, 'file.webm', 'a new one in the room')
})

test('should list what a crash left, and end it', async (t) => {
  const { dir, space, store } = await recordings(t)
  t.alike(await store.list(), [], 'none yet, and no folder')
  const first = await start(store)
  await store.append(ROOM, first.id, b4a.from('kept'))
  await new Promise((resolve) => setTimeout(resolve, 2)) // ids order by their ms
  const second = await start(store, { roomId: 'room-b' })
  await store.end('room-b', second.id)
  await fs.promises.mkdir(path.join(dir, 'not-a-recording'))

  const again = new Recordings(dir, { statfs: space.statfs })
  const listed = await again.list()
  t.alike(
    listed.map(({ id, size, ended }) => [id, size, ended]),
    [
      [first.id, 4, false],
      [second.id, 0, true]
    ],
    'the oldest first'
  )
  t.exception(() => again.append(ROOM, first.id, b4a.from('more')), /Recording not found/)
  t.is((await again.end(ROOM, first.id)).ended, true, 'ended after the restart')
  t.is((await again.get(ROOM, first.id)).ended, true)
  await t.exception(again.end('room-b', first.id), /Recording not found/)
})

test('should end a recording whose call was left, or whose window went away', async (t) => {
  const { store } = await recordings(t)
  t.alike(await store.endAll(), { rooms: new Set(), failed: [] }, 'nothing open')
  const first = await start(store)
  store.leave(ROOM)
  t.absent(store.recordingIn(ROOM), 'the call was left')
  await new Promise((resolve) => setTimeout(resolve, 2)) // ids order by their ms
  const second = await start(store)
  t.ok(store.recordingIn(ROOM), 'a new call records again')

  store.append(ROOM, first.id, b4a.from('a'))
  store.append(ROOM, first.id, b4a.from('b'))
  const to = path.join(await t.tmp(), 'first.webm')
  await t.exception(store.save(ROOM, first.id, to), /Stop the recording first/, 'pieces may come')
  t.is((await store.end(ROOM, first.id)).size, 2, 'the pieces on their way were written')
  await store.save(ROOM, first.id, to)
  t.is(await fs.promises.readFile(to, 'utf8'), 'ab')

  await store.append(ROOM, second.id, b4a.from('c'))
  t.alike(await store.endAll(), { rooms: new Set([ROOM]), failed: [] }, 'the window went away')
  t.absent(store.recordingIn(ROOM))
  t.alike(
    (await store.list()).map(({ id, size, ended }) => [id, size, ended]),
    [
      [first.id, 2, true],
      [second.id, 1, true]
    ]
  )
  t.exception(() => store.append(ROOM, second.id, b4a.from('d')), /Recording not found/)

  // One whose folder is gone has nothing to end; one whose file is gone says why; neither keeps
  // the other open
  const gone = await start(store, { roomId: 'room-b' })
  const broken = await start(store, { roomId: 'room-c' })
  await fs.promises.rm(path.dirname(gone.path), { recursive: true })
  await t.exception(store.append('room-b', gone.id, b4a.from('x')), /ENOENT/, 'a piece not written')
  await fs.promises.rm(broken.path)
  const { rooms, failed } = await store.endAll()
  t.alike(rooms, new Set(['room-b', 'room-c']))
  t.is(failed.length, 1)
  t.ok(failed[0].startsWith(broken.id + ': '), 'names the recording that failed')
  t.absent(store.recordingIn('room-b') || store.recordingIn('room-c'))

  // the page's Stop and a new page's attach at once: one end
  const both = await start(store)
  const [ended, all] = await Promise.all([store.end(ROOM, both.id), store.endAll()])
  t.is(ended.ended, true)
  t.alike(all, { rooms: new Set([ROOM]), failed: [] })
})

test('should stop taking pieces once the disk is down to its spare', async (t) => {
  const { space, store } = await recordings(t)
  space.free = SPARE - 1
  await t.exception(start(store), new RegExp(NO_SPACE))
  t.absent(store.recordingIn(ROOM), 'nothing started')
  t.alike(await store.list(), [])

  space.free = SPARE + 10
  const recording = await start(store)
  t.ok(await store.append(ROOM, recording.id, b4a.from('0123456789')))
  space.free = SPARE
  t.absent(await store.append(ROOM, recording.id, b4a.from('x')), 'full')
  space.free = 10 * SPARE
  t.absent(await store.append(ROOM, recording.id, b4a.from('y')), 'and it stays stopped')
  t.is((await store.end(ROOM, recording.id)).size, 10)
})

test('should save a copy, discard a recording and purge a room’s', async (t) => {
  const { dir, store } = await recordings(t)
  const recording = await start(store)
  await store.append(ROOM, recording.id, b4a.from('webm bytes'))
  const to = path.join(await t.tmp(), 'call.webm')
  await t.exception(store.save(ROOM, recording.id, to), /Stop the recording first/)
  await store.end(ROOM, recording.id)
  await store.save(ROOM, recording.id, to)
  t.is(await fs.promises.readFile(to, 'utf8'), 'webm bytes')
  t.ok(fs.existsSync(recording.path), 'the recording stays')
  await t.exception(store.save('room-b', recording.id, to), /Recording not found/)

  await t.exception(store.discard(ROOM, '../' + recording.id), /Recording not found/)
  await store.discard(ROOM, recording.id)
  t.absent(fs.existsSync(path.join(dir, recording.id)), 'its folder is gone')
  await t.exception(store.discard(ROOM, recording.id), /Recording not found/)

  // one still recording goes too, after the pieces already sent
  const open = await start(store)
  const writing = store.append(ROOM, open.id, b4a.from('last'))
  await store.discard(ROOM, open.id)
  t.ok(await writing)
  t.absent(store.recordingIn(ROOM))

  const a = await start(store)
  await store.end(ROOM, a.id)
  const b = await start(store)
  const other = await start(store, { roomId: 'room-b' })
  await store.purgeRoom(ROOM)
  t.alike(
    (await store.list()).map((one) => one.id),
    [other.id],
    'only the other room’s is left'
  )
  t.absent(store.recordingIn(ROOM))
  t.ok(b.id)
})

// Accounts, as main.js builds them --------------------------------------------------------

async function openAccount(t, swarm, identity, { records = true } = {}) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    keysDir: dir + '-keys',
    recordingsDir: records ? path.join(dir + '-recordings', identity.hex) : null
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return account
}

function next(emitter, name, filter = () => true) {
  return new Promise((resolve) => {
    emitter.on(name, function onevent(...args) {
      if (!filter(...args)) return
      emitter.removeListener(name, onevent)
      resolve(args)
    })
  })
}

async function twoInCall(t) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = await openAccount(t, swarmA, idA)
  const b = await openAccount(t, swarmB, idB)
  await a.roomList.setProfile({ name: 'lia', look: 2, status: '' })
  await b.roomList.setProfile({ name: 'victor', look: 1, status: '' })
  const roomA = await a.roomList.addRoom('Design', { at: 1 })
  const roomB = await b.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  return { a, b, idA, idB, roomA, roomB }
}

const recordingOf = (roomId, key, on) => (id, people) =>
  id === roomId && people.some((person) => person.key === key && person.recording === on)

test('should record the call you’re in, and say so to everyone in it', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoInCall(t)
  await t.exception(a.roomSettings.startRecording(roomA, 'x'), /Join the call first/)
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  // two calls started at once merge into one id: record that one
  const sameCall = () => a._live.get(roomA).call?.id === b._live.get(roomB).call?.id
  while (!sameCall()) await new Promise((resolve) => setTimeout(resolve, 20))

  const seen = next(b, 'call', recordingOf(roomB, idA.hex, true))
  const mine = next(a, 'call', recordingOf(roomA, idA.hex, true))
  const recording = await a.roomSettings.startRecording(roomA, 'Design review')
  await seen
  await mine
  t.pass('A and B see A record')
  t.is(recording.callId, a._live.get(roomA).call.id)
  t.ok(recording.offset >= 0 && recording.offset < 60000, 'ms since the call began')
  await t.exception(a.roomSettings.startRecording(roomA, 'again'), /recording this call already/)

  await a.roomSettings.addRecordingChunk(roomA, recording.id, b4a.from('webm'))
  const stopped = next(b, 'call', recordingOf(roomB, idA.hex, false))
  const ended = await a.roomSettings.endRecording(roomA, recording.id)
  await stopped
  t.is(ended.size, 4)
  t.alike(
    (await a.roomSettings.getRecordings()).map(({ id, ended }) => [id, ended]),
    [[recording.id, true]]
  )

  // Send to the room: the window hands its path to file-add, as any file
  const file = await a.transfers.addFilePath(roomA, ended.path)
  t.is(file.name, 'Design review.webm')
  t.is(file.type, 'video/webm')
  t.is(file.size, 4)

  // Discarding one stops the flag too, and leaving the call does
  const second = await a.roomSettings.startRecording(roomA, 'second')
  t.ok(a._live.get(roomA).presence.recording)
  await a.roomSettings.discardRecording(roomA, second.id)
  t.absent(a._live.get(roomA).presence.recording, 'discarded')
  const third = await a.roomSettings.startRecording(roomA, 'third')
  await a.calls.leaveCall(roomA)
  t.absent(a._live.get(roomA).presence.recording, 'left the call')
  t.ok(
    await a.roomSettings.addRecordingChunk(roomA, third.id, b4a.from('late')),
    'a piece on its way still goes'
  )
  a.calls.joinCall(roomA)
  const fourth = await a.roomSettings.startRecording(roomA, 'fourth')
  t.is((await a.roomSettings.endRecording(roomA, third.id)).size, 4)
  t.ok(a._live.get(roomA).presence.recording, 'the one recording now still shows')
  await a.roomSettings.discardRecording(roomA, fourth.id)
  const savedTo = path.join(await t.tmp(), 'third.webm')
  await a.roomSettings.saveRecording(roomA, third.id, savedTo)
  t.is(await fs.promises.readFile(savedTo, 'utf8'), 'late')

  // Leaving the room deletes its recordings
  t.is((await a.roomSettings.getRecordings()).length, 2)
  await t.exception(
    b.roomSettings.endRecording(roomB, recording.id),
    /Recording not found/,
    'not b’s'
  )
  await a.roomSettings.leaveRoom(roomA)
  t.alike(await a.roomSettings.getRecordings(), [], 'purged with the room')
  // one left open in a room no longer here ends with nobody to tell
  const stray = await a.recordings.start({ roomId: roomA, callId: CALL, offset: 0, name: 'x' })
  await a.roomSettings.endRecordings()
  t.is((await a.recordings.get(roomA, stray.id)).ended, true)
})

test('ipc: the window records, saves, discards and lists', async (t) => {
  const { a, roomA } = await twoInCall(t)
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

  const [refused] = await ask({ type: 'recording-start', roomId: roomA, name: 'x' })
  t.alike(refused, {
    type: 'error',
    request: 'recording-start',
    roomId: roomA,
    message: 'Join the call first'
  })
  a.calls.joinCall(roomA)
  const [started] = await ask({ type: 'recording-start', roomId: roomA, name: 'Standup' })
  const { id } = started
  t.alike(Object.keys(started).sort(), ['id', 'offset', 'path', 'roomId', 'type'])
  t.is(started.type, 'recording-started')
  t.ok(started.path.endsWith('Standup.webm'))

  // pieces sent without waiting, as the pipe delivers them
  const writes = []
  for (let i = 0; i < 20; i++) {
    writes.push(
      handle(JSON.stringify({ type: 'recording-chunk', roomId: roomA, id, data: base64(`${i},`) }))
    )
  }
  await Promise.all(writes)
  const [bad] = await ask({ type: 'recording-chunk', roomId: roomA, id, data: '!' })
  t.is(bad.message, 'data must be a base64 piece of video')

  const [ended] = await ask({ type: 'recording-end', roomId: roomA, id })
  const order = Array.from({ length: 20 }, (_, i) => `${i},`).join('')
  t.is(await fs.promises.readFile(ended.path, 'utf8'), order, 'in order')
  t.alike(ended, {
    type: 'recording-ended',
    roomId: roomA,
    id,
    path: started.path,
    name: 'Standup.webm',
    size: order.length,
    callId: a._live.get(roomA).call.id,
    offset: started.offset
  })

  const to = path.join(await t.tmp(), 'saved.webm')
  t.alike(await ask({ type: 'recording-save', roomId: roomA, id, path: to }), [
    { type: 'recording-saved', roomId: roomA, id, path: to }
  ])
  t.is(await fs.promises.readFile(to, 'utf8'), order)
  const [relative] = await ask({ type: 'recording-save', roomId: roomA, id, path: 'saved.webm' })
  t.is(relative.message, 'path must be the absolute path of a file')

  const [listed] = await ask({ type: 'get-recordings' })
  t.is(listed.type, 'recordings')
  t.alike(
    listed.recordings.map((one) => Object.keys(one).sort()),
    [['at', 'callId', 'ended', 'id', 'name', 'offset', 'path', 'roomId', 'size']]
  )

  t.alike(await ask({ type: 'recording-discard', roomId: roomA, id }), [
    { type: 'recording-discarded', roomId: roomA, id }
  ])
  t.alike((await ask({ type: 'get-recordings' }))[0].recordings, [])
  const [gone] = await ask({ type: 'recording-end', roomId: roomA, id })
  t.is(gone.message, 'Recording not found')
  const [badId] = await ask({ type: 'recording-discard', roomId: roomA, id: '..' })
  t.is(badId.message, 'id must be a recording id')

  // the disk fills up: the piece isn't kept, and the window is told
  const [next] = await ask({ type: 'recording-start', roomId: roomA, name: 'full' })
  a.recordings.statfs = async () => ({ bavail: 0, bsize: 1 })
  t.alike(await ask({ type: 'recording-chunk', roomId: roomA, id: next.id, data: base64('x') }), [
    { type: 'recording-full', roomId: roomA, id: next.id }
  ])
})

test('ipc: a window opened again ends the recording the one before held', async (t) => {
  const { a, roomA } = await twoInCall(t)
  const sent = []
  const warned = []
  const handle = createIPCHandler({
    session: { account: a, requireAccount: () => a },
    write: (data) => sent.push(JSON.parse(data)),
    announce: () => Promise.resolve(sent.push({ type: 'announced' })),
    warn: (line) => warned.push(line)
  })
  const ask = async (msg) => {
    const before = sent.length
    await handle(JSON.stringify(msg))
    return sent.slice(before)
  }
  a.calls.joinCall(roomA)
  const [{ id }] = await ask({ type: 'recording-start', roomId: roomA, name: 'Standup' })
  await ask({ type: 'recording-chunk', roomId: roomA, id, data: base64('kept') })
  t.ok(a._live.get(roomA).presence.recording)

  t.alike(await ask({ type: 'attach' }), [{ type: 'announced' }], 'reloaded')
  t.absent(a._live.get(roomA).presence.recording, 'nobody sees it record any more')
  const [listed] = await ask({ type: 'get-recordings' })
  t.alike(
    listed.recordings.map(({ id, size, ended }) => [id, size, ended]),
    [[id, 4, true]]
  )
  const to = path.join(await t.tmp(), 'kept.webm')
  t.alike(await ask({ type: 'recording-save', roomId: roomA, id, path: to }), [
    { type: 'recording-saved', roomId: roomA, id, path: to }
  ])
  const [again] = await ask({ type: 'recording-start', roomId: roomA, name: 'again' })
  t.is(again.type, 'recording-started', 'it records again')

  // its file went missing: the end fails, the page is still answered and the log says why
  await fs.promises.rm(again.path)
  t.alike(await ask({ type: 'attach' }), [{ type: 'announced' }])
  t.absent(a._live.get(roomA).presence.recording, 'nobody sees it record')
  t.is(warned.length, 1)
  t.ok(warned[0].startsWith('attach: Could not end recording ' + again.id), warned[0])
})

test('a device that keeps no recordings lists none, ends none and records none', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const a = await openAccount(t, swarm, await newIdentity(), { records: false })
  const roomA = await a.roomList.addRoom('Solo', { at: 1 })
  t.alike(await a.roomSettings.getRecordings(), [])
  await a.roomSettings.endRecordings()
  a.calls.joinCall(roomA)
  await t.exception(
    a.roomSettings.startRecording(roomA, 'x'),
    /Calls are not recorded on this device/
  )
})

test('should keep each identity’s recordings in a folder of its own', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const store = new Corestore(dir)
  const recordingsDir = path.join(dir, 'recordings')
  const session = new Session(store, swarm, memoryWords(), { recordingsDir })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  session.newWords()
  await session.create({ name: 'ana', look: 0 })
  t.is(session.account.recordings.dir, path.join(recordingsDir, session.me.key))
})
