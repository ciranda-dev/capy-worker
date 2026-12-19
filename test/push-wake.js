const AccountRooms = require('../workers/lib/account-rooms')
const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const DHT = require('hyperdht')
const IdEnc = require('hypercore-id-encoding')
const BlindPeer = require('blind-peer')
const Account = require('../workers/lib/account')
const Mirror = require('../workers/lib/blind')
const { GAP, pushKey, topicsFor } = require('../workers/lib/push')
const { filesMessage } = require('../workers/lib/files')
const { BigFiles } = require('../workers/lib/bigfiles')
const { createSwarms, newIdentity } = require('./helpers')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const hex = (buf) => b4a.toString(buf, 'hex')
const BIG_OVER = 4096 // bytes over which a file is a big one here (10 MB in the app)

// The docs' blind peer on the test's DHT, started without a push gateway: it takes a push's
// request (blind-peer emits 'notification-rx' first) and has nowhere to forward it, which is all
// a device's side can see of the way to Firebase and Apple
async function startBlindPeer(t, bootstrap) {
  const swarm = new Hyperswarm({ dht: new DHT({ bootstrap, host: '127.0.0.1' }) })
  const peer = new BlindPeer(await t.tmp(), { swarm })
  const requests = []
  peer.on('notification-rx', (request) => requests.push(request))
  await peer.listen()
  t.teardown(() => peer.close().then(() => swarm.destroy()))
  return { peer, key: IdEnc.normalize(peer.publicKey), requests }
}

// A device the way main.js builds one: one store, a mirror on the swarm's DHT, the account; with
// `big`, the big files' store beside it, files over BIG_OVER bytes going there
async function openUser(t, swarm, { keys = [], push, identity = null, big = false } = {}) {
  const store = new Corestore(await t.tmp())
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const bigStore = big ? new Corestore(await t.tmp()) : null
  const bigFiles = big
    ? new BigFiles(bigStore, {
        dir: await t.tmp(),
        statfs: () => Promise.resolve({ bavail: Number.MAX_SAFE_INTEGER, bsize: 1 }),
        relayed: () => false,
        blind: () => false
      })
    : null
  const mirror = new Mirror(swarm.dht, store.namespace('blind-peering'), {
    keys,
    skipCore: (core) => bigFiles !== null && bigFiles.has(core.discoveryKey)
  })
  if (push !== undefined) mirror.setPushKeys(push)
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    mirror,
    ...(big && { bigFiles, bigOver: BIG_OVER }),
    keysDir: (await t.tmp()) + '-keys'
  })
  let closing = null
  const close = () => {
    closing =
      closing ||
      (async () => {
        await mirror.close()
        await account.close()
        if (big) await bigFiles.close().then(() => bigStore.close())
        await store.close()
        await swarm.destroy()
      })()
    return closing
  }
  t.teardown(close)
  if (big) await bigFiles.ready()
  await account.ready()
  return { mirror, account, identity, close }
}

async function until(fn) {
  while (!(await fn())) await sleep(50)
}

