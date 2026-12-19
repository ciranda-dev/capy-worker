// A watch's push (watchpush.js): a message's secret sealed to the person's own devices
// in blind-push's `extra`, so an Apple Watch with no iPhone near shows the text from the push
// alone. Read here the way the watch reads it: through blind-push's own createNotification (what
// the blind peer runs) and readNotification, with a store that knows nothing but the writer's core
const AccountRooms = require('../workers/lib/account-rooms')
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const DHT = require('hyperdht')
const IdEnc = require('hypercore-id-encoding')
const BlindPeer = require('blind-peer')
const blindPush = require('blind-push')
const Room = require('../workers/lib/room')
const Account = require('../workers/lib/account')
const Mirror = require('../workers/lib/blind')
const { KeyStore, newSecret, open } = require('../workers/lib/shred')
const { PreKeys, unwrap } = require('../workers/lib/keybox')
const { GAP, pushKey, topicsFor } = require('../workers/lib/push')
const {
  extraOf,
  extrasFor,
  openExtra,
  secretIn,
  VERSION,
  SLOTS,
  BOX
} = require('../workers/lib/watchpush')
const { createSwarms, newIdentity } = require('./helpers')

const BUDGET = 1466 // blind-push's MAX_PAYLOAD_BYTE_SIZE: sealed bytes a push may carry
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const hex = (buffer) => b4a.toString(buffer, 'hex')
const pairs = (n) => Array.from({ length: n }, () => crypto.encryptionKeyPair())

async function until(fn, what = 'it', ms = 60000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await sleep(25)
  }
}

test('should seal a message’s secret to someone’s newest prekeys in three boxes, whatever they have', (t) => {
  t.is(VERSION, 1)
  t.is(SLOTS, 3)
  t.is(BOX, 80, 'crypto_box_seal of 32 bytes, as a keys core holds it')
  const secret = newSecret()
  const [mac, phone, watch, old] = pairs(4)

  // version | index | count | 3 boxes: 243 bytes for an index under 253, then 2 and 4 more
  const one = extraOf(secret, [watch.publicKey], 7)
  t.is(one.byteLength, 1 + 1 + 1 + 3 * 80)
  t.alike([...one.subarray(0, 3)], [1, 7, 3])
  t.is(extraOf(secret, [watch.publicKey], 252).byteLength, 243)
  t.is(extraOf(secret, [watch.publicKey], 253).byteLength, 245)
  t.is(extraOf(secret, [watch.publicKey], 65535).byteLength, 245)
  t.is(extraOf(secret, [watch.publicKey], 65536).byteLength, 247)
  const all = [mac, phone, watch, old].map((pair) => pair.publicKey)
  t.is(extraOf(secret, all, 7).byteLength, 243, 'four devices: the same size as one')

  // Exactly one box opens for the watch; the decoys open for nobody
  const read = openExtra(one)
  t.is(read.index, 7)
  t.is(read.boxes.length, SLOTS)
  t.ok(read.boxes.every((box) => box.byteLength === BOX))
  t.alike(secretIn(read, [watch]), secret)
  t.is(read.boxes.filter((box) => unwrap(box, watch) !== null).length, 1)
  for (const pair of [mac, phone, old]) t.is(secretIn(read, [pair]), null)

  // The newest SLOTS prekeys, as keybox.targets lists them: the oldest of four gets none
  const four = openExtra(extraOf(secret, all, 7))
  for (const pair of [mac, phone, watch]) t.alike(secretIn(four, [pair]), secret)
  t.is(secretIn(four, [old]), null)
  t.alike(secretIn(four, [old, watch]), secret, 'the watch tries each of its own prekeys')

  // A prekey no box can be sealed to (a modified app's) is passed over; nobody left, no extra
  t.alike(
    secretIn(openExtra(extraOf(secret, [b4a.alloc(32), watch.publicKey], 7)), [watch]),
    secret
  )
  t.is(extraOf(secret, [b4a.alloc(32)], 7), null)
  t.is(extraOf(secret, [], 7), null)
  t.is(extraOf(b4a.alloc(16), [watch.publicKey], 7), null, 'not a secret')
  t.is(extraOf('secret', [watch.publicKey], 7), null)
  for (const index of [-1, 1.5, '7', null]) {
    t.is(extraOf(secret, [watch.publicKey], index), null, 'no block ' + index)
  }
})

