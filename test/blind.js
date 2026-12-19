const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const DHT = require('hyperdht')
const Autobase = require('autobase')
const HyperDB = require('hyperdb')
const Hyperblobs = require('hyperblobs')
const IdEnc = require('hypercore-id-encoding')
const BlindPeer = require('blind-peer')
const Db = require('../spec/db')
const Account = require('../workers/lib/account')
const Room = require('../workers/lib/room')
const Mirror = require('../workers/lib/blind')
const { mediaKeyOf, open } = require('../workers/lib/shred')
const { createSwarms, newIdentity, addLegacyMessage } = require('./helpers')

const { keysOf, isSecure, MAX_KEYS } = Mirror

// What the room holds, each easy to find in a block that isn't encrypted
const SECRET = {
  room: 'capy-secret-room-name',
  name: 'capy-secret-nickname',
  a1: 'capy-secret-first-from-a',
  b1: 'capy-secret-first-from-b',
  a2: 'capy-secret-while-you-were-away',
  fileA: 'capy-secret-file-from-a '.repeat(40),
  fileB: 'capy-secret-file-from-b '.repeat(40),
  clip: 'capy-secret-clip-bytes '.repeat(40)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// The docs' blind peer, on the test's DHT. It listens on loopback like the swarms of
// createSwarms, and keeps its key across a restart
async function startBlindPeer(t, bootstrap, { dir, keyPair = DHT.keyPair() } = {}) {
  dir = dir || (await t.tmp())
  const swarm = new Hyperswarm({ keyPair, dht: new DHT({ bootstrap, host: '127.0.0.1' }) })
  const peer = new BlindPeer(dir, { swarm })
  // The priority devices asked for each core (z32), the highest, which is what the peer keeps
  const priorities = new Map()
  peer.on('add-cores-received', (stream, request) => {
    for (const { key } of request.cores) {
      const id = IdEnc.normalize(key)
      priorities.set(id, Math.max(priorities.get(id) ?? 0, request.priority))
    }
  })
  await peer.listen()
  let stopping = null
  const stop = () => {
    stopping = stopping || peer.close().then(() => swarm.destroy())
    return stopping
  }
  t.teardown(stop)
  return { peer, dir, keyPair, key: IdEnc.normalize(peer.publicKey), priorities, stop }
}

// A device the way main.js builds one: one store, a mirror on the swarm's DHT, the account
async function openUser(t, swarm, { dir, keys = [], identity = null } = {}) {
  dir = dir || (await t.tmp())
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const mirror = new Mirror(swarm.dht, store.namespace('blind-peering'), { keys })
  const keysDir = dir + '-keys'
  const account = new Account(store.namespace('account'), swarm, { identity, mirror, keysDir })
  let closing = null
  // Offline: the docs' order, the mirror first
  const close = () => {
    closing =
      closing ||
      (async () => {
        await mirror.close()
        await account.close()
        await store.close()
        await swarm.destroy()
      })()
    return closing
  }
  t.teardown(close)
  await account.ready()
  return { dir, store, mirror, account, identity, close }
}

// Resolves once the blind peer holds everything this device gave it
async function untilMirrored(mirror) {
  while (true) {
    const [peer] = mirror.status()
    if (peer.connected && peer.bytes > 0 && peer.mirrored === peer.bytes) return peer
    await sleep(50)
  }
}

async function untilTexts(account, roomId, texts) {
  while (true) {
    const messages = await account.roomOpen._room(roomId).messages.getMessages({ limit: 100 })
    const have = messages.map((message) => message.text)
    if (texts.every((text) => have.includes(text))) return messages
    await sleep(50)
  }
}

// A file on disk, shared in a message as the view does it
async function shareFile(t, account, roomId, name, text) {
  const filePath = path.join(await t.tmp(), name)
  await fs.promises.writeFile(filePath, text)
  const file = await account.transfers.addFilePath(roomId, filePath)
  const messageId = await account.transfers.addFiles(roomId, { text: '', files: [file] })
  return { file, messageId }
}

// Every block of every core the blind peer holds, as it holds it
async function blocksOf(blind) {
  const blocks = []
  for await (const discoveryKey of blind.peer.store.storage.createDiscoveryKeyStream()) {
    const core = blind.peer.store.get({ discoveryKey, active: false })
    await core.ready()
    for (let i = 0; i < core.length; i++) {
      if (await core.has(i)) blocks.push(await core.get(i, { wait: false }))
    }
    await core.close()
  }
  return blocks
}

// A device that has only the room's keys, as one of yours would: the room's Autobase with
// the room's own apply, and nothing but the blind peer to get it from
async function openReader(store, swarm, room) {
  const reader = new Room(store, swarm) // for its router; it never opens or pairs
  const base = new Autobase(store, room.base.key, {
    encrypt: true,
    encryptionKey: room.base.encryptionKey,
    open: (store) => HyperDB.bee(store.get('view'), Db, { extension: false, autoUpdate: true }),
    apply: async (nodes, view, host) => {
      for (const node of nodes) {
        await reader.router.dispatch(node.value, { view, base: host, from: node.from.key })
      }
      await view.flush()
    },
    close: (view) => view.close()
  })
  reader.base = base // the router checks signatures against the room's key
  await base.ready()
  base.once('close', () => reader.pairing.close())
  return base
}

test('should take blind peer keys as z32 or hex, once, and refuse anything else', (t) => {
  const key = IdEnc.normalize(b4a.alloc(32, 7))
  const hex = b4a.toString(IdEnc.decode(key), 'hex')
  t.alike(keysOf([key, hex, hex.toUpperCase(), '  ' + key + '\n']), [key], 'one key, as z32')
  t.alike(keysOf([]), [])

  t.exception(() => keysOf(key), /a list/)
  t.exception(() => keysOf(new Array(MAX_KEYS + 1).fill(key)), /at most 8/)
  const bad = [
    42,
    null,
    b4a.alloc(32),
    '',
    'pear://' + key, // an app's link, not a blind peer
    key.slice(1),
    key + 'y',
    'l' + key.slice(1), // not in z32's alphabet
    hex.slice(2),
    'g' + hex.slice(1)
  ]
  for (const item of bad) t.exception(() => keysOf([item]), /not a blind peer key/)

  // The refusal never repeats what was pasted, so a secret pasted by mistake stays out of logs
  try {
    keysOf(['my 24 words by mistake'])
  } catch (err) {
    t.absent(err.message.includes('words'))
  }
})

test('should hold the rooms until keys come, and register them again with a new list', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const user = await openUser(t, swarm)
  const { mirror, account } = user

  const roomId = await account.roomList.addRoom('Kept', { at: 1 })
  const room = account.roomOpen._room(roomId)
  t.is(mirror.rooms.size, 1)
  t.is(mirror.bases.size, 2, "the account's base and the room's")
  t.ok(mirror.cores.has(room.blobs.core), "the room's encrypted blobs core")
  t.is(mirror.cores.get(room.blobs.core).priority, Mirror.BULK, 'the first a full one clears')
  t.is(Mirror.BULK, 0)
  t.is(Mirror.HISTORY, 1, "blind-peering's default for an Autobase")
  t.alike(mirror.status(), [], 'no blind peers yet')
  t.is(mirror.peering, null)

  // Nobody listens on this key: the room still works, and the status says so
  const nobody = IdEnc.normalize(DHT.keyPair().publicKey)
  await mirror.setKeys([nobody])
  const peering = mirror.peering
  t.ok(peering)
  const [status] = mirror.status()
  t.is(status.key, nobody)
  t.is(status.connected, false)
  t.is(status.rooms, 1)
  t.ok(status.bytes > 0, "the writers' bytes")
  t.is(status.mirrored, 0)
  t.is(status.syncedAt, null)
  await account.messages.addMessage(roomId, 'still works', { at: 2 })

  await mirror.setKeys([nobody])
  t.is(mirror.peering, peering, 'the same list keeps its client')

  // A writer that opens again isn't sent twice
  const before = mirror.cores.size
  room.base.emit('writer', { core: room.base.local })
  room.base.emit('writer', { core: room.base.local })
  t.ok(mirror.cores.size <= before + 1)

  await mirror.setKeys([])
  t.is(mirror.peering, null, 'no list, no client')
  t.alike(mirror.status(), [])
  t.exception(() => mirror.setKeys(['nope']), /not a blind peer key/)

  await account.close()
  t.is(mirror.rooms.size, 0, 'a closed room is forgotten')
  t.is(mirror.bases.size, 0)
  t.is(mirror.cores.size, 0)

  await mirror.close()
  await mirror.close()
  mirror.addRoom(room)
  mirror.addAutobase(room.base)
  mirror.addCore(room.blobs.core, {})
  await mirror.setKeys([nobody])
  t.is(mirror.peering, null, 'nothing starts once closed')
  t.is(mirror.rooms.size + mirror.bases.size + mirror.cores.size, 0)
})

