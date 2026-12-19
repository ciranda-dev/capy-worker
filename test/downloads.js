// Download automatically: with the switch off a device keeps receiving the room's
// text, stickers and GIFs (of at most 8 MB, checked to be GIFs), and fetches nothing else of an
// attachment until its card's Download: measured on its disk (the blocks it holds, each core's
// contiguousLength). On, as before, but a sender's clips come by themselves only so many a minute
const test = require('brittle')
const fs = require('fs')
const b4a = require('b4a')
const path = require('path')
const crypto = require('crypto')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const { Pace, isGif, isGifMessage, GIF_CAP } = require('../workers/lib/fetching')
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

async function openUser(t, swarm, { downloads = true } = {}) {
  const dir = await t.tmp()
  const store = new Corestore(path.join(dir, 'app'))
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const account = new Account(store.namespace('account'), swarm, {
    identity: await newIdentity(),
    keysDir: dir + '-keys',
    privacy: { downloads }
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  const said = []
  account.on('file-progress', (roomId, messageId, status) => said.push({ messageId, ...status }))
  return { dir, store, account, said }
}

async function pair(t, { downloads = false } = {}) {
  const swarms = await createSwarms(t, 2)
  const a = await openUser(t, swarms[0])
  const b = await openUser(t, swarms[1], { downloads })
  const roomA = await a.account.roomList.addRoom('Downloads', { at: 1 })
  const [{ invite }] = await a.account.roomList.getRooms()
  const roomB = await b.account.roomList.joinRoom(invite)
  linkKeys(t, a.account.roomOpen._room(roomA))
  linkKeys(t, b.account.roomOpen._room(roomB))
  a.room = a.account.roomOpen._room(roomA)
  b.room = b.account.roomOpen._room(roomB)
  return { a, b, roomA, roomB }
}

const GIF89 = b4a.from('GIF89a')

// A sends a message with one file of `data`, said to be of `type` (and `size`)
async function send(t, a, roomA, { data, type, name = 'file', size = data.byteLength }) {
  const filePath = path.join(await t.tmp(), name)
  await fs.promises.writeFile(filePath, data)
  const ref = 'send-' + crypto.randomBytes(4).toString('hex')
  const file = await a.account.transfers.addFilePath(roomA, filePath, { draft: ref })
  Object.assign(file, { type, size })
  return { id: await a.account.transfers.addFiles(roomA, { text: '', files: [file] }, ref), file }
}

async function voice(a, roomA, size = 300 * 1000) {
  const clipId = await a.account.transfers.startClip(roomA, { kind: 'voice' })
  await a.account.transfers.addClipChunk(roomA, clipId, crypto.randomBytes(size))
  await a.account.transfers.endClip(roomA, clipId, { duration: 60000, waveform: [5] })
  return clipId
}

async function readable(b, id) {
  await until(async () => {
    const message = await b.room.getMessage(id)
    return message && !message.locked && (await b.room.clips.fileParts(id)).parts.length > 0
  }, 'the message and its key')
}

// What this device holds of a message's attachments: blocks, and how far each core came
async function held(b, id) {
  const { blocks } = await b.room.space.fileSpace(id)
  const parts = (await b.room.clips.fileParts(id)).parts
  return { blocks, contiguous: parts.reduce((sum, { core }) => sum + core.contiguousLength, 0) }
}

test('should fetch nothing of a photo or a voice message with the switch off, until Download', async (t) => {
  const { a, b, roomA, roomB } = await pair(t)
  const text = await a.account.messages.addMessage(roomA, 'the text still comes', {
    at: Date.now()
  })
  const photo = await send(t, a, roomA, { data: crypto.randomBytes(3 * MB), type: 'image/png' })
  const clipId = await voice(a, roomA)
  await until(async () => (await b.room.getMessage(text))?.text === 'the text still comes', 'text')
  for (const id of [photo.id, clipId]) await readable(b, id)

  // what the view gets: no link, a card
  t.alike(await b.account.transfers.getFiles(roomB, photo.id), [{ link: null, manual: true }])
  const clip = await b.account.transfers.getClip(roomB, clipId)
  t.alike(clip.fragments, [])
  t.ok(clip.manual)
  t.alike(clip.meta, { duration: 60000, waveform: [5] }, 'what it says is here: its length')
  for (const id of [photo.id, clipId]) {
    const status = await b.account.transfers.watchFiles(roomB, id)
    t.is(status.state, 'manual', 'on screen: its card')
    t.ok(status.size > 0)
  }
  await b.account.transfers.retryFiles(roomB, photo.id) // Try again doesn't fetch it either
  await sleep(1000)
  for (const id of [photo.id, clipId]) t.alike(await held(b, id), { blocks: 0, contiguous: 0 })
  const media = (await b.room.getMessage(photo.id)).info.media
  t.absent(b.room.clips.hasBlobs(media), 'the blob server serves none of it')

  // Download: that one comes
  const status = await b.account.transfers.downloadFiles(roomB, photo.id)
  t.not(status.state, 'manual')
  await until(async () => (await held(b, photo.id)).contiguous > 0, 'the photo')
  await until(
    () => b.said.some((one) => one.messageId === photo.id && one.state === 'done'),
    'done'
  )
  const [{ link }] = await b.account.transfers.getFiles(roomB, photo.id)
  t.ok(link, 'now it has a link')
  t.ok(b.room.clips.hasBlobs(media))
  t.alike(await held(b, clipId), { blocks: 0, contiguous: 0 }, 'the voice message still waits')
  const pushed = new Promise((resolve) => b.account.once('clip', (r, id, c) => resolve(c)))
  await b.account.transfers.downloadFiles(roomB, clipId)
  t.is((await pushed).fragments.length, 1, 'its links go to the view')
  await until(async () => (await held(b, clipId)).contiguous > 0, 'the voice message')
  await t.exception(b.account.transfers.downloadFiles(roomB, 'nope'), /Message not found/)
  await t.exception(b.account.transfers.downloadFiles(roomB, 42), /messageId must be/)
})

test('should take GIFs by themselves with the switch off, up to 8 MB, and only real ones', async (t) => {
  const { a, b, roomB, roomA } = await pair(t)
  const real = await send(t, a, roomA, {
    data: b4a.concat([GIF89, crypto.randomBytes(MB)]),
    type: 'image/gif',
    name: 'capy.gif'
  })
  const disguised = await send(t, a, roomA, {
    data: crypto.randomBytes(MB),
    type: 'image/gif',
    name: 'not.gif'
  })
  const heavy = await send(t, a, roomA, {
    data: b4a.concat([GIF89, crypto.randomBytes(1000)]),
    type: 'image/gif',
    size: GIF_CAP + 1
  })
  // a "GIF" of 9 MB that says it's 2 KB
  const liar = await send(t, a, roomA, {
    data: b4a.concat([GIF89, crypto.randomBytes(9 * MB)]),
    type: 'image/gif',
    size: 2000
  })
  for (const { id } of [real, disguised, heavy, liar]) await readable(b, id)
  const states = (id) => b.said.filter((one) => one.messageId === id).map((one) => one.state)

  // a real one comes and is drawn
  const [{ link }] = await b.account.transfers.getFiles(roomB, real.id)
  t.ok(link)
  await b.account.transfers.watchFiles(roomB, real.id)
  await until(() => states(real.id).includes('done'), 'the GIF')

  // one that isn't a GIF comes (at most 8 MB), then falls back to its card
  t.ok((await b.account.transfers.getFiles(roomB, disguised.id))[0].link)
  await b.account.transfers.watchFiles(roomB, disguised.id)
  await until(() => states(disguised.id).includes('manual'), 'its card')
  t.absent(states(disguised.id).includes('done'), 'never drawn')
  t.alike(await b.account.transfers.getFiles(roomB, disguised.id), [{ link: null, manual: true }])

  // over 8 MB, as it says: its card, nothing fetched
  t.alike(await b.account.transfers.getFiles(roomB, heavy.id), [{ link: null, manual: true }])
  t.is((await b.account.transfers.watchFiles(roomB, heavy.id)).state, 'manual')
  await sleep(500)
  t.alike(await held(b, heavy.id), { blocks: 0, contiguous: 0 })

  // heavier than it says: stopped as its bytes come, what came goes, and its card
  await b.account.transfers.watchFiles(roomB, liar.id)
  await until(() => states(liar.id).includes('manual'), 'its card')
  await until(async () => (await held(b, liar.id)).blocks === 0, 'what came to go')
  t.absent(states(liar.id).includes('done'))

  // a card's Download takes it as it is
  await b.account.transfers.downloadFiles(roomB, disguised.id)
  await until(() => states(disguised.id).at(-1) === 'done', 'asked for')

  // one whose bytes aren't here can't be told a GIF
  t.ok(await b.account.transfers._gifsHere(b.room, real.id))
  await b.room.clips.dropHere(real.id)
  t.absent(await b.account.transfers._gifsHere(b.room, real.id))

  // what the blob server serves of a message's own core: what was asked for, what was decided,
  // else as the switch says
  const id = 'not-decided'
  t.absent(b.room.serves(id), 'off: nothing undecided')
  b.room.fetches.set(id, true)
  t.ok(b.room.serves(id))
  b.room.fetches.set(id, false)
  t.absent(b.room.serves(id))
  b.room.asked.add(id)
  t.ok(b.room.serves(id), 'asked for')
  b.account.readState.setPrivacy({ downloads: true })
  t.ok(b.room.serves('another'), 'on: what isn’t decided yet')
})

test('should fetch as before with the switch on, a sender’s clips only so many a minute', async (t) => {
  const { a, b, roomA, roomB } = await pair(t, { downloads: true })
  b.account.pace = new Pace({ most: 2 })
  const photo = await send(t, a, roomA, { data: crypto.randomBytes(MB), type: 'image/jpeg' })
  const clips = [await voice(a, roomA), await voice(a, roomA), await voice(a, roomA)]
  for (const id of [photo.id, ...clips]) await readable(b, id)
  t.ok((await b.account.transfers.getFiles(roomB, photo.id))[0].link, 'a photo comes by itself')
  await b.account.transfers.watchFiles(roomB, photo.id)
  await until(async () => (await held(b, photo.id)).contiguous > 0, 'the photo')
  const got = []
  for (const id of clips) got.push(await b.account.transfers.getClip(roomB, id))
  t.is(got[0].fragments.length, 1)
  t.is(got[1].fragments.length, 1)
  t.ok(got[2].manual, 'the third in a minute from the same sender waits for Download')
  t.is((await b.account.transfers.watchFiles(roomB, clips[2])).state, 'manual')

  // the switch changes: each message is decided again, and what was coming in stops
  t.ok(b.account._incoming.size > 0)
  b.account.readState.setPrivacy({ downloads: false })
  t.is(b.account._incoming.size, 0, 'to be watched again')
  const later = await send(t, a, roomA, { data: crypto.randomBytes(MB), type: 'image/jpeg' })
  await readable(b, later.id)
  t.alike(await b.account.transfers.getFiles(roomB, later.id), [{ link: null, manual: true }])
  t.ok(
    (await b.account.transfers.getFiles(roomB, photo.id))[0].link,
    'one that is all here is shown'
  )
  b.account.readState.setPrivacy({ downloads: true })
  t.ok((await b.account.transfers.getFiles(roomB, later.id))[0].link)
})

test('should tell a GIF message and a GIF’s bytes, and pace each sender', (t) => {
  t.ok(isGif(b4a.from('GIF87a...')))
  t.ok(isGif(b4a.from('GIF89a')))
  t.absent(isGif(b4a.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])))
  t.absent(isGif(b4a.from('GIF')))
  t.absent(isGif(null))
  const gif = { type: 'image/gif', size: 1000 }
  t.ok(isGifMessage({ info: { files: [gif, gif] } }))
  t.absent(isGifMessage({ info: { files: [gif, { type: 'image/png', size: 1 }] } }))
  t.absent(isGifMessage({ info: { files: [{ ...gif, size: GIF_CAP + 1 }] } }))
  t.absent(isGifMessage({ info: { files: [{ type: 'image/gif' }] } }), 'no size said')
  t.absent(isGifMessage({ info: { files: [] } }))
  t.absent(isGifMessage({ info: { clip: true, files: [gif] } }))
  t.absent(isGifMessage(null))
  let now = 0
  const pace = new Pace({ most: 2, per: 1000, now: () => now })
  t.ok(pace.take('ana'))
  t.ok(pace.take('ana'))
  t.absent(pace.take('ana'), 'two a second')
  t.ok(pace.take('bo'), 'each sender its own')
  now = 1500
  t.ok(pace.take('ana'), 'a second later')
  t.ok(new Pace().take('x'), 'twenty a minute by default')
  const none = new Pace({ most: 0 })
  t.absent(none.take('x'), 'none at all')
  t.is(none.taken.size, 0, 'and nothing kept for it')
})