test('should put the real box anywhere among the decoys', (t) => {
  const secret = newSecret()
  const [watch] = pairs(1)
  const seen = new Set()
  for (let i = 0; i < 60 && seen.size < SLOTS; i++) {
    const { boxes } = openExtra(extraOf(secret, [watch.publicKey], 0))
    seen.add(boxes.findIndex((box) => unwrap(box, watch) !== null))
  }
  t.alike([...seen].sort(), [0, 1, 2], 'in each place (missing one by chance in 60: under 1e-10)')
})

test('should read only an extra of this version and shape', (t) => {
  const secret = newSecret()
  const [watch] = pairs(1)
  const one = extraOf(secret, [watch.publicKey], 7)
  t.is(openExtra(b4a.concat([b4a.from([2]), one.subarray(1)])), null, 'another version')
  t.is(openExtra(one.subarray(0, one.byteLength - 1)), null, 'cut short')
  t.is(openExtra(b4a.from('garbage')), null)
  t.is(openExtra(b4a.alloc(0)), null)
  t.is(openExtra('extra'), null)
  t.is(openExtra(null), null)
  const boxes = (n) => b4a.concat([b4a.from([1, 7, n]), b4a.alloc(n * BOX)])
  t.is(openExtra(boxes(16)).boxes.length, 16, 'a later count still reads')
  t.is(openExtra(boxes(17)), null, 'too many')
  const none = openExtra(boxes(0))
  t.alike(none, { index: 7, boxes: [] })
  t.is(secretIn(none, [watch]), null)
})

// WATCH-PUSH.md's vectors, which the watch's kit checks itself against: an extra made once with
// the prekey of seed 02…02 (its boxes are random, so any other made so opens the same) for a block
// at 300, and a message's box sealed with the secret 03…03
test('should open the vectors WATCH-PUSH.md gives the watch', (t) => {
  const prekey = crypto.encryptionKeyPair(b4a.alloc(32, 2))
  t.is(hex(prekey.publicKey), '60346e7c911a5f6ba154129174cafe75b294ac3bbd5549632f48cec6266f8410')
  t.is(hex(prekey.secretKey), 'aa3c626bc9c38c8c201878ebb1d5b0b50ac40e8986c78793db1d4ef369fca1ce')
  const extra = openExtra(
    b4a.from(
      '01fd2c01038202a011b612de1794501b8e788c938934d94aabff6937661cb5734adab14b4e71621b040c4fc5' +
        '4ba8f446a57d7a197128b33b9eb2df44e0910ec038d285c955f3407dcdda870707af5664e0395380c9aaa6' +
        '8ffd00cdde56c1ac10b1c43b9cb1c4b4e6da498027fb584a696cd19e990eb95502441ba6c1dbb5cb69355e' +
        '1f5de3bf207469232efcd052fbd1e07b4eaff9433976698d7819e804617575702e7b4d48dd017cc4807211' +
        '2e8e11e0cc5bd8e85be0f449ace6a1a23299b9d106dbf70a78cb83345792f42e88793eef28e2f029b4a4d0' +
        '42dd7272d2dc304a18308e2524501867008e31c7228f2cb19f2bc53ffe',
      'hex'
    )
  )
  t.is(extra.index, 300)
  const secret = secretIn(extra, [prekey])
  t.alike(secret, b4a.alloc(32, 3))
  t.is(
    hex(crypto.hash([b4a.from('capy/message-text'), secret])),
    'aea2554a3fbf7856c685afdb1e69d3c104d755f43f71671922431ddbb7f1f8d2',
    'the text key'
  )
  const box = b4a.from(
    '504a96688169c9af3e6454dd9b0ea941d3f033463596aac07632d3ec61f917ff31bb9b363a0c6142f0f5cce8' +
      '1c9dbd37004130a3c9d5ff36',
    'hex'
  )
  const aad = 'capy/box\n' + 'cd'.repeat(32) + '\n001762000000000-0a0b0c0d'
  t.alike(open(box, secret, aad), { text: 'Hi from the wrist' })
  t.is(open(box, secret, aad.replace('cd', 'ce')), null, 'bound to the room and the id')
})

