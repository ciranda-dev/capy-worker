// Big files, end to end between two accounts: a file over the limit goes in a message of
// its own, in the big files' store, never to the blind peer (a real one runs here) and never over
// a relayed connection; the other member downloads it on demand, pauses, cancels, saves it (its
// SHA-256 checked), and a delete purges it everywhere
const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const DHT = require('hyperdht')
const IdEnc = require('hypercore-id-encoding')
const BlindPeer = require('blind-peer')
const Dispatch = require('../spec/dispatch')
const Account = require('../workers/lib/account')
const Room = require('../workers/lib/room')
const Mirror = require('../workers/lib/blind')
const { BigFiles, NO_SPACE } = require('../workers/lib/bigfiles')
const { open } = require('../workers/lib/shred')
const { SEND_FILE, MAX_FILE, filesView } = require('../workers/lib/files')
const hcrypto = require('hypercore-crypto')
const { createSwarms, newIdentity, linkKeys } = require('./helpers')

const OVER = 4096 // bytes over which a file is a big one here (10 MB in the app)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, what = 'it', ms = 30000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await sleep(25)
  }
}

async function startBlindPeer(t, bootstrap) {
  const swarm = new Hyperswarm({ dht: new DHT({ bootstrap, host: '127.0.0.1' }) })
  const peer = new BlindPeer(await t.tmp(), { swarm })
  await peer.listen()
  t.teardown(() => peer.close().then(() => swarm.destroy()))
  return { peer, key: IdEnc.normalize(peer.publicKey) }
}

// A device the way main.js builds one: the app's store, the big files' store beside it, a mirror
// that never takes a big core, the account
// (bigOver: null leaves the account's own, the app's 10 MB)
async function openUser(
  t,
  swarm,
  { keys = [], route = { relayed: false }, free = null, bigOver = OVER } = {}
) {
  const dir = await t.tmp()
  const store = new Corestore(path.join(dir, 'app'))
  const bigStore = new Corestore(path.join(dir, 'big'))
  let mirror = null
  const statfs = () =>
    Promise.resolve({
      bavail: free === null ? Number.MAX_SAFE_INTEGER : free(),
      bsize: 1
    })
  const bigFiles = new BigFiles(bigStore, {
    dir,
    statfs,
    relayed: () => route.relayed,
    blind: (key) => mirror.hasPeer(key)
  })
  mirror = new Mirror(swarm.dht, store.namespace('blind-peering'), {
    keys,
    skipCore: (core) => bigFiles.has(core.discoveryKey)
  })
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (store.closing) return
    store.replicate(connection) // the big files go on the members' connections (presence)
  })
  const account = new Account(store.namespace('account'), swarm, {
    identity: await newIdentity(),
    mirror,
    bigFiles,
    ...(bigOver !== null && { bigOver }),
    keysDir: dir + '-keys'
  })
  const events = []
  account.on('big-file', (roomId, messageId, status) => events.push(status))
  t.teardown(async () => {
    await mirror.close()
    await account.close()
    await bigFiles.close()
    await bigStore.close()
    await store.close()
  })
  await bigFiles.ready()
  await account.ready()
  return { dir, store, bigStore, bigFiles, mirror, account, route, events }
}

async function pair(t, opts = {}) {
  const swarms = await createSwarms(t, opts.blind ? 3 : 2)
  const blind = opts.blind ? await startBlindPeer(t, swarms.bootstrap) : null
  const keys = blind ? [blind.key] : []
  const a = await openUser(t, swarms[0], { keys, ...opts.a })
  const b = await openUser(t, swarms[1], { keys, ...opts.b })
  const roomA = await a.account.roomList.addRoom('Big ones', { at: 1 })
  const [{ invite }] = await a.account.roomList.getRooms()
  const roomB = await b.account.roomList.joinRoom(invite)
  linkKeys(t, a.account.roomOpen._room(roomA))
  linkKeys(t, b.account.roomOpen._room(roomB))
  return { a, b, roomA, roomB, blind }
}