test('should know a secure or ephemeral room by its flag, its list entry or its own record', async (t) => {
  const record = (info) => () => Promise.resolve(info === undefined ? null : { info })
  t.is(await isSecure({ secure: true }), true)
  t.is(await isSecure({ info: { secure: true } }), true)
  t.is(await isSecure({ info: null, getRoomInfo: record({ secure: true }) }), true, 'a joiner')
  t.is(await isSecure({ info: { at: 1 }, getRoomInfo: record() }), false, 'not written yet')
  t.is(await isSecure({ getRoomInfo: record(null) }), false)
  t.is(await isSecure({ secure: 'yes', info: { secure: 1 }, getRoomInfo: record({}) }), false)
  t.is(await isSecure({ ephemeral: true }), true, 'an ephemeral room too')
  t.is(await isSecure({ info: { ephemeral: true } }), true)
  t.is(await isSecure({ getRoomInfo: record({ ephemeral: true }) }), true)
})

test('should never send a secure room to a blind peer', async (t) => {
  t.timeout(120000)
  const swarms = await createSwarms(t, 2)
  const blind = await startBlindPeer(t, swarms.bootstrap)
  const keys = [blind.key]
  const a = await openUser(t, swarms[0], { keys, identity: await newIdentity() })
  const b = await openUser(t, swarms[1], { keys, identity: await newIdentity() })

  const secretId = await a.account.roomList.addRoom('Secure call', { at: 1, secure: true })
  const openId = await a.account.roomList.addRoom('Open room', { at: 2 })
  const rooms = await a.account.roomList.getRooms()
  const secretB = await b.account.roomList.joinRoom(
    rooms.find((room) => room.id === secretId).invite
  )
  await a.account.messages.addMessage(secretId, SECRET.a1, { at: 3 })
  await b.account.messages.addMessage(secretB, SECRET.b1, { at: 4 })
  await untilTexts(a.account, secretId, [SECRET.a1, SECRET.b1])
  await a.account.messages.addMessage(openId, 'an open message', { at: 5 })

  const secret = a.account.roomOpen._room(secretId)
  t.alike([...a.mirror.rooms], [a.account.roomOpen._room(openId)], "only A's open room")
  t.is(b.mirror.rooms.size, 0, 'the joiner read it in the room record')
  t.absent(a.mirror.bases.has(secret.base))
  t.absent(a.mirror.cores.has(secret.blobs.core))
  await untilMirrored(a.mirror)
  await untilMirrored(b.mirror) // B's account list still goes, encrypted

  const held = new Set()
  for await (const discoveryKey of blind.peer.store.storage.createDiscoveryKeyStream()) {
    held.add(b4a.toString(discoveryKey, 'hex'))
  }
  const ofSecret = [
    secret.base.discoveryKey,
    secret.base.local.discoveryKey,
    b.account.roomOpen._room(secretB).base.local.discoveryKey,
    secret.blobs.core.discoveryKey,
    ...secret.base.views().map(({ key }) => DiscoveryKey(key))
  ]
  t.ok(held.size > 0, 'it holds the open room and the accounts')
  for (const discoveryKey of ofSecret) {
    t.absent(held.has(b4a.toString(discoveryKey, 'hex')), 'no core of the secure room')
  }

  // Taking a blind peer off the list forgets when it last held everything
  t.ok(a.mirror.synced.has(blind.key))
  await a.mirror.setKeys([])
  t.is(a.mirror.synced.size, 0)
})