test('should give each person woken an extra sealed to their own devices only', (t) => {
  const secret = newSecret()
  const ana = crypto.randomBytes(32)
  const bo = crypto.randomBytes(32)
  const carla = crypto.randomBytes(32)
  const [anaWatch, anaMac, boPhone] = pairs(3)
  // As keybox.targets lists them: the newest first, people mixed
  const targets = [
    { key: ana, prekey: anaWatch.publicKey },
    { key: bo, prekey: boPhone.publicKey },
    { key: ana, prekey: anaMac.publicKey },
    { key: carla, prekey: b4a.alloc(32) } // a modified app's: nobody to seal to
  ]
  const extras = extrasFor({ secret, targets, index: 4 })
  t.alike([...extras.keys()], [hex(ana), hex(bo)])
  const anas = openExtra(extras.get(hex(ana)))
  t.alike(secretIn(anas, [anaWatch]), secret)
  t.alike(secretIn(anas, [anaMac]), secret)
  t.is(secretIn(anas, [boPhone]), null, 'never sealed to someone else')
  t.alike(secretIn(openExtra(extras.get(hex(bo))), [boPhone]), secret)
  t.is(secretIn(openExtra(extras.get(hex(bo))), [anaWatch]), null)
  t.is(extrasFor({ secret, targets: [], index: 4 }).size, 0)
})

// A device in a room the way the account opens one, its message keys and prekeys in memory
async function openRoom(t, swarm, { invite, identity }) {
  const store = new Corestore(await t.tmp())
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const room = new Room(store.namespace('room'), swarm, {
    invite,
    identity,
    keys: new KeyStore(),
    prekeys: new PreKeys()
  })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  return room
}

// What a watch does with a push, from blind-push's payload: a store that knows the sender's writer
// by its key and manifest (from the room's writers), with blind-push's referrer check on the push
// key, verifies the proof; the extra is read from what it opened
async function readAsWatch(t, core, key, payload) {
  const store = new Corestore(await t.tmp())
  const known = store.get({ key: core.key, manifest: core.manifest })
  await known.ready()
  await known.setUserData('referrer', key)
  const read = await blindPush.readNotification(store.storage, key, payload)
  await known.close()
  await store.close()
  return read
}

test('should carry the secret beside the message’s own block, which the watch opens to its text', async (t) => {
  t.timeout(120000)
  const swarms = await createSwarms(t, 2)
  const ana = await newIdentity()
  const bo = await newIdentity()
  const roomA = await openRoom(t, swarms[0], { identity: ana })
  await roomA.people.setOwner()
  const roomB = await openRoom(t, swarms[1], { invite: await roomA.getInvite(), identity: bo })
  const prekeyOf = (room, of) => room.base.view.get('@capy/prekeys', { writer: of.base.local.key })
  await until(async () => (await prekeyOf(roomA, roomB)) !== null, "Bo's prekey")
  const core = roomA.base.local
  const posted = []
  roomA.on('posted', (id, index) => posted.push({ id, index }))

  // Each message's block, as 'posted' says it, even with other writes of this device in between
  const [first, second] = await Promise.all([
    roomA.messages.addMessage('Lunch at one?', { at: Date.now() }),
    roomA.base.append(crypto.randomBytes(64)), // no operation: every device skips it
    roomA.messages.addMessage('Or two', { at: Date.now() + 1 }),
    roomA.base.append(crypto.randomBytes(64))
  ]).then(([one, , two]) => [one, two])
  t.alike(posted.map((one) => one.id).sort(), [first, second].sort())
  // The writer's block decoded as Autobase 7.28.2 writes it (what the watch decodes too): the
  // record is its node's value
  for (const { id, index } of posted) {
    const { node } = await core.get(index)
    t.ok(b4a.indexOf(node.value, b4a.from(id)) !== -1, 'block ' + index + ' is ' + id + "'s")
  }
  t.not(posted[0].index, posted[1].index)

  async function pushOf(text) {
    const id = await roomA.messages.addMessage(text, { at: Date.now() })
    const { index } = posted.find((one) => one.id === id)
    const targets = await roomA.keybox.targets(Date.now(), {
      only: (prekey) => b4a.equals(prekey.key, bo.key),
      max: Infinity
    })
    const extras = extrasFor({ secret: roomA.keys.get(id), targets, index })
    const extra = extras.get(bo.hex)
    const key = pushKey(roomA.base.encryptionKey, bo.hex, 'watch')
    const size = async (extra) =>
      (await blindPush.createNotification(core, { roomKey: key, index, extra })).payload.byteLength
    const push = await blindPush.createNotification(core, { roomKey: key, index, extra })
    return {
      id,
      text,
      index,
      key,
      extra,
      push,
      withBlock: await size(null), // what blind-push makes with no extra
      withoutBlock: await size(b4a.alloc(4000)) // and with an extra too large for any push
    }
  }

  // A short message: the block and the extra both ride, inside blind-push's budget
  const short = await pushOf('See you at the station at noon')
  t.is(short.extra.byteLength, 243)
  t.is(hex(short.push.discoveryKey), topicsFor(roomA.base.encryptionKey, bo.hex).watch)
  t.ok(short.push.payload.byteLength <= BUDGET)
  // blind-push's ProofPayload: a flags byte, the proof, and the extra as a buffer (its length, 1
  // byte under 253, then its bytes), sealed in a secretbox (24-byte nonce, 16-byte tag)
  t.is(short.push.payload.byteLength, short.withBlock + 1 + 243, 'the block kept, the extra beside')
  t.ok(short.withBlock > short.withoutBlock)
  t.comment(
    `sealed: ${short.withBlock} B with the block, ${short.withoutBlock} B without, ` +
      `${short.push.payload.byteLength} B with the extra (length ${core.length})`
  )
  const read = await readAsWatch(t, core, short.key, short.push.payload)
  t.alike(read.extra, short.extra)
  t.is(read.result.block.index, short.index)
  t.alike(read.result.block.value, await core.get(short.index, { raw: true, decrypt: false }))
  const extra = openExtra(read.extra)
  t.is(extra.index, short.index, 'the index the proof names')
  const secret = secretIn(extra, roomB.prekeys.list)
  t.alike(secret, roomA.keys.get(short.id), "Bo's own prekey opens it")
  t.is(secretIn(extra, roomA.prekeys.list), null, "never Ana's own devices")
  t.is(secretIn(extra, pairs(2)), null, 'nobody else')
  // The record in that block: its box opens with the secret, bound to the room and the id
  const record = await roomA.base.view.get('@capy/messages', { id: short.id })
  t.is(open(record.box, secret, `capy/box\n${roomA.hex}\n${short.id}`).text, short.text)

  // One too long for the block to ride: blind-push leaves the block out and keeps the extra, so
  // the watch still has the secret and the block's place to fetch it from
  const long = await pushOf('x'.repeat(900))
  t.is(long.withBlock, long.withoutBlock, 'no room for the block even alone')
  t.is(long.push.payload.byteLength, long.withoutBlock + 1 + 243)
  const late = await readAsWatch(t, core, long.key, long.push.payload)
  t.is(late.result.block, null)
  t.is(openExtra(late.extra).index, long.index)
  t.alike(secretIn(openExtra(late.extra), roomB.prekeys.list), roomA.keys.get(long.id))
})