// A's big file in the room: its bytes and the message
async function shareBig(t, a, roomA, size = OVER * 20) {
  const filePath = path.join(await t.tmp(), 'dataset.bin')
  const data = crypto.randomBytes(size)
  await fs.promises.writeFile(filePath, data)
  const progress = []
  const file = await a.account.transfers.addFilePath(roomA, filePath, {
    draft: 'send-big',
    ref: 'file-1',
    onProgress: (bytes) => progress.push(bytes)
  })
  const messageId = await a.account.transfers.addFiles(
    roomA,
    { text: 'the dataset', files: [file] },
    'send-big'
  )
  return { file, data, messageId, progress }
}

async function messageOf(account, roomId, id) {
  const room = account.roomOpen._room(roomId)
  await until(async () => !(await room.getMessage(id))?.locked && (await room.getMessage(id)), 'it')
  const [view] = await account.messages._views(room, [await room.getMessage(id)])
  return view
}

test('should send a file over 10 MB as a big one, and one of 10 MB to the blind peer (1.0.15)', async (t) => {
  t.timeout(120000)
  const [swarm] = await createSwarms(t, 1)
  const a = await openUser(t, swarm, { bigOver: null })
  t.is(SEND_FILE, 10e6, "what the team's machines carry: 10 MB, as the app says sizes")
  t.is(a.account.bigOver, SEND_FILE, 'the account sends a big file over it')
  const roomA = await a.account.roomList.addRoom('Sizes', { at: 1 })
  const room = a.account.roomOpen._room(roomA)
  const dir = await t.tmp()
  const sparse = (name, size) => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, '')
    fs.truncateSync(file, size) // zeros, nothing really written
    return file
  }

  // 12 MB: a big file, alone in its message, in the big files' store, never to the blind peer
  const big = await a.account.transfers.addFilePath(roomA, sparse('twelve.bin', 12e6), {
    draft: 'big'
  })
  t.is(big.size, 12e6)
  t.ok(big.hash, 'hashed as a big file is')
  const bigId = await a.account.transfers.addFiles(roomA, { text: '', files: [big] }, 'big')
  const bigMessage = await room.getMessage(bigId)
  t.is(bigMessage.info.big, big.blob.key, "a big file's message")
  const bigCore = room.media.get(big.blob.key).core
  t.ok(a.bigFiles.has(bigCore.discoveryKey))
  t.absent(a.mirror.cores.has(bigCore), 'never registered with the blind peer')

  // 10 MB exactly: an ordinary file, its core handed to the blind peer for offline members
  const plain = await a.account.transfers.addFilePath(roomA, sparse('ten.bin', SEND_FILE), {
    draft: 'plain'
  })
  t.absent(plain.hash, 'an ordinary file')
  const plainId = await a.account.transfers.addFiles(roomA, { text: '', files: [plain] }, 'plain')
  const plainMessage = await room.getMessage(plainId)
  t.is(plainMessage.info.media, plain.blob.key)
  t.is(plainMessage.info.big, undefined)
  const plainCore = room.media.get(plain.blob.key).core
  t.absent(a.bigFiles.has(plainCore.discoveryKey))
  await until(() => a.mirror.cores.has(plainCore), 'the blind peer to be given it')
  t.pass('registered with the blind peer')
})

test('should still take an ordinary file of 30 MB, up to 100 MB, from an app before 1.0.10', async (t) => {
  t.timeout(120000)
  const { a, b, roomA, roomB } = await pair(t)
  // What 1.0.8 and 1.0.9 send up to 100 MB in an ordinary message: its bytes in the message's
  // own core of files, the way Uploads put them before the 25 MB rule of 1.0.10 (10 MB in 1.0.15)
  const room = a.account.roomOpen._room(roomA)
  const draft = await room.clips.draftFor('old-app')
  const data = crypto.randomBytes(30e6)
  const id = await draft.blobs.put(data)
  const file = {
    name: 'thirty.bin',
    type: 'application/octet-stream',
    size: data.byteLength,
    blob: draft.uploads._ref(id)
  }
  const messageId = await a.account.transfers.addFiles(
    roomA,
    { text: 'from 1.0.9', files: [file] },
    'old-app'
  )
  t.is((await room.getMessage(messageId)).info.big, undefined, 'an ordinary message')
  await until(() => a.mirror.cores.has(room.media.get(file.blob.key).core), 'the blind peer')
  const view = await messageOf(b.account, roomB, messageId)
  t.alike(view.files, [{ name: 'thirty.bin', type: 'application/octet-stream', size: 30e6 }])
  t.is(b.bigFiles.cores.size, 0, 'nothing in the big files here')

  // Up to the 100 MiB apps before 1.0.8 send, as they are (1.0.10 to 1.0.14's 25 MB among them);
  // past it, a broken record
  for (const size of [25e6, 30e6, 100e6, MAX_FILE]) {
    t.is(filesView([{ name: 'x', size }])[0].size, size, `${size} bytes in an ordinary message`)
  }
  t.is(filesView([{ name: 'x', size: MAX_FILE + 1 }])[0].size, 0)
})

