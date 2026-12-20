const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const Session = require('../workers/lib/session')
const createIPCHandler = require('../workers/lib/ipc')
const { Recordings } = require('../workers/lib/recordings')
const { recordingChunk, recordingIdOf, studioOf } = require('../workers/lib/rules')
const { SPARE, NO_SPACE } = require('../workers/lib/bigfiles')
const { createSwarms, newIdentity, memoryWords, storage } = require('./helpers')

const ROOM = 'room-a'
const CALL = '000001700000000-abcdef01'
const ID = /^\d{15}-[0-9a-f]{8}$/
const base64 = (text) => b4a.toString(b4a.from(text), 'base64')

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
      ended: false,
      source: 'call',
      host: null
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
  await new Promise((resolve) => setTimeout(resolve, 2))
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
  await new Promise((resolve) => setTimeout(resolve, 2))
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

  const both = await start(store)
  const [ended, all] = await Promise.all([store.end(ROOM, both.id), store.endAll()])
  t.is(ended.ended, true)
  t.alike(all, { rooms: new Set([ROOM]), failed: [] })
})

test('should keep a studio take of each source beside the call’s recording', async (t) => {
  const { dir, space, store } = await recordings(t)
  const host = 'ab'.repeat(32)
  const call = await start(store)
  const camera = await start(store, { name: 'camera', source: 'camera', host })
  const screen = await start(store, { name: 'screen', source: 'screen', host })
  t.alike([camera.source, camera.host, screen.source], ['camera', host, 'screen'])
  t.is(call.host, null)
  t.ok(store.recordingIn(ROOM, 'camera'))
  await t.exception(start(store, { source: 'camera', host }), /recording this call already/)
  await store.end(ROOM, camera.id)
  t.absent(store.recordingIn(ROOM, 'camera'))
  t.ok(store.recordingIn(ROOM), 'the call and the screen still record')

  const meta = path.join(dir, call.id, 'meta.json')
  const { source, host: none, ...old } = JSON.parse(await fs.promises.readFile(meta, 'utf8'))
  await fs.promises.writeFile(meta, JSON.stringify(old))
  const again = new Recordings(dir, { statfs: space.statfs })
  const listed = await again.list()
  t.alike(listed.map((one) => [one.source, one.host]).sort(), [
    ['call', null],
    ['camera', host],
    ['screen', host]
  ])
})