test('should keep files from before 5.1 readable, and never send them to a blind peer', async (t) => {
  t.timeout(120000)
  const swarms = await createSwarms(t, 2)
  const blind = await startBlindPeer(t, swarms.bootstrap)
  const keys = [blind.key]
  const a = await openUser(t, swarms[0], { keys, identity: await newIdentity() })
  const b = await openUser(t, swarms[1], { keys, identity: await newIdentity() })
  const roomA = await a.account.roomList.addRoom('Old files', { at: 1 })
  const [{ invite }] = await a.account.roomList.getRooms()
  const roomB = await b.account.roomList.joinRoom(invite)

  // The core rooms wrote files into before 5.1: by name, not encrypted
  const room = a.account.roomOpen._room(roomA)
  const legacy = new Hyperblobs(room.store.get({ name: 'blobs' }))
  await legacy.ready()
  const id = await legacy.put(b4a.from(SECRET.fileB))
  const ref = { key: IdEnc.normalize(legacy.core.key), ...id }
  const file = { name: 'old.txt', type: 'text/plain', size: SECRET.fileB.length, blob: ref }
  const messageId = await addLegacyMessage(room, '', { at: Date.now(), files: [file] })
  await untilMirrored(a.mirror)

  await untilTexts(b.account, roomB, [''])
  while (!(await b.account.roomOpen._room(roomB).getMessage(messageId))) await sleep(50)
  const [{ link }] = await b.account.transfers.getFiles(roomB, messageId)
  const roomOfB = b.account.roomOpen._room(roomB)
  const core = roomOfB.blobCores.get(ref.key)
  t.absent(roomOfB.sealed.has(ref.key), 'a plain core')
  t.is(roomOfB.clips.blobKeyOf(ref.key), null)
  t.is(
    b.account.roomOpen._blobsOf(ref.key).encryptionKey,
    null,
    'the blob server serves it as it is'
  )
  t.is(b.account.roomOpen._blobsOf(b4a.alloc(32, 9)), null, 'and a core no room opened, never')
  t.is(b4a.toString(await new Hyperblobs(core).get(ref)), SECRET.fileB, 'still readable')
  if (typeof fetch === 'function') t.is(await (await fetch(link)).text(), SECRET.fileB)
  t.absent(b.mirror.cores.has(core), 'never registered')
  t.absent(a.mirror.cores.has(legacy.core))

  const held = new Set()
  for await (const discoveryKey of blind.peer.store.storage.createDiscoveryKeyStream()) {
    held.add(b4a.toString(discoveryKey, 'hex'))
  }
  t.absent(held.has(b4a.toString(legacy.core.discoveryKey, 'hex')), 'not on the blind peer')
  await legacy.close()
})