// The docs' blind peer on the test's DHT, with no push gateway: what reaches it is all a device's
// side can see of the way to Apple (push-wake.js)
async function startBlindPeer(t, bootstrap) {
  const swarm = new Hyperswarm({ dht: new DHT({ bootstrap, host: '127.0.0.1' }) })
  const peer = new BlindPeer(await t.tmp(), { swarm })
  const requests = []
  peer.on('notification-rx', (request) => requests.push(request))
  await peer.listen()
  t.teardown(() => peer.close().then(() => swarm.destroy()))
  return { key: IdEnc.normalize(peer.publicKey), requests }
}

async function openUser(t, swarm, { keys, identity }) {
  const store = new Corestore(await t.tmp())
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const mirror = new Mirror(swarm.dht, store.namespace('blind-peering'), { keys })
  mirror.setPushKeys(keys)
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    mirror,
    keysDir: (await t.tmp()) + '-keys'
  })
  let closing = null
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
  return { mirror, account, identity, close }
}

test('should push a watch after the phone, only through the blind peers named for it', async (t) => {
  t.timeout(180000)
  const swarms = await createSwarms(t, 2)
  const blind = await startBlindPeer(t, swarms.bootstrap)
  const keys = [blind.key]
  const a = await openUser(t, swarms[0], { keys, identity: await newIdentity() })
  const b = await openUser(t, swarms[1], { keys, identity: await newIdentity() })
  const roomA = await a.account.roomList.addRoom('Wrist', { at: 1 })
  const [{ invite }] = await a.account.roomList.getRooms()
  const roomB = await b.account.roomList.joinRoom(invite)
  const room = a.account.roomOpen._room(roomA)
  const secret = room.base.encryptionKey
  const topicsB = topicsFor(secret, b.identity.hex)

  // Every open room but a secure one gives its watch topic too, but a room muted on the list
  t.alike(await b.account.roomList.getPushTopics(), [{ roomId: roomB, ...topicsB }])
  await b.account.readState.setRoomPrefs(roomB, { muted: true })
  await until(
    async () => (await b.account.roomList.getPushTopics())[0].watch === undefined,
    'the mute'
  )
  const { watch, ...phone } = topicsB
  t.alike(
    await b.account.roomList.getPushTopics(),
    [{ roomId: roomB, ...phone }],
    "a phone's as ever"
  )
  await b.account.readState.setRoomPrefs(roomB, { muted: false })
  await until(async () => (await b.account.roomList.getPushTopics())[0].watch === watch, 'unmuted')

  // Bo online: nobody to wake; then Bo's devices go quiet, their prekeys kept to read with
  const presence = a.account._live.get(roomA).presence
  await until(() => presence.online.has(b.identity.hex), 'Bo online')
  const boKeys = b.account.roomOpen._room(roomB).prekeys.list.map((pair) => ({
    publicKey: b4a.from(pair.publicKey),
    secretKey: b4a.from(pair.secretKey)
  }))
  t.is(
    await a.account.roomList._wake(roomA, 'watch', { id: 'x', index: 0 }),
    0,
    'no blind peer for it'
  )
  a.mirror.setWatchPushKeys(keys)
  const message = { id: await a.account.messages.addMessage(roomA, 'Hi', { at: 2 }), index: 0 }
  t.is(await a.account.roomList._wake(roomA, 'watch', message), 0, 'Bo is here')
  a.mirror.setWatchPushKeys([])
  await b.close()
  await until(() => !presence.online.has(b.identity.hex), 'Bo away')
  let clock = Date.now()
  a.account.pusher.now = () => clock

  // No blind peer named for a watch's pushes: the phone's push alone, as before
  await a.account.messages.addMessage(roomA, 'Are you there?', { at: 3 })
  await until(() => blind.requests.length > 0, "the phone's push")
  await sleep(500)
  t.is(blind.requests.length, 1)
  t.is(hex(blind.requests[0].destination.discoveryKey), topicsB.message)
  t.is(blind.requests[0].extra, null)

  // Named: the phone's first, then the watch's, for the message's own block, its extra sealed to
  // Bo's devices alone
  a.mirror.setWatchPushKeys(keys)
  clock += GAP.message
  const posted = []
  room.on('posted', (id, index) => posted.push({ id, index }))
  const id = await a.account.messages.addMessage(roomA, 'On my way', { at: 4 })
  await until(() => blind.requests.length > 2, "the watch's push")
  const [phonePush, watchPush] = blind.requests.slice(1)
  t.is(hex(phonePush.destination.discoveryKey), topicsB.message)
  t.is(phonePush.extra, null, "a phone's push carries nothing")
  t.is(hex(watchPush.destination.discoveryKey), topicsB.watch)
  t.alike(watchPush.destination.key, pushKey(secret, b.identity.hex, 'watch'))
  t.alike(watchPush.block.key, room.base.local.key)
  t.is(watchPush.block.index, posted[0].index)
  const extra = openExtra(watchPush.extra)
  t.is(extra.index, posted[0].index)
  t.alike(secretIn(extra, boKeys), room.keys.get(id))
  t.is(secretIn(extra, a.account.roomOpen._room(roomA).prekeys.list), null)
  const mine = Object.values(topicsFor(secret, a.identity.hex))
  t.absent(blind.requests.some((request) => mine.includes(hex(request.destination.discoveryKey))))

  // Its own gap: two in the same second are one watch push; a deleted message's secret is gone
  await a.account.messages.addMessage(roomA, 'Again', { at: 5 })
  await sleep(500)
  t.is(blind.requests.length, 3, 'the same second')
  clock += GAP.watch
  t.is(
    await a.account.roomList._wake(roomA, 'watch', { id: 'gone', index: 0 }),
    0,
    'no secret here'
  )

  // Never a secure room, a room this device doesn't have, or a call
  const secureId = await a.account.roomList.addRoom('Secure call', { at: 6, secure: true })
  t.is(await a.account.roomList._wake(secureId, 'watch', message), 0)
  t.is(await a.account.roomList._wake('no such room', 'watch', message), 0)
  t.is(await a.account.roomList._wake(roomA, 'watch'), 0, 'not without a message')
  t.alike(
    await AccountRooms.prototype._watchExtras.call(
      { account: a.account },
      { keys: { get: () => newSecret() }, keybox: null },
      [b.identity.hex],
      message
    ),
    new Map(),
    'no key box'
  )
  t.alike(await a.account.roomList._watchExtras(room, [], message), new Map(), 'nobody to wake')
})