test('rules: a studio take’s mark on its message', (t) => {
  const host = 'ab'.repeat(32)
  const take = { host, callId: CALL, source: 'camera', offset: 0 }
  t.alike(studioOf(take), take)
  t.alike(studioOf({ ...take, source: 'screen', offset: 90, extra: 1 }), {
    ...take,
    source: 'screen',
    offset: 90
  })
  t.is(studioOf(null), null)
  t.is(studioOf({ ...take, host: 'AB'.repeat(32) }), null)
  t.is(studioOf({ ...take, callId: 'x' }), null)
  t.is(studioOf({ ...take, source: 'call' }), null, 'a take is of one source of its own')
  t.alike(studioOf({ ...take, offset: -1 }), { ...take, offset: -1 }, 'a clock behind the call’s')
  t.is(studioOf({ ...take, offset: 1.5 }), null)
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

async function openAccount(t, swarm, identity, { records = true } = {}) {
  const dir = await storage(t)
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

  const file = await a.transfers.addFilePath(roomA, ended.path)
  t.is(file.name, 'Design review.webm')
  t.is(file.type, 'video/webm')
  t.is(file.size, 4)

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

  t.is((await a.roomSettings.getRecordings()).length, 2)
  await t.exception(
    b.roomSettings.endRecording(roomB, recording.id),
    /Recording not found/,
    'not b’s'
  )
  await a.roomSettings.leaveRoom(roomA)
  t.alike(await a.roomSettings.getRecordings(), [], 'purged with the room')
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
  t.alike(Object.keys(started).sort(), ['host', 'id', 'offset', 'path', 'roomId', 'source', 'type'])
  t.is(started.source, 'call')
  t.is(started.host, null)
  t.is(started.type, 'recording-started')
  t.ok(started.path.endsWith('Standup.webm'))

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
    offset: started.offset,
    source: 'call',
    host: null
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
    [['at', 'callId', 'ended', 'host', 'id', 'name', 'offset', 'path', 'roomId', 'size', 'source']]
  )

  t.alike(await ask({ type: 'recording-discard', roomId: roomA, id }), [
    { type: 'recording-discarded', roomId: roomA, id }
  ])
  t.alike((await ask({ type: 'get-recordings' }))[0].recordings, [])
  const [gone] = await ask({ type: 'recording-end', roomId: roomA, id })
  t.is(gone.message, 'Recording not found')
  const [badId] = await ask({ type: 'recording-discard', roomId: roomA, id: '..' })
  t.is(badId.message, 'id must be a recording id')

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
  const dir = await storage(t)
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

const studioOfIn = (roomId, key, on) => (id, people) =>
  id === roomId && people.some((person) => person.key === key && person.studio === on)

test('should record each one’s own sources for a studio host, and send them to it', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoInCall(t)
  await t.exception(a.roomSettings.startStudio(roomA), /Join the call first/)
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  const sameCall = () => a._live.get(roomA).call?.id === b._live.get(roomB).call?.id
  while (!sameCall()) await new Promise((resolve) => setTimeout(resolve, 20))
  const callId = a._live.get(roomA).call.id

  const take = (account, roomId, host, source = 'camera') =>
    account.roomSettings.startRecording(roomId, 'me', { source, host })
  await t.exception(take(b, roomB, idA.hex), /This studio recording is over/, 'none on yet')
  await t.exception(take(a, roomA, idA.hex), /This studio recording is over/)
  await t.exception(a.roomSettings.startRecording(roomA, 'x', { source: 'mic' }), /source must be/)

  const seen = next(b, 'call', studioOfIn(roomB, idA.hex, true))
  const ownStudio = (on) => (id, people) =>
    id === roomA && people.some((person) => person.me && person.studio === on)
  const shown = next(a, 'call', ownStudio(true))
  await a.roomSettings.startStudio(roomA)
  await seen
  await shown
  t.pass('A’s own window sees its studio on')
  t.pass('B sees A’s studio recording')
  t.ok(a._live.get(roomA).presence.studio)
  const mine = await take(a, roomA, idA.hex)
  t.is(mine.source, 'camera')
  await t.exception(take(b, roomB, idB.hex), /This studio recording is over/, 'B hosts none')

  const recording = next(a, 'call', recordingOf(roomA, idB.hex, true))
  const theirs = await take(b, roomB, idA.hex)
  const screen = await take(b, roomB, idA.hex, 'screen')
  await recording
  t.pass('A sees B record its take')
  t.alike([theirs.host, theirs.callId, screen.source], [idA.hex, callId, 'screen'])
  await t.exception(take(b, roomB, idA.hex), /recording this call already/)
  const call = await b.roomSettings.startRecording(roomB, 'the call', { host: idA.hex })
  t.is(call.source, 'call', 'the call’s own recording beside the takes')
  t.is(call.host, null, 'a call’s recording is nobody’s take')

  await b.roomSettings.addRecordingChunk(roomB, theirs.id, b4a.from('webm'))
  const ended = await b.roomSettings.endRecording(roomB, theirs.id)
  t.alike([ended.source, ended.host], ['camera', idA.hex])

  const studio = { host: idA.hex, callId, source: 'camera', offset: ended.offset }
  const file = await b.transfers.addFilePath(roomB, ended.path)
  await t.exception(
    b.transfers.addFiles(roomB, { text: '', files: [file], studio: { ...studio, source: 'call' } }),
    /studio must name/
  )
  const arrived = next(a, 'messages', (id, messages) => messages.some((message) => message.studio))
  await b.transfers.addFiles(roomB, { text: '', files: [file], studio })
  const [, messages] = await arrived
  t.alike(messages.find((message) => message.studio).studio, studio)

  await b.roomSettings.startStudio(roomB)
  await a.roomSettings.setRecordingRule(roomA, 'owner')
  while ((await b.roomSettings.getRecordingRule(roomB)).who !== 'owner') {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  await t.exception(b.roomSettings.startStudio(roomB), /rule doesn't let you record/)
  await t.exception(take(a, roomA, idB.hex), /This studio recording is over/, 'B may not host')
  await t.exception(take(b, roomB, idB.hex), /This studio recording is over/, 'nor take for itself')
  b.roomSettings.stopStudio(roomB)

  const off = next(b, 'call', studioOfIn(roomB, idA.hex, false))
  const hidden = next(a, 'call', ownStudio(false))
  const stopped = take(a, roomA, idA.hex)
  a.roomSettings.stopStudio(roomA)
  await t.exception(stopped, /This studio recording is over/, 'a studio stopped while it checked')
  await off
  await hidden
  await t.exception(take(b, roomB, idA.hex), /This studio recording is over/, 'over')
  const again = next(b, 'call', studioOfIn(roomB, idA.hex, true))
  await a.roomSettings.startStudio(roomA)
  await again
  const late = take(b, roomB, idA.hex)
  const bLeft = b.calls.leaveCall(roomB)
  await t.exception(late, /Join the call first/, 'a take whose call was left while it checked')
  await bLeft
  const lateStudio = a.roomSettings.startStudio(roomA)
  const aLeft = a.calls.leaveCall(roomA)
  await t.exception(lateStudio, /Join the call first/, 'a studio whose call was left meanwhile')
  await aLeft
  t.absent(a._live.get(roomA).presence.studio, 'leaving the call ends it')
})

test('ipc: the window turns a studio recording on and off, and records a take', async (t) => {
  const { a, idA, roomA } = await twoInCall(t)
  const sent = []
  const handle = createIPCHandler({
    session: { account: a, requireAccount: () => a },
    write: (data) => sent.push(JSON.parse(data)),
    announce: () => Promise.resolve()
  })
  const ask = async (msg) => {
    const before = sent.length
    await handle(JSON.stringify(msg))
    return sent.slice(before)
  }
  const [refused] = await ask({ type: 'studio-start', roomId: roomA })
  t.alike(refused, {
    type: 'error',
    request: 'studio-start',
    roomId: roomA,
    message: 'Join the call first'
  })
  a.calls.joinCall(roomA)
  t.alike(await ask({ type: 'studio-start', roomId: roomA }), [
    { type: 'studio', roomId: roomA, on: true }
  ])
  const msg = {
    type: 'recording-start',
    roomId: roomA,
    name: 'Me',
    source: 'camera',
    host: idA.hex
  }
  const [started] = await ask(msg)
  t.alike([started.type, started.source, started.host], ['recording-started', 'camera', idA.hex])
  t.alike(await ask(msg), [
    {
      type: 'error',
      request: 'recording-start',
      roomId: roomA,
      message: 'You are recording this call already',
      source: 'camera'
    }
  ])
  const [ended] = await ask({ type: 'recording-end', roomId: roomA, id: started.id })
  t.alike([ended.source, ended.host], ['camera', idA.hex])
  const file = await a.transfers.addFilePath(roomA, ended.path)
  const studio = { host: idA.hex, callId: ended.callId, source: 'camera', offset: ended.offset }
  const [added] = await ask({ type: 'add-files', roomId: roomA, text: '', files: [file], studio })
  t.is(added.type, 'files-added', 'sent with its mark')
  const [gone] = await ask({ type: 'recording-discard', roomId: roomA, id: ended.id })
  t.is(gone.type, 'recording-discarded')
  t.alike(await ask({ type: 'recording-end', roomId: roomA, id: ended.id }), [
    {
      type: 'error',
      request: 'recording-end',
      roomId: roomA,
      message: 'Recording not found',
      id: ended.id
    }
  ])
  t.alike(await ask({ type: 'studio-stop', roomId: roomA }), [
    { type: 'studio', roomId: roomA, on: false }
  ])

  await ask({ type: 'studio-start', roomId: roomA })
  await ask({ type: 'attach' })
  t.absent(a._live.get(roomA).presence.studio)
})