test('should wake a member whose phone is closed through the blind peer, never yourself (mobile 0.0.4)', async (t) => {
  t.timeout(180000)
  const swarms = await createSwarms(t, 3)
  const blind = await startBlindPeer(t, swarms.bootstrap)
  const keys = [blind.key]
  const a = await openUser(t, swarms[0], { keys, push: keys, identity: await newIdentity() })
  const b = await openUser(t, swarms[1], { keys, identity: await newIdentity() })
  const anonymous = await openUser(t, swarms[2], { keys })
  const me = { a: a.identity.hex, b: b.identity.hex }

  const roomA = await a.account.roomList.addRoom('Push', { at: 1 })
  const [{ invite }] = await a.account.roomList.getRooms()
  const roomB = await b.account.roomList.joinRoom(invite)
  const room = a.account.roomOpen._room(roomA)
  const secret = room.base.encryptionKey

  // Each phone subscribes to its own identity's topics in the room, which every member's device
  // works out alike; a secure room has none, and nobody signed in has none
  const secureId = await a.account.roomList.addRoom('Secure call', { at: 2, secure: true })
  t.alike(await a.account.roomList.getPushTopics(), [{ roomId: roomA, ...topicsFor(secret, me.a) }])
  const topicsB = topicsFor(secret, me.b)
  t.alike(await b.account.roomList.getPushTopics(), [{ roomId: roomB, ...topicsB }])
  t.alike(await anonymous.account.roomList.getPushTopics(), [])
  t.absent(Object.values(topicsB).includes(hex(room.base.discoveryKey)), 'never the room')

  // B online in the room: nobody to wake
  const presence = a.account._live.get(roomA).presence
  await until(() => presence.online.has(me.b))
  t.is(await a.account.roomList._wake(roomA, 'message'), 0, 'B is here')
  t.is(await a.account.roomList._wake(secureId, 'message'), 0, 'a secure room never pushes')
  t.is(await a.account.roomList._wake('no such room', 'message'), 0)
  t.is(await anonymous.account.roomList._wake('no such room', 'message'), 0, 'no identity')
  t.is(
    await AccountRooms.prototype._wake.call(
      { account: { pusher: null, _live: a.account._live } },
      roomA,
      'message'
    ),
    0,
    'no mirror'
  )

  // B's phone goes quiet. A writes: the blind peer is asked to push the proof of A's newest block,
  // sealed for B, to B's message topic. The pusher's clock stands still unless the test moves it
  await b.close()
  await until(() => !presence.online.has(me.b))
  let clock = Date.now()
  a.account.pusher.now = () => clock
  await a.account.messages.addMessage(roomA, 'Are you there?', { at: 3 })
  await until(() => blind.requests.length > 0)
  const [message] = blind.requests
  t.is(hex(message.destination.discoveryKey), topicsB.message)
  t.alike(message.destination.key, pushKey(secret, me.b, 'message'))
  t.alike(message.block.key, room.base.local.key, "A's own writer, which the blind peer keeps")
  t.is(message.block.index, room.base.local.length - 1)
  t.is(message.extra, null, 'nothing else rides along')

  // A starts the room's call: it rings B's phone, once, and looks the room's topic up again at
  // once for the members it has no link to (test/ringing.js), its own topic, really refreshed
  const looks = []
  const topic = room._topic
  const refresh = topic.refresh.bind(topic)
  topic.refresh = (...args) => {
    looks.push(args)
    return refresh(...args)
  }
  a.account.calls.joinCall(roomA)
  t.is(looks.length, 1, 'a call that starts looks the room up again')
  await until(() => blind.requests.length > 1)
  t.is(hex(blind.requests[1].destination.discoveryKey), topicsB.ring)

  // Two messages in the same second are one push; a second later the next one is a push again;
  // and none ever goes to A's own topics
  await a.account.messages.addMessage(roomA, 'Hello?', { at: 4 })
  await sleep(500)
  t.is(blind.requests.length, 2, 'the same second')
  clock += GAP.message
  await a.account.messages.addMessage(roomA, 'Anyone?', { at: 5 })
  await until(() => blind.requests.length > 2)
  t.is(hex(blind.requests[2].destination.discoveryKey), topicsB.message)
  const mine = Object.values(topicsFor(secret, me.a))
  t.absent(blind.requests.some((request) => mine.includes(hex(request.destination.discoveryKey))))
  await a.account.calls.leaveCall(roomA)
})

