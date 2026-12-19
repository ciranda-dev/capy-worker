const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const DHT = require('hyperdht')
const IdEnc = require('hypercore-id-encoding')
const BlindPeer = require('blind-peer')
const Account = require('../workers/lib/account')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { seal, newSecret } = require('../workers/lib/shred')
const { encodeBlock, decodeBlock, wrap, unwrap, LIFETIME } = require('../workers/lib/keybox')
const { createSwarms, newIdentity, linkKeys, sleep } = require('./helpers')
const { DAY, hex, idAt, until, openDevice, people, prekeyOf } = require('./helpers/keybox')

function newSwarm(t, bootstrap) {
  const swarm = new Hyperswarm({ dht: new DHT({ bootstrap, host: '127.0.0.1' }) })
  t.teardown(() => swarm.destroy(), { order: 1 })
  return swarm
}

// The docs' blind peer, on the test's DHT (as test/blind.js runs it)
async function startBlindPeer(t, bootstrap) {
  const swarm = new Hyperswarm({ dht: new DHT({ bootstrap, host: '127.0.0.1' }) })
  const peer = new BlindPeer(await t.tmp(), { swarm })
  await peer.listen()
  t.teardown(async () => {
    await peer.close()
    await swarm.destroy()
  })
  return { peer, key: IdEnc.normalize(peer.publicKey) }
}

// Resolves once every device's prekey is in every device's view
async function untilPrekeys(devices) {
  for (const device of devices) {
    for (const other of devices) {
      await until(async () => (await prekeyOf(device, other)) !== null, 'every prekey')
    }
  }
}