test('should share a big file only directly: never to the blind peer, downloaded on demand and saved', async (t) => {
  t.timeout(180000)
  const { a, b, roomA, roomB, blind } = await pair(t, { blind: true })
  const { file, data, messageId, progress } = await shareBig(t, a, roomA)
  t.is(file.size, data.byteLength)
  t.is(file.hash, crypto.createHash('sha256').update(data).digest('hex'), 'hashed as it streamed')
  t.absent(file.preview, 'no preview')
  t.is(progress[progress.length - 1], data.byteLength)
  const roomOfA = a.account.roomOpen._room(roomA)
  const message = await roomOfA.getMessage(messageId)
  t.is(message.info.big, file.blob.key, 'the message names its big core')
  t.is(message.info.media, undefined)
  const core = roomOfA.media.get(file.blob.key).core
  t.ok(a.bigFiles.has(core.discoveryKey), 'in the big files store')
  t.absent(await a.store.storage.hasCore(core.discoveryKey), "not in the app's store")
  t.absent(a.mirror.cores.has(core), 'never registered with the blind peer')

  // B sees it, its size and that it's big, and nothing comes by itself
  const view = await messageOf(b.account, roomB, messageId)
  t.is(view.text, 'the dataset', 'its caption, as this app reads it')
  // What an app from before 1.0.8 reads of its box: the caption and a line, no file
  const raw = await roomOfA.base.view.get('@capy/messages', { id: messageId })
  const box = open(raw.box, roomOfA.keys.get(messageId), roomOfA.messageKeys._aad(messageId))
  t.is(box.files, undefined, 'no file it could show broken')
  t.ok(
    /^the dataset\n\n📎 dataset\.bin, \d+ MB: a big file, which Capy 1\.0\.8 or later downloads$/.test(
      box.text
    ),
    box.text
  )
  t.alike(view.files, [
    { name: 'dataset.bin', type: 'application/octet-stream', size: data.byteLength, big: true }
  ])
  t.alike(
    await b.account.transfers.getFiles(roomB, messageId),
    [{ link: null }],
    'no link from the blob server'
  )
  const idle = await b.account.transfers.bigStatus(roomB, messageId)
  t.is(idle.state, 'idle')
  t.is(idle.size, data.byteLength)
  await t.exception(
    b.account.transfers.saveBig(roomB, messageId, path.join(b.dir, 'x')),
    /isn't all here yet/
  )

  // Download: it comes, from A, directly
  await b.account.transfers.downloadBig(roomB, messageId)
  await until(
    async () => (await b.account.transfers.bigStatus(roomB, messageId)).state === 'done',
    'it'
  )
  t.ok(
    b.events.some((status) => status.state === 'downloading'),
    'the view hears it go'
  )
  t.is(
    (await b.account.transfers.downloadBig(roomB, messageId)).state,
    'done',
    'done: nothing more'
  )
  const saved = path.join(b.dir, 'saved.bin')
  t.is(await b.account.transfers.saveBig(roomB, messageId, saved), data.byteLength)
  t.alike(await fs.promises.readFile(saved), data, 'the same bytes')
  // The sender has it whole too
  t.is((await a.account.transfers.bigStatus(roomA, messageId)).state, 'done')

  // A file that doesn't match its hash isn't kept
  const transfer = await b.account.transfers._transfer(roomB, messageId)
  transfer.hash = 'f'.repeat(64)
  const wrong = path.join(b.dir, 'wrong.bin')
  await t.exception(b.account.transfers.saveBig(roomB, messageId, wrong), /doesn't match/)
  t.absent(fs.existsSync(wrong), 'removed')

  // The blind peer holds the room, never the big core
  await sleep(1500)
  const held = new Set()
  for await (const discoveryKey of blind.peer.store.storage.createDiscoveryKeyStream()) {
    held.add(b4a.toString(discoveryKey, 'hex'))
  }
  t.ok(held.size > 0, 'the blind peer keeps the room')
  t.absent(held.has(b4a.toString(core.discoveryKey, 'hex')), 'not the big file')
  const roomHex = roomOfA.hex
  const members = [...b.bigFiles.members.get(roomHex)]
  t.ok(members.length > 0, "A's device is admitted as a member")
  t.absent(
    members.some((conn) => b.mirror.hasPeer(conn.remotePublicKey)),
    'never the blind peer'
  )

  // Deleted: purged from both devices
  await a.account.messages.deleteMessage(roomA, messageId)
  await until(() => !b.bigFiles.has(core.discoveryKey), "the other's copy to go")
  await until(() => !a.bigFiles.has(core.discoveryKey), 'yours to go')
  // a core stops being served before its purge, and the room says the delete once its shredding
  // (the purge included) is done: the account drops the transfer then
  await b.account.roomOpen._room(roomB).messageKeys.settled()
  t.absent(await b.bigStore.storage.hasCore(core.discoveryKey), 'off the disk')
  await t.exception(b.account.transfers.bigStatus(roomB, messageId), /Message not found/)
  t.is(
    await b.account.roomOpen._room(roomB).clips.bigFile(messageId),
    null,
    'deleted: nothing to transfer'
  )
})

test('should wait for a direct connection, pause, cancel, and refuse a disk too full', async (t) => {
  t.timeout(180000)
  const route = { relayed: true }
  let free = Number.MAX_SAFE_INTEGER
  const { a, b, roomA, roomB } = await pair(t, { b: { route, free: () => free } })
  const { data, messageId } = await shareBig(t, a, roomA, OVER * 200)
  await messageOf(b.account, roomB, messageId)

  // Only a relayed connection: it waits, and nothing comes
  await b.account.transfers.downloadBig(roomB, messageId)
  await sleep(1000)
  const waiting = await b.account.transfers.bigStatus(roomB, messageId)
  t.is(waiting.state, 'downloading')
  t.is(waiting.sources, 0, 'waiting for a direct connection')
  t.is(waiting.bytes, 0)
  t.is((await b.account.transfers.pauseBig(roomB, messageId)).state, 'paused')
  t.is((await b.account.transfers.cancelBig(roomB, messageId)).state, 'idle')

  // Too little room on this disk
  free = 1000
  await t.exception(b.account.transfers.downloadBig(roomB, messageId), new RegExp(NO_SPACE))
  free = Number.MAX_SAFE_INTEGER

  // Direct now (the relay connection closed): it comes
  route.relayed = false
  b.bigFiles.reroute()
  await b.account.transfers.downloadBig(roomB, messageId)
  t.is((await b.account.transfers.downloadBig(roomB, messageId)).state, 'downloading', 'once')
  await until(
    async () => (await b.account.transfers.bigStatus(roomB, messageId)).state === 'done',
    'it'
  )
  t.is((await b.account.transfers.bigStatus(roomB, messageId)).bytes, data.byteLength)
  // Cancel clears it, "Free up space" too, and "Download again" sends you to the card
  t.is((await b.account.transfers.cancelBig(roomB, messageId)).bytes, 0)
  await b.account.transfers.downloadBig(roomB, messageId)
  await until(
    async () => (await b.account.transfers.bigStatus(roomB, messageId)).state === 'done',
    'again'
  )
  t.ok((await b.account.messages.removeFiles(roomB, messageId)).blocks > 0)
  await t.exception(b.account.messages.restoreFiles(roomB, messageId), /Download it from its card/)
  await b.account.transfers.downloadBig(roomB, messageId)
  t.absent(b.account.roomOpen._room(roomB).cleared.has(messageId), 'asked for again')

  // Leaving the room: its big files leave this device too
  const key = (await b.account.roomOpen._room(roomB).getMessage(messageId)).info.big
  const discoveryKey = hcrypto.discoveryKey(IdEnc.decode(key))
  await until(
    async () => (await b.account.transfers.bigStatus(roomB, messageId)).state === 'done',
    'it'
  )
  t.ok(b.bigFiles.has(discoveryKey))
  await b.account.roomSettings.leaveRoom(roomB)
  t.absent(b.bigFiles.has(discoveryKey), 'not served')
  t.absent(await b.bigStore.storage.hasCore(discoveryKey), 'off the disk')
  t.ok(a.bigFiles.has(discoveryKey), "the sender's stays")
})

test('should keep a big file alone in its message, cancel its read, and refuse it where it cannot go', async (t) => {
  t.timeout(120000)
  let free = Number.MAX_SAFE_INTEGER
  const { a, roomA } = await pair(t, { a: { free: () => free } })
  const room = a.account.roomOpen._room(roomA)
  const dir = await t.tmp()
  const bigPath = path.join(dir, 'big.bin')
  const smallPath = path.join(dir, 'small.txt')
  await fs.promises.writeFile(bigPath, crypto.randomBytes(OVER * 4))
  await fs.promises.writeFile(smallPath, 'small')

  // A small file and a big one don't share a send
  await a.account.transfers.addFilePath(roomA, smallPath, { draft: 'mixed' })
  await t.exception(
    a.account.transfers.addFilePath(roomA, bigPath, { draft: 'mixed' }),
    /a message of its own/
  )
  const big = await a.account.transfers.addFilePath(roomA, bigPath, { draft: 'big' })
  await t.exception(
    room.clips.addFiles('', { at: Date.now(), files: [big, big] }, 'big'),
    /of its own/
  )

  // A disk too full for the copy
  free = 10
  await t.exception(
    a.account.transfers.addFilePath(roomA, bigPath, { draft: 'full' }),
    new RegExp(NO_SPACE)
  )
  free = Number.MAX_SAFE_INTEGER

  // Cancel while it reads: the read stops and the send's core leaves the disk
  const huge = path.join(dir, 'huge.bin')
  await fs.promises.writeFile(huge, crypto.randomBytes(8 * 1024 * 1024))
  // cancelled from its first progress, so a fast disk can't finish the read before the cancel
  let started
  const firstProgress = new Promise((resolve) => (started = resolve))
  const reading = a.account.transfers.addFilePath(roomA, huge, {
    draft: 'cancel-me',
    ref: 'r',
    onProgress: () => started()
  })
  reading.catch(() => {})
  await firstProgress
  t.ok(room._drafts.get('cancel-me')?.uploads?.reading.has('r'), 'the read is on')
  const draft = room._drafts.get('cancel-me')
  await a.account.transfers.cancelFile(roomA, 'cancel-me')
  await t.exception(reading, /cancelled|destroyed|closed/i)
  t.absent(room._drafts.has('cancel-me'))
  t.absent(a.bigFiles.has(draft.core.discoveryKey), 'purged')
  await a.account.transfers.cancelFile(roomA, 'cancel-me') // gone already

  // A big file's message with no file, or with a file in another core: not one to transfer
  const lone = await room.clips.draftFor('lone', { big: true })
  const noFile = await room.messages.addMessage('no file', { at: Date.now() }, { draft: lone })
  t.is(await room.clips.bigFile(noFile), null)
  t.is(
    await room.clips.bigFile(await room.messages.addMessage('plain', { at: Date.now() })),
    null,
    'not one'
  )
  const elsewhere = await room.clips.draftFor('elsewhere', { big: true })
  const blob = { ...big.blob, key: IdEnc.normalize(crypto.randomBytes(32)) }
  const files = [{ name: 'x', size: big.size, blob }]
  const wrong = await room.messages.addMessage('', { at: Date.now(), files }, { draft: elsewhere })
  t.is(await room.clips.bigFile(wrong), null)

  // A room with no big files' store (a secure one), and an app without one
  const kept = room.big
  room.big = null
  await t.exception(room.clips.draftFor('x', { big: true }), /can't be shared in this room/)
  room.big = kept
  const bigFiles = a.account.bigFiles
  a.account.bigFiles = null
  await t.exception(a.account.transfers.bigStatus(roomA, 'x'), /can't be shared here/)
  a.account.bigFiles = bigFiles
})

test('should drop a big file record that is not sealed, or names a core twice', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const store = new Corestore(await t.tmp())
  const room = new Room(store, swarm, { identity: await newIdentity() })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  await room.people.setOwner()
  const key = IdEnc.normalize(b4a.alloc(32, 1))
  const at = Date.now()
  const id = (n) => String(at + n).padStart(15, '0') + '-0000000' + n
  const write = (n, info, box = null) =>
    room.base.append(
      Dispatch.encode('@capy/add-message', {
        id: id(n),
        text: '',
        info: { at, ...info },
        proof: null,
        box
      })
    )
  await write(1, { big: key }) // not sealed
  await write(2, { big: key, media: key }, b4a.alloc(40)) // both
  await write(3, { big: key }, b4a.alloc(40))
  await write(4, { big: key }, b4a.alloc(40)) // the same core again
  await room.base.update()
  t.absent(await room.base.view.get('@capy/messages', { id: id(1) }))
  t.absent(await room.base.view.get('@capy/messages', { id: id(2) }))
  t.is((await room.base.view.get('@capy/messages', { id: id(3) })).info.big, key)
  t.is(
    (await room.base.view.get('@capy/messages', { id: id(4) })).info.big,
    undefined,
    'the first one keeps it'
  )
  t.is(await room.clips.bigFile(id(1)), null, 'not here')
  t.is(await room.clips.bigFile(id(3)), null, 'its key not here: locked')
  t.is(await room.clips.bigFile(id(4)), null, 'not a big one')
})

test('should route the big files requests, and say which message an error is about', async (t) => {
  const createIPCHandler = require('../workers/lib/ipc')
  const calls = []
  const status = { state: 'paused', bytes: 5, size: 10, sources: 1 }
  const account = {
    transfers: {
      addFilePath: (roomId, filePath, { draft, ref }) => {
        calls.push(['addFilePath', draft, ref])
        return {}
      },
      cancelFile: (roomId, draft) => calls.push(['cancelFile', roomId, draft]),
      bigStatus: (roomId, id) => calls.push(['bigStatus', id]) && status,
      downloadBig: (roomId, id) => calls.push(['downloadBig', id]) && status,
      pauseBig: (roomId, id) => calls.push(['pauseBig', id]) && status,
      cancelBig: () => {
        throw new Error("There isn't enough free space on this disk for this file")
      },
      saveBig: (roomId, id, filePath) => calls.push(['saveBig', id, filePath]) && 10
    }
  }
  const written = []
  const handle = createIPCHandler({
    session: { requireAccount: () => account },
    pear: {},
    write: (data) => written.push(JSON.parse(data)),
    exit: () => {},
    log: () => {}
  })
  const send = (message) => handle(JSON.stringify(message))
  await send({ type: 'file-add', roomId: 'r1', ref: 'f1', path: '/tmp/big.iso', draft: 'job' })
  await send({ type: 'file-cancel', roomId: 'r1', draft: 'job' })
  for (const type of ['big-status', 'big-download', 'big-pause', 'big-cancel']) {
    await send({ type, roomId: 'r1', messageId: 'm1' })
  }
  await send({ type: 'big-save', roomId: 'r1', messageId: 'm1', path: '/tmp/saved.iso' })
  await send({ type: 'big-save', roomId: 'r1', messageId: 'm1', path: 'relative.iso' })
  t.alike(calls, [
    ['addFilePath', 'job', 'f1'],
    ['cancelFile', 'r1', 'job'],
    ['bigStatus', 'm1'],
    ['downloadBig', 'm1'],
    ['pauseBig', 'm1'],
    ['saveBig', 'm1', '/tmp/saved.iso']
  ])
  const big = written.filter((m) => m.type === 'big-file')
  t.is(big.length, 3)
  t.alike(big[0], { type: 'big-file', roomId: 'r1', messageId: 'm1', ...status })
  t.alike(
    written.find((m) => m.type === 'big-saved'),
    {
      type: 'big-saved',
      roomId: 'r1',
      messageId: 'm1',
      size: 10
    }
  )
  const errors = written.filter((m) => m.type === 'error')
  t.alike(
    errors.map((m) => [m.request, m.messageId]),
    [
      ['big-cancel', 'm1'],
      ['big-save', 'm1']
    ]
  )
})
