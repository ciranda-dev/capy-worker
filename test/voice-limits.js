// Voice messages: 5 minutes at most, and what their pieces may weigh, held on every
// device, whoever sent them. A peer here may run a modified app: it writes what an honest one never
// would (an 8-minute voice message, a 30 MB one, pieces that lie about their size), and the honest
// device refuses it and fetches nothing of it
const RoomMedia = require('../workers/lib/room-media')
const test = require('brittle')
const b4a = require('b4a')
const path = require('path')
const crypto = require('crypto')
const Corestore = require('corestore')
const Dispatch = require('../spec/dispatch')
const Account = require('../workers/lib/account')
const { fragmentId } = require('../workers/lib/checks')
const { MAX_VOICE_BYTES, MAX_VOICE_PIECES } = require('../workers/lib/rules')
const { createSwarms, newIdentity, linkKeys } = require('./helpers')

const MB = 1e6
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, what = 'it', ms = 60000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await sleep(25)
  }
}

async function openUser(t, swarm) {
  const dir = await t.tmp()
  const store = new Corestore(path.join(dir, 'app'))
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const account = new Account(store.namespace('account'), swarm, {
    identity: await newIdentity(),
    keysDir: dir + '-keys'
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return { dir, store, account }
}

async function pair(t) {
  const swarms = await createSwarms(t, 2)
  const a = await openUser(t, swarms[0])
  const b = await openUser(t, swarms[1])
  const roomA = await a.account.roomList.addRoom('Voices', { at: 1 })
  const [{ invite }] = await a.account.roomList.getRooms()
  const roomB = await b.account.roomList.joinRoom(invite)
  linkKeys(t, a.account.roomOpen._room(roomA))
  linkKeys(t, b.account.roomOpen._room(roomB))
  a.room = a.account.roomOpen._room(roomA)
  b.room = b.account.roomOpen._room(roomB)
  return { a, b, roomA, roomB }
}

// A modified app's voice message: its pieces written straight into the clip's own core, and their
// records and its end as it likes (`declare` changes what each piece's record says it is)
async function forged(room, { pieces, end, declare = (blob) => blob }) {
  const clipId = await room.clips.addClip({ at: Date.now(), kind: 'voice' })
  const clip = room._clips.get(clipId)
  room._clips.delete(clipId)
  clip.release()
  for (let i = 0; i < pieces.length; i++) {
    const id = await clip.blobs.put(pieces[i])
    const blob = declare({ key: clip.key, ...id }, i)
    const info = { clip: clipId, fragIdx: i }
    await room._append(
      Dispatch.encode('@capy/add-video', { id: fragmentId(clipId, i), blob, info })
    )
  }
  const info = { clip: clipId, fragIdx: pieces.length, end: true, ...end }
  await room._append(
    Dispatch.encode('@capy/add-video', { id: fragmentId(clipId, pieces.length), blob: {}, info })
  )
  return { clipId, key: clip.key }
}

// The honest device has the message, its key, and has applied all of it
async function arrived(b, clipId, done = true) {
  await until(async () => {
    const message = await b.room.getMessage(clipId)
    return message && !message.locked && (await b.room.clips.getClip(clipId)).done === done
  }, 'the voice message')
}

// Nothing of the clip is on this device
async function nothingHere(t, b, clipId, key) {
  t.alike((await b.room.space.fileSpace(clipId)).blocks, 0, 'no block of it here')
  const core = b.room.media.get(key)?.core
  t.is(core ? core.contiguousLength : 0, 0, 'nothing downloaded')
}

test('should take an honest voice message of up to 5 minutes, an older app’s too', async (t) => {
  const { a, b, roomA, roomB } = await pair(t)
  const clipId = await a.account.transfers.startClip(roomA, { kind: 'voice' })
  await a.account.transfers.addClipChunk(roomA, clipId, crypto.randomBytes(200 * 1000))
  // an app before 1.0.12 stopped at 5:00 too, a little late: still taken
  await a.account.transfers.endClip(roomA, clipId, { duration: 300400, waveform: [10, 50] })
  await arrived(b, clipId)
  const clip = await b.account.transfers.getClip(roomB, clipId)
  t.is(clip.fragments.length, 1)
  t.alike(clip.meta, { duration: 300400, waveform: [10, 50] })
  t.absent(clip.refused)
  const status = await b.account.transfers.watchFiles(roomB, clipId)
  t.not(status.state, 'refused')
  await until(async () => (await b.room.space.fileSpace(clipId)).blocks > 0, 'it comes')

  // and this app records no more than a voice message holds
  const big = await a.account.transfers.startClip(roomA, { kind: 'voice' })
  for (let i = 0; i < 7; i++) {
    await a.account.transfers.addClipChunk(roomA, big, crypto.randomBytes(MB))
  }
  await t.exception(
    a.account.transfers.addClipChunk(roomA, big, crypto.randomBytes(1.5 * MB)),
    /Voice messages are up to 5 minutes/
  )
  // (the pipe refuses a longer one, ipc.js; one that got past it is refused by apply, here too)
  await a.account.transfers.endClip(roomA, big, { duration: 6 * 60 * 1000, waveform: [] })
  t.is((await a.account.transfers.getClip(roomA, big)).refused, 'long')
})

test('should refuse an 8-minute voice message on every device, and fetch nothing of it', async (t) => {
  const { a, b, roomA, roomB } = await pair(t)
  const { clipId, key } = await forged(a.room, {
    pieces: [crypto.randomBytes(100 * 1000)],
    end: { duration: 8 * 60 * 1000, waveform: [1] }
  })
  await until(async () => (await b.room.clips.getClip(clipId)).refused, 'the refusal')
  for (const [user, roomId] of [
    [a, roomA],
    [b, roomB]
  ]) {
    const clip = await user.account.transfers.getClip(roomId, clipId)
    t.is(clip.refused, 'long', 'past 5 minutes, on every device')
    t.alike(clip.fragments, [], 'nothing to fetch')
  }
  const status = await b.account.transfers.watchFiles(roomB, clipId)
  t.is(status.state, 'refused')
  await sleep(500)
  await nothingHere(t, b, clipId, key)
})

test('should refuse a 30 MB voice message, and one heavier than its length allows', async (t) => {
  const { a, b, roomB } = await pair(t)
  const pieces = []
  for (let i = 0; i < 30; i++) pieces.push(crypto.randomBytes(MB))
  const thirty = await forged(a.room, { pieces, end: { duration: 280000, waveform: [] } })
  // 2 MB said to be 10 seconds of voice
  const fast = await forged(a.room, {
    pieces: [crypto.randomBytes(MB), crypto.randomBytes(MB)],
    end: { duration: 10000, waveform: [] }
  })
  // a piece that names many more blocks than its bytes need
  const blocks = await forged(a.room, {
    pieces: [crypto.randomBytes(MB)],
    end: { duration: 60000, waveform: [] },
    declare: (blob) => ({ ...blob, byteLength: 6000 })
  })
  for (const { clipId, key } of [thirty, fast, blocks]) {
    await until(async () => (await b.room.clips.getClip(clipId)).refused, 'the refusal')
    t.is((await b.account.transfers.getClip(roomB, clipId)).refused, 'big')
    t.is((await b.account.transfers.watchFiles(roomB, clipId)).state, 'refused')
    await nothingHere(t, b, clipId, key)
  }
  t.ok(MAX_VOICE_BYTES < 30 * MB)
})

test('should refuse a voice message of too many pieces', async (t) => {
  const { a, b, roomB } = await pair(t)
  const pieces = []
  for (let i = 0; i <= MAX_VOICE_PIECES; i++) pieces.push(b4a.from('opus' + i))
  const { clipId } = await forged(a.room, { pieces, end: { duration: 280000, waveform: [] } })
  await until(async () => (await b.room.clips.getClip(clipId)).refused, 'the refusal', 120000)
  t.is((await b.account.transfers.getClip(roomB, clipId)).refused, 'big')
})

test('should measure what a voice message really weighs, whatever its pieces say', async (t) => {
  const { a, b, roomB } = await pair(t)
  // Its own core holds 9 MB, its records say 6 KB
  const pieces = [crypto.randomBytes(9 * MB)]
  const { clipId, key } = await forged(a.room, {
    pieces,
    end: { duration: 60000, waveform: [] },
    declare: (blob) => ({ ...blob, byteLength: 6000, blockLength: 1 })
  })
  await arrived(b, clipId)
  t.absent((await b.room.clips.getClip(clipId)).refused, 'what it says is a voice message')
  await b.account.transfers.getClip(roomB, clipId) // opens its core here
  await until(() => b.room.media.get(key)?.core.length > 0, 'its length')
  const status = await b.account.transfers.watchFiles(roomB, clipId)
  t.is(status.state, 'refused', 'its core is heavier than a voice message')
  t.is((await b.account.transfers.getClip(roomB, clipId)).refused, 'big', 'refused here')
  await nothingHere(t, b, clipId, key)
})

test('should stop an older voice message heavier than it says as its blocks come', async (t) => {
  const { a, b, roomB } = await pair(t)
  // An app before 9.2: the message in the clear, its pieces in the writer's own blobs core. A
  // modified one writes blocks of 1 MB and says each piece is 500 KB
  const clipId = '000000000000007-55555555'
  await a.room._append(
    Dispatch.encode('@capy/add-message', {
      id: clipId,
      text: 'Voice message',
      info: { at: 7, clip: true, kind: 'voice' },
      proof: null
    })
  )
  const core = a.room.blobs.core
  const key = require('hypercore-id-encoding').normalize(core.key)
  for (let i = 0; i < 9; i++) {
    const blockOffset = core.length
    const byteOffset = core.byteLength
    await core.append(crypto.randomBytes(MB))
    const blob = {
      key,
      blockOffset,
      blockLength: 1,
      byteOffset,
      byteLength: 500000,
      encrypted: true
    }
    const info = { clip: clipId, fragIdx: i }
    await a.room._append(
      Dispatch.encode('@capy/add-video', { id: fragmentId(clipId, i), blob, info })
    )
  }
  const end = { clip: clipId, fragIdx: 9, end: true, duration: 240000, waveform: [] }
  await a.room._append(
    Dispatch.encode('@capy/add-video', { id: fragmentId(clipId, 9), blob: {}, info: end })
  )
  await arrived(b, clipId)
  t.absent((await b.room.clips.getClip(clipId)).refused, '4.5 MB, as its records say')
  const said = []
  b.account.on('file-progress', (roomId, id, status) => id === clipId && said.push(status.state))
  await b.account.transfers.watchFiles(roomB, clipId)
  await until(() => said.includes('refused'), 'the refusal')
  t.ok(said.includes('refused'), 'stopped once more than a voice message came')
  await until(async () => (await b.room.space.fileSpace(clipId)).blocks === 0, 'what came to go')
  t.is((await b.account.transfers.getClip(roomB, clipId)).refused, 'big')
})

test('should say a voice message is refused before its key comes', async (t) => {
  const self = (refused) => ({
    room: {
      getMessage: () => Promise.resolve({ locked: true, info: { clip: true, kind: 'voice' } })
    },
    _voiceRefused: () => Promise.resolve(refused)
  })
  t.alike(await RoomMedia.prototype.fileParts.call(self('long'), 'x'), {
    parts: [],
    locked: false,
    pending: false,
    refused: 'long'
  })
  t.alike(await RoomMedia.prototype.fileParts.call(self(null), 'x'), {
    parts: [],
    locked: true,
    pending: false
  })
})