test('should keep a room available from a blind peer alone, files and video messages included', async (t) => {
  t.timeout(240000)
  const swarms = await createSwarms(t, 5)
  const [swarmA, swarmB, swarmB2, swarmC, swarmA2] = swarms
  const blind = await startBlindPeer(t, swarms.bootstrap)
  const keys = [blind.key]

  const a = await openUser(t, swarmA, { keys, identity: await newIdentity() })
  const b = await openUser(t, swarmB, { keys, identity: await newIdentity() })
  await a.account.roomList.setProfile({ name: SECRET.name, look: 1, status: '' })

  const roomA = await a.account.roomList.addRoom(SECRET.room, { at: 1 })
  const [{ invite }] = await a.account.roomList.getRooms()
  const roomB = await b.account.roomList.joinRoom(invite)
  const room = a.account.roomOpen._room(roomA)

  // Both chat, B shares a file, and the blind peer gets all of it while both are online
  await a.account.messages.addMessage(roomA, SECRET.a1, { at: 2 })
  await b.account.messages.addMessage(roomB, SECRET.b1, { at: 3 })
  const fileB = await shareFile(t, b.account, roomB, 'plan.txt', SECRET.fileB)
  await untilTexts(b.account, roomB, [SECRET.a1, SECRET.b1])
  const synced = await untilMirrored(b.mirror)
  t.ok(synced.syncedAt <= Date.now(), 'B saw it hold everything')
  t.is(synced.rooms, 1)
  await b.close() // B goes offline

  // A goes on alone: a message, a file and a video message, and then A goes offline too
  await a.account.messages.addMessage(roomA, SECRET.a2, { at: 5 })
  const fileA = await shareFile(t, a.account, roomA, 'notes.txt', SECRET.fileA)
  const clipId = await a.account.transfers.startClip(roomA, {})
  await a.account.transfers.addClipChunk(roomA, clipId, b4a.from(SECRET.clip))
  await a.account.transfers.endClip(roomA, clipId)
  await untilMirrored(a.mirror)
  const views = room.base.views().map(({ key, signedLength }) => ({ key, signedLength }))
  // Every message's secret, B's included: A got them while B was online
  const secrets = new Map([...room.keys.keys].map(([id, secret]) => [id, b4a.from(secret)]))
  await a.close()

  // Everyone is offline but the blind peer. B comes back and finds what A did meanwhile,
  // sealed, and reads it: A wrapped each secret to B's prekey in A's keys core, which the blind
  // peer keeps without being able to open it (keybox.js)
  const b2 = await openUser(t, swarmB2, { dir: b.dir, keys, identity: b.identity })
  const roomOfB = b2.account.roomOpen._room(roomB)
  await untilTexts(b2.account, roomB, [SECRET.a1, SECRET.b1, SECRET.a2])
  while (!(await roomOfB.getMessage(clipId))?.sealed) await sleep(50)
  while (!(await roomOfB.getMessage(fileA.messageId)).sealed) await sleep(50)
  t.ok((await roomOfB.getMessage(fileA.messageId)).sealed, "A's file message opens, A away")
  t.ok((await roomOfB.getMessage(clipId)).sealed, "A's video message too")
  t.absent(roomOfB.messageKeys.missingKeys().includes(clipId), 'nothing to ask anyone for')
  t.ok(b2.mirror.cores.has(roomOfB.keybox.core), "B's keys core goes to the blind peer too")

  // A comes back, and B reads all of it
  const a2 = await openUser(t, swarmA2, { dir: a.dir, keys, identity: a.identity })
  const [{ link }] = await b2.account.transfers.getFiles(roomB, fileA.messageId)
  const coreA = roomOfB.media.get(fileA.file.blob.key).core
  t.absent(fileA.file.blob.encrypted, "the file is in its message's own core")
  t.ok(b2.mirror.cores.has(coreA), "A's file core went to the blind peer from B too")
  t.is(b4a.toString(await new Hyperblobs(coreA).get(fileA.file.blob)), SECRET.fileA)
  if (typeof fetch === 'function') {
    // The blob server reads it with its message's key (Node has fetch, Bare doesn't)
    t.is(await (await fetch(link)).text(), SECRET.fileA, 'served decrypted to the view')
  }

  const clip = await b2.account.transfers.getClip(roomB, clipId)
  t.is(clip.done, true)
  t.is(clip.fragments.length, 1)
  const { fragments } = await roomOfB.clips.getClip(clipId)
  const clipCore = roomOfB.media.get(fragments[0].blob.key).core
  t.is(b4a.toString(await new Hyperblobs(clipCore).get(fragments[0].blob)), SECRET.clip)
  await untilMirrored(b2.mirror)

  // What the blind peer clears first once it holds its budget: the files and the video message,
  // before the room's history
  const asked = (key) => blind.priorities.get(IdEnc.normalize(key))
  t.is(asked(fileA.file.blob.key), Mirror.BULK, "A's file goes first")
  t.is(asked(fileB.file.blob.key), Mirror.BULK, "and B's")
  t.is(asked(fragments[0].blob.key), Mirror.BULK, 'and the video message')
  t.is(asked(room.base.local.key), Mirror.HISTORY, "A's writer stays longer")
  t.is(asked(room.keybox.core.key), Mirror.HISTORY, "and A's keys core")
  await b2.close()
  await a2.close()

  // A device with only the room's keys gets the whole history from the blind peer alone
  const store = new Corestore(await t.tmp())
  const mirror = new Mirror(swarmC.dht, store.namespace('blind-peering'), { keys })
  const base = await openReader(store.namespace('reader'), swarmC, room)
  t.teardown(async () => {
    await mirror.close()
    await base.close()
    await store.close()
  })
  mirror.addAutobase(base)
  let all = []
  while (all.length < 6) {
    await sleep(50)
    all = await base.view.find('@capy/messages', {}).toArray()
  }
  t.ok(
    all.every((message) => message.box && message.text === ''),
    'every message, from the blind peer alone, sealed'
  )
  const aad = (id) => `capy/box\n${b4a.toString(room.base.key, 'hex')}\n${id}`
  const texts = all.map(
    (message) => open(message.box, secrets.get(message.id), aad(message.id)).text
  )
  t.ok(
    [SECRET.a1, SECRET.b1, SECRET.a2].every((text) => texts.includes(text)),
    'their secrets open them'
  )
  const named = await base.view.findOne('@capy/rooms', {})
  t.is(named.name, SECRET.room)

  for (const { key, signedLength } of views) {
    const core = store.get({ key })
    await core.ready()
    mirror.addCore(core, {})
    await core.download({ start: 0, end: signedLength }).done()
    t.ok(core.contiguousLength >= signedLength, 'a view core, as far as it was signed')
  }
  for (const [ref, text, messageId] of [
    [fileA.file.blob, SECRET.fileA, fileA.messageId],
    [fragments[0].blob, SECRET.clip, clipId],
    [fileB.file.blob, SECRET.fileB, fileB.messageId]
  ]) {
    const encryption = mediaKeyOf(secrets.get(messageId))
    const core = store.get({ key: IdEnc.decode(ref.key), encryption })
    await core.ready()
    mirror.addCore(core, {})
    t.is(b4a.toString(await new Hyperblobs(core).get(ref)), text, 'a file or a clip')
  }

  // The blind peer holds all of it and can read none of it
  const blocks = await blocksOf(blind)
  t.ok(blocks.length > 10, blocks.length + ' blocks on the blind peer')
  for (const [name, text] of Object.entries(SECRET)) {
    const needle = b4a.from(text.trim().slice(0, 24))
    t.absent(
      blocks.some((block) => b4a.indexOf(block, needle) !== -1),
      name + ' is nowhere in what it holds'
    )
  }
})