async function untilMirrored(mirror) {
  while (true) {
    const [peer] = mirror.status()
    if (peer.connected && peer.bytes > 0 && peer.mirrored === peer.bytes) return
    await sleep(50)
  }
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

// Every file of a device (its store, and its key files next to it) that holds `needle`
function filesHaving(dir, needle) {
  const found = []
  const check = (file) => {
    if (fs.readFileSync(file).includes(needle)) found.push(file)
  }
  const walk = (at) => {
    for (const name of fs.readdirSync(at)) {
      const file = path.join(at, name)
      if (fs.statSync(file).isDirectory()) walk(file)
      else check(file)
    }
  }
  walk(dir)
  for (const file of [dir + '-keys.json', dir + '-prekeys.json']) {
    if (fs.existsSync(file)) check(file)
  }
  return found
}

// A prekey record as a modified app may write it: any fields, signed by `identity`
function prekeyRecord(device, identity, fields = {}, { roomKey = device.room.hex } = {}) {
  const data = {
    writer: device.room.base.local.key,
    key: identity.key,
    prekey: crypto.encryptionKeyPair().publicKey,
    core: device.room.keybox.core.key,
    at: Date.now(),
    ...fields
  }
  data.proof = identity.sign(signable.prekey(roomKey, data))
  return data
}

function appendPrekey(device, data) {
  return device.room.base.append(Dispatch.encode('@capy/set-prekey', data))
}

// A sealed message as a modified app may send it: `wrapped` names any place, or none
async function sealedBy(device, text, { wrapped } = {}) {
  const room = device.room
  const at = Date.now()
  const id = String(at).padStart(15, '0') + '-' + hex(crypto.randomBytes(4))
  const secret = newSecret()
  const box = seal({ text }, secret, `capy/box\n${room.hex}\n${id}`)
  const info = { at }
  if (wrapped !== undefined) info.wrapped = wrapped
  const proof = device.identity.sign(signable.sealed(room.hex, id, info, box))
  await room.keys.set(id, secret)
  await room.base.append(Dispatch.encode('@capy/add-message', { id, text: '', info, proof, box }))
  return { id, secret }
}

test('should read what its author sent while you were away from a blind peer alone, and never after a delete', async (t) => {
  t.timeout(240000)
  const swarms = await createSwarms(t, 2)
  const blind = await startBlindPeer(t, swarms.bootstrap)
  const keys = [blind.key]
  const [a, b] = await people(t, 2, { keys, swarms })
  await untilPrekeys([a, b])
  t.ok(b.mirror.cores.has(b.room.keybox.core), "B's keys core goes to the blind peer")
  await untilMirrored(b.mirror)
  await b.close() // B goes away

  const text = 'capy-secret-said-while-you-were-away'
  const id = await a.room.messages.addMessage(text, { at: Date.now() })
  const { info } = await a.room.base.view.get('@capy/messages', { id })
  t.ok(Number.isSafeInteger(info.wrapped), 'it names where its copies are, signed')
  const secret = b4a.from(a.room.keys.get(id))
  const coreA = a.room.keybox.core.key
  const roomKey = a.room.base.encryptionKey
  await untilMirrored(a.mirror)
  await a.close() // and A goes too: nobody online has the secret

  // B comes back with only the blind peer online, and reads it
  const b2 = await openDevice(t, newSwarm(t, swarms.bootstrap), {
    dir: b.dir,
    identity: b.identity,
    keys
  })
  await until(async () => (await b2.room.getMessage(id))?.text === text, 'B reads it')
  t.ok((await b2.room.getMessage(id)).sealed)
  t.alike(b2.room.messageKeys.missingKeys(), [])
  t.ok(b2.mirror.cores.has(b2.room.keybox.cores.get(hex(coreA))), "A's keys core, from B too")

  // What the blind peer holds: ciphertext, and copies it can't open
  const held = await blocksOf(blind)
  t.ok(held.length > 0)
  t.absent(
    held.some((block) => b4a.indexOf(block, secret) !== -1 || b4a.indexOf(block, text) !== -1),
    'neither the secret nor the text, anywhere on the blind peer'
  )
  const kept = blind.peer.store.get({ key: coreA, encryption: roomKey, active: false })
  await kept.ready()
  const plain = await kept.get(info.wrapped, { wait: false })
  await kept.close()
  const block = decodeBlock(plain)
  t.is(block.id, id, 'with the room key, a block of copies for that message')
  t.absent(b4a.indexOf(plain, secret) !== -1, 'and still no secret in it')
  t.is(block.copies.length, 1, 'one copy: to B, the only other device')
  const pair = b2.room.prekeys.get(block.copies[0].prekey)
  const stolen = { publicKey: b4a.from(pair.publicKey), secretKey: b4a.from(pair.secretKey) }
  t.alike(unwrap(block.copies[0].box, stolen), secret, "B's prekey opens it, and only it")

  // Both online: A deletes it, and every honest device shreds it and clears its copies
  const a2 = await openDevice(t, newSwarm(t, swarms.bootstrap), {
    dir: a.dir,
    identity: a.identity,
    keys
  })
  await a2.room.edits.deleteMessage(id)
  for (const device of [a2, b2]) {
    await until(async () => (await device.room.getMessage(id))?.deleted, 'the tombstone')
    await device.room.messageKeys.settled()
    t.absent(device.room.keys.has(id), 'its secret is dropped')
  }
  t.absent(await b2.room.keybox.cores.get(hex(coreA)).has(info.wrapped), 'B cleared the copies')
  t.absent(await a2.room.keybox.core.has(info.wrapped), 'and A its own')
  const deleted = await b2.room.base.view.get('@capy/messages', { id })
  t.alike(await b2.room.keybox.clear(deleted), { blocks: 0, bytes: 0 })

  // A month on nobody wraps to that prekey, and nothing of its window is locked: B destroys its
  // private half. What the blind peer still keeps opens for nobody, with the room key or not
  const later = Date.now() + LIFETIME + DAY
  b2.room.keybox.now = () => later
  await b2.room.keybox.tick()
  t.is(b2.room.prekeys.get(stolen.publicKey), null, 'its private half is gone')
  t.absent(
    fs.readFileSync(b.dir + '-prekeys.json', 'utf8').includes(hex(stolen.secretKey)),
    'from its file too'
  )
  t.is(b2.room.prekeys.newest.at, later, 'a new prekey in its place')
  t.is((await prekeyOf(b2)).at, later, 'published')
  t.absent(b2.room.prekeys.list.some((pair) => unwrap(block.copies[0].box, pair)))
  for (const device of [a2, b2]) {
    t.alike(filesHaving(device.dir, secret), [], 'the secret is in no file, as bytes')
    t.alike(filesHaving(device.dir, b4a.from(hex(secret))), [], 'or as hex')
  }
})

// The account asks for the secret of a message it shows locked (wantKeys) as soon as it lists it,
// which can be before the room looks at the new messages itself: the key box still looks for its
// copy
test('should read it from the key box when the view asked for its secret first', async (t) => {
  t.timeout(240000)
  const swarms = await createSwarms(t, 2)
  const blind = await startBlindPeer(t, swarms.bootstrap)
  const keys = [blind.key]
  const [a, b] = await people(t, 2, { keys, swarms })
  await untilPrekeys([a, b])
  await untilMirrored(b.mirror)
  await b.close()

  const text = 'asked for before the room looked'
  const id = await a.room.messages.addMessage(text, { at: Date.now() })
  await untilMirrored(a.mirror)
  await a.close() // only the blind peer has the copies now

  const b2 = await openDevice(t, newSwarm(t, swarms.bootstrap), {
    dir: b.dir,
    identity: b.identity,
    keys,
    before: (room) => room.messageKeys.wantKeys([id]) // the account's askLocked, before the room's own look
  })
  t.alike(b2.room.messageKeys.missingKeys(), [id], 'asked for')
  await until(async () => (await b2.room.getMessage(id))?.text === text, 'B reads it')
  t.alike(b2.room.messageKeys.missingKeys(), [], 'and nothing is missing')
})

test('should open it from any member who keeps the copies, and give someone who joins later nothing old', async (t) => {
  t.timeout(120000)
  const all = await people(t, 2)
  const [a, b] = all
  await untilPrekeys([a, b])
  await b.close()
  const text = 'sent before C came in'
  const id = await a.room.messages.addMessage(text, { at: Date.now() })
  const { info } = await a.room.base.view.get('@capy/messages', { id })

  // C joins after: the box and A's block of copies come to it, and none of them is for C
  const c = await openDevice(t, newSwarm(t, all.bootstrap), {
    invite: await a.room.getInvite(),
    identity: await newIdentity()
  })
  await until(async () => (await c.room.getMessage(id))?.locked, 'C has the box')
  const copiesAtC = () => c.room.keybox.cores.get(hex(a.room.keybox.core.key))
  await until(async () => copiesAtC() && (await copiesAtC().has(info.wrapped)), 'the copies')
  await until(() => c.room.keybox.waiting.size === 0, 'C looked')
  t.ok((await c.room.getMessage(id)).locked, 'a newcomer opens nothing old')
  await a.close()

  // B comes back with only C online, who never had the secret: C serves A's copies
  const b2 = await openDevice(t, newSwarm(t, all.bootstrap), { dir: b.dir, identity: b.identity })
  await until(async () => (await b2.room.getMessage(id))?.text === text, 'B reads it, from C')
  t.ok((await c.room.getMessage(id)).locked, 'and C still can’t')

  // What is sent once C is in is wrapped to C too
  await untilPrekeys([b2, c])
  const after = await b2.room.messages.addMessage('for everyone here now', { at: Date.now() })
  await until(async () => (await c.room.getMessage(after))?.text === 'for everyone here now')
  t.pass('C reads what came after it')
})

test('should refuse forged prekeys, keep one per device under a flood, and stay the same everywhere', async (t) => {
  t.timeout(120000)
  const [a, m] = await people(t, 2)
  await untilPrekeys([a, m])
  const honest = await prekeyOf(a)
  const before = await prekeyOf(a, m)
  const other = await newIdentity()

  const forged = [
    prekeyRecord(m, m.identity, { key: a.identity.key }), // says A, signed by M
    { ...prekeyRecord(m, m.identity), proof: crypto.randomBytes(64) }, // a bad signature
    prekeyRecord(m, m.identity, {}, { roomKey: 'cd'.repeat(32) }), // signed for another room
    prekeyRecord(m, other), // another identity for M's writer
    prekeyRecord(m, m.identity, { core: crypto.randomBytes(32) }), // another keys core
    prekeyRecord(m, m.identity, { at: before.at - 1 }), // older than the one there
    prekeyRecord(m, m.identity, { prekey: crypto.randomBytes(33) }), // oversized
    prekeyRecord(m, m.identity, { core: crypto.randomBytes(31) }),
    { ...prekeyRecord(m, m.identity), proof: crypto.randomBytes(5000) },
    prekeyRecord(m, m.identity, { at: Number.MAX_SAFE_INTEGER })
  ]
  for (const data of forged) await appendPrekey(m, data)
  await appendPrekey(m, { ...honest }) // A's, replayed from M's writer: each device its own only
  const mark = await m.room.messages.addMessage('after the forgeries', { at: Date.now() })
  await until(async () => (await a.room.getMessage(mark))?.text === 'after the forgeries')
  for (const device of [a, m]) {
    t.alike(await prekeyOf(device, m), before, 'M’s prekey as it was')
    t.alike(await prekeyOf(device, a), honest, 'and A’s')
  }

  // A flood: each newer one replaces the one before, so the room keeps one per device
  let last = null
  for (let i = 1; i <= 300; i++) {
    last = prekeyRecord(m, m.identity, { at: before.at + i })
    await appendPrekey(m, last)
  }
  await until(async () => (await prekeyOf(a, m))?.at === last.at, 'the newest')
  for (const device of [a, m]) {
    const records = await device.room.base.view.find('@capy/prekeys', {}).toArray()
    t.is(records.length, 2, 'one per device')
  }
  const id = await a.room.messages.addMessage('one copy per device', { at: Date.now() })
  const { info } = await a.room.base.view.get('@capy/messages', { id })
  const block = decodeBlock(await a.room.keybox.core.get(info.wrapped))
  t.alike(
    block.copies.map((copy) => hex(copy.prekey)),
    [hex(last.prekey)],
    'wrapped once, to its newest'
  )
})

test('should wait out a member who withholds copies or writes garbage, and wrap to nobody removed', async (t) => {
  t.timeout(120000)
  const [a, b, m] = await people(t, 3)
  await untilPrekeys([a, b, m])
  const core = m.room.keybox.core
  // Garbage in M's keys core, a block for another message, a place nothing will ever fill, no
  // copies at all, and a copy sealed to someone who isn't in the room
  const start = core.length
  await core.append(b4a.from('not a block of copies'))
  await core.append(encodeBlock({ id: idAt(1), copies: [] }))
  const garbage = await sealedBy(m, 'points at garbage', { wrapped: start })
  const elsewhere = await sealedBy(m, 'points at another message', { wrapped: start + 1 })
  const never = await sealedBy(m, 'points past the end', { wrapped: 999 })
  const withheld = await sealedBy(m, 'wrapped to nobody')
  const outsider = crypto.encryptionKeyPair()
  const lent = await sealedBy(m, 'wrapped to someone outside', { wrapped: start + 2 })
  const box = wrap(lent.secret, outsider.publicKey)
  await core.append(encodeBlock({ id: lent.id, copies: [{ prekey: outsider.publicKey, box }] }))
  const sent = [garbage, elsewhere, never, withheld, lent]
  for (const device of [a, b]) {
    await until(async () => {
      const messages = await Promise.all(sent.map(({ id }) => device.room.getMessage(id)))
      return messages.every((message) => message?.locked)
    }, 'all of them, locked')
  }
  await until(() => b.room.keybox.waiting.size <= 1, 'only the one past the end still waits')
  const fine = await a.room.messages.addMessage('from an honest device', { at: Date.now() })
  await until(async () => (await b.room.getMessage(fine))?.text === 'from an honest device')
  for (const { id } of sent) {
    t.ok((await a.room.getMessage(id)).locked && (await b.room.getMessage(id)).locked)
  }

  // Presence brings what M's keys core didn't
  for (const device of [a, b, m]) linkKeys(t, device.room)
  m.room.emit(
    'keys',
    sent.map(({ id, secret }) => ({ id, secret }))
  )
  for (const device of [a, b]) {
    await until(
      async () => (await device.room.getMessage(withheld.id))?.text === 'wrapped to nobody'
    )
  }

  // The owner removes M: A's next message has no copy for M's prekey
  await a.room.people.setBan(m.identity.key, true, await a.room.people.writersOf(m.identity.key))
  await until(async () => (await a.room.base.system.get(m.room.base.local.key))?.isRemoved)
  const after = await a.room.messages.addMessage('not for M', { at: Date.now() })
  const { info } = await a.room.base.view.get('@capy/messages', { id: after })
  const block = decodeBlock(await a.room.keybox.core.get(info.wrapped))
  const ofM = await prekeyOf(a, m)
  t.absent(
    block.copies.some((copy) => b4a.equals(copy.prekey, ofM.prekey)),
    'none for M'
  )
  t.is(block.copies.length, 1, 'only B’s')
})

test('should put no prekey or keys core in a secure room, and refuse one there', async (t) => {
  t.timeout(120000)
  const swarms = await createSwarms(t, 2)
  const users = []
  for (const swarm of swarms) {
    const dir = await t.tmp()
    const store = new Corestore(dir)
    swarm.on('connection', (connection) => {
      connection.on('error', () => {})
      if (!store.closing) store.replicate(connection)
    })
    const identity = await newIdentity()
    const keysDir = dir + '-keys'
    const secureDir = dir + '-secure'
    const account = new Account(store.namespace('account'), swarm, { identity, keysDir, secureDir })
    t.teardown(async () => {
      await account.close()
      await store.close()
    })
    await account.ready()
    users.push({ account, identity, keysDir })
  }
  const [a, b] = users
  const secretId = await a.account.roomList.addRoom('Secure call', { at: 1 }, { secure: true })
  const openId = await a.account.roomList.addRoom('Open room', { at: 2 })
  const rooms = await a.account.roomList.getRooms()
  const secretB = await b.account.roomList.joinRoom(
    rooms.find((room) => room.id === secretId).invite
  )
  const secure = [a.account.roomOpen._room(secretId), b.account.roomOpen._room(secretB)]
  for (const room of secure) {
    t.is(room.keybox, null, 'no key box')
    t.is(room.prekeys, null, 'no prekeys')
  }
  t.ok(a.account.roomOpen._room(openId).keybox, 'an open room has its key box')
  await until(() => fs.existsSync(path.join(a.keysDir, openId + '.prekeys.json')))
  t.absent(fs.existsSync(path.join(a.keysDir, secretId + '.prekeys.json')), 'no prekeys file')

  // A member's modified app writes one anyway: refused
  const forged = {
    writer: secure[1].base.local.key,
    key: b.identity.key,
    prekey: crypto.encryptionKeyPair().publicKey,
    core: crypto.randomBytes(32),
    at: Date.now()
  }
  forged.proof = b.identity.sign(signable.prekey(secure[1].hex, forged))
  await secure[1].base.append(Dispatch.encode('@capy/set-prekey', forged))
  await b.account.messages.addMessage(secretB, 'only the chat', { at: 3 })
  const has = (room) =>
    room.messages.getMessages().then((all) => all.find((m) => m.text === 'only the chat'))
  await until(() => has(secure[0]), 'the chat')
  for (const room of secure) {
    t.is((await room.base.view.find('@capy/prekeys', {}).toArray()).length, 0, 'none in it')
  }
  t.is((await has(secure[0])).info.wrapped, undefined, 'its messages name no copies')
})