// Every message is one push, whatever it holds (a voice message sent within 30 s of
// a text woke nobody, the old gap folding it into the text's push): a text, a reply in a thread, a
// voice message, a video message, a photo, a file and a big file each ask for exactly one, for
// the message's own block; ten messages 1.1 s apart ask for ten; a reaction asks for none
test('should wake a member once for each message, whatever it holds, and not for a reaction', async (t) => {
  t.timeout(180000)
  const swarms = await createSwarms(t, 2)
  const blind = await startBlindPeer(t, swarms.bootstrap)
  const keys = [blind.key]
  const a = await openUser(t, swarms[0], {
    keys,
    push: keys,
    identity: await newIdentity(),
    big: true
  })
  const b = await openUser(t, swarms[1], { keys, identity: await newIdentity() })
  const roomA = await a.account.roomList.addRoom('Kinds', { at: 1 })
  const [{ invite }] = await a.account.roomList.getRooms()
  await b.account.roomList.joinRoom(invite)
  const room = a.account.roomOpen._room(roomA)
  const topicB = topicsFor(room.base.encryptionKey, b.identity.hex).message
  const presence = a.account._live.get(roomA).presence
  await until(() => presence.online.has(b.identity.hex))
  await b.close()
  await until(() => !presence.online.has(b.identity.hex))

  // The pusher's clock moves only when the test moves it: a second between two messages unless
  // the test says otherwise
  let clock = Date.now()
  a.account.pusher.now = () => clock
  const posted = []
  room.on('posted', (id) => posted.push(id))

  async function wakesOnce(what, send) {
    clock += GAP.message
    const before = blind.requests.length
    const index = room.base.local.length // the message is A's next block
    const id = await send()
    await until(() => blind.requests.length > before)
    await sleep(300) // time for a second ask, which never comes
    t.is(blind.requests.length, before + 1, what + ': one push')
    const request = blind.requests[before]
    t.is(hex(request.destination.discoveryKey), topicB, what + ": B's message topic")
    t.is(request.block.index, index, what + ': the proof of its own block')
    t.alike(
      posted.filter((one) => one === id),
      [id],
      what + ': said once'
    )
    return id
  }
  const tmp = await t.tmp()
  async function onDisk(name, data) {
    await fs.promises.writeFile(path.join(tmp, name), data)
    return path.join(tmp, name)
  }

  const text = await wakesOnce('a text', () =>
    a.account.messages.addMessage(roomA, 'Hi', { at: 2 })
  )
  await wakesOnce('a reply in a thread', () =>
    a.account.messages.addMessage(roomA, 'Again', { at: 3, reply: text, thread: text })
  )
  await wakesOnce('a voice message', async () => {
    const clipId = await a.account.transfers.startClip(roomA, { kind: 'voice' })
    await a.account.transfers.addClipChunk(roomA, clipId, b4a.from('opus'))
    await a.account.transfers.addClipChunk(roomA, clipId, b4a.from('more'))
    await a.account.transfers.endClip(roomA, clipId, { duration: 2400, waveform: [10, 90] })
    return clipId
  })
  await wakesOnce('a video message', async () => {
    const clipId = await a.account.transfers.startClip(roomA)
    await a.account.transfers.addClipChunk(roomA, clipId, b4a.from('webm'))
    await a.account.transfers.endClip(roomA, clipId)
    return clipId
  })
  await wakesOnce('a photo', async () => {
    const upload = await a.account.transfers.startFile(roomA, {
      name: 'p.png',
      type: 'image/png',
      size: 3
    })
    await a.account.transfers.writeFile(roomA, upload, b4a.from('png'))
    const photo = await a.account.transfers.endFile(roomA, upload)
    return await a.account.transfers.addFiles(roomA, filesMessage({ files: [photo] }))
  })
  await wakesOnce('a file', async () => {
    const file = await a.account.transfers.addFilePath(roomA, await onDisk('notes.txt', 'the plan'))
    return await a.account.transfers.addFiles(roomA, filesMessage({ text: 'notes', files: [file] }))
  })
  await wakesOnce('a big file', async () => {
    const data = b4a.alloc(BIG_OVER * 4, 7)
    const where = await onDisk('dataset.bin', data)
    const file = await a.account.transfers.addFilePath(roomA, where, { draft: 'big' })
    t.is(file.size, data.byteLength)
    return await a.account.transfers.addFiles(roomA, filesMessage({ files: [file] }), 'big')
  })
  t.ok((await room.getMessage(posted[posted.length - 1])).info.big, 'that one was a big file')

  // Ten messages 1.1 s apart: ten pushes, so the phone's icon counts ten. Two in the same second:
  // one, so a message said twice can't count twice
  let before = blind.requests.length
  for (let i = 0; i < 10; i++) {
    clock += 1100
    await a.account.messages.addMessage(roomA, 'tick ' + i, { at: 10 + i })
    await until(() => blind.requests.length > before + i)
  }
  t.is(blind.requests.length, before + 10, 'ten messages, ten pushes')
  before = blind.requests.length
  clock += GAP.message
  await a.account.messages.addMessage(roomA, 'one', { at: 30 })
  await until(() => blind.requests.length > before)
  clock += GAP.message - 1
  await a.account.messages.addMessage(roomA, 'two', { at: 31 })
  await sleep(500)
  t.is(blind.requests.length, before + 1, 'two in the same second, one push')

  // A reaction is no message: nothing to wake anyone for
  clock += GAP.message
  before = blind.requests.length
  await a.account.messages.setReaction(roomA, text, '👍', true)
  await sleep(500)
  t.is(blind.requests.length, before, 'a reaction wakes nobody')
  t.is(posted.length, 19, 'seven kinds, ten ticks, one and two: nothing else said it')
})