test('should refuse a blind peer that changes what it keeps: it can withhold, not forge', async (t) => {
  t.timeout(120000)
  const swarms = await createSwarms(t, 2)
  const [swarmA, swarmC] = swarms
  const blind = await startBlindPeer(t, swarms.bootstrap)
  const keys = [blind.key]

  const a = await openUser(t, swarmA, { keys, identity: await newIdentity() })
  const roomId = await a.account.roomList.addRoom('Tampered', { at: 1 })
  for (let i = 0; i < 3; i++) {
    await a.account.messages.addMessage(roomId, 'message ' + i, { at: 2 + i })
  }
  const { file, messageId } = await shareFile(t, a.account, roomId, 'big.txt', SECRET.fileA)
  await untilMirrored(a.mirror)
  const room = a.account.roomOpen._room(roomId)
  const writer = { key: room.base.local.key, length: room.base.local.length }
  const blobs = { key: IdEnc.decode(file.blob.key), index: file.blob.blockOffset }
  const encryptionKey = mediaKeyOf(room.keys.get(messageId)) // the file's own core
  await a.close()

  // The operator rewrites what it holds, in its own storage: a block of A's log becomes
  // another of its blocks, and a block of A's file turns into other bytes
  const stored = async (key, index) => {
    const core = blind.peer.store.get({ key, active: false })
    await core.ready()
    const block = await core.get(index, { wait: false })
    await core.close()
    return b4a.from(block)
  }
  const replayed = await stored(writer.key, 0)
  const flipped = await stored(blobs.key, blobs.index)
  for (let i = 0; i < flipped.byteLength; i++) flipped[i] ^= 0xff
  for (const [key, index, block] of [
    [writer.key, writer.length - 1, replayed],
    [blobs.key, blobs.index, flipped]
  ]) {
    const storage = await blind.peer.store.storage.resumeCore(DiscoveryKey(key))
    const tx = storage.write()
    tx.putBlock(index, block)
    await tx.flush()
  }
  t.alike(await stored(writer.key, writer.length - 1), replayed, 'it now holds the replay')

  // A fresh device gets the blocks it didn't touch, and never takes the ones it did
  const store = new Corestore(await t.tmp())
  const mirror = new Mirror(swarmC.dht, store.namespace('blind-peering'), { keys })
  t.teardown(async () => {
    await mirror.close()
    await store.close()
  })
  const log = store.get({ key: writer.key })
  const files = store.get({ key: blobs.key, encryption: encryptionKey })
  await log.ready()
  await files.ready()
  mirror.addCore(log, {})
  mirror.addCore(files, {})
  for (let i = 0; i < writer.length - 1; i++) await log.get(i)
  t.pass('the untouched blocks of the log arrive, signed by A')
  await t.exception(log.get(writer.length - 1, { timeout: 4000 }), 'the replayed block is refused')
  t.absent(await log.has(writer.length - 1))
  await t.exception(files.get(blobs.index, { timeout: 4000 }), 'the changed file block too')
  t.absent(await files.has(blobs.index))
})

function DiscoveryKey(key) {
  return require('hypercore-crypto').discoveryKey(key)
}

test('should keep a big file core off the blind peers, and know their keys (13.20)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const big = store.get({ name: 'a-big-file' })
  const small = store.get({ name: 'a-small-file' })
  await big.ready()
  await small.ready()
  const key = IdEnc.normalize(b4a.alloc(32, 7))
  const mirror = new Mirror(swarm.dht, store.namespace('blind-peering'), {
    keys: [key],
    skipCore: (core) => core === big
  })
  t.teardown(() => mirror.close())
  mirror.addCore(big, {})
  mirror.addCore(small, {})
  t.absent(mirror.cores.has(big), 'never registered')
  t.ok(mirror.cores.has(small))
  t.ok(mirror.hasPeer(b4a.alloc(32, 7)), 'one of the app’s blind peers')
  t.absent(mirror.hasPeer(b4a.alloc(32, 8)))
})
