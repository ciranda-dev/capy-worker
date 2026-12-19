// Message keys between members: the presence channel's tenth message
const test = require('brittle')
const b4a = require('b4a')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const Protomux = require('protomux')
const Presence = require('../workers/lib/presence')
const { TOPIC, createSwarms, waitFor } = require('./helpers')

const ROOM = b4a.from(TOPIC, 'hex')
const SECRET = crypto.randomBytes(32) // what the room's key gives every member
const ID = '000000000000001-0a0b0c0d'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function createPresence(t, swarm, opts) {
  const presence = new Presence(swarm, opts)
  t.teardown(() => presence.close())
  return presence
}

async function connect(a, b) {
  const connected = Promise.all([waitFor(a, 'connection'), waitFor(b, 'connection')])
  await a.join(ROOM, { client: true, server: true }).flushed()
  await b.join(ROOM, { client: true, server: true }).flushed()
  await connected
}

test('should hand message keys only to members, and only over their connection', async (t) => {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const a = createPresence(t, swarmA, { keySecret: SECRET })
  const b = createPresence(t, swarmB, { keySecret: SECRET })
  const stranger = createPresence(t, swarmC, { keySecret: crypto.randomBytes(32) })
  const peerOfA = waitFor(a, 'keys-peer')
  const peerOfB = waitFor(b, 'keys-peer')
  let strangerPeers = 0
  stranger.on('keys-peer', () => strangerPeers++)
  a.on('keys-peer', (peer) => t.ok(peer, 'a member'))
  a.open(ROOM)
  b.open(ROOM)
  stranger.open(ROOM)
  await connect(swarmA, swarmB)
  await connect(swarmA, swarmC)
  const toB = await peerOfA
  const toA = await peerOfB
  await waitFor(a, 'peers', (count) => count === 2)
  await sleep(200)
  t.is(strangerPeers, 0, 'one without the room key is never a member')

  const wanted = new Promise((resolve) => b.once('keys-want', (ids, peer) => resolve(ids)))
  t.is(a.keys.askKeys([ID], toB), 1)
  t.is(a.keys.askKeys([]), 0, 'nothing to ask for')
  t.alike(await wanted, [ID])

  const secret = crypto.randomBytes(32)
  const got = new Promise((resolve) => a.once('keys', resolve))
  t.is(b.keys.sendKeys([{ id: ID, secret }], toA), 1)
  t.alike(await got, [{ id: ID, secret }], 'the key, as it was')
  t.is(a.keys.sendKeys([{ id: ID, secret }]), 1, 'to every member at once: the stranger gets none')
  let strangerKeys = 0
  stranger.on('keys', () => strangerKeys++)
  await sleep(200)
  t.is(strangerKeys, 0)

  // Many keys go in batches
  const many = Array.from({ length: 300 }, (_, i) => ({
    id: String(i).padStart(15, '0') + '-0a0b0c0d',
    secret
  }))
  const batches = []
  b.on('keys', (entries) => batches.push(entries.length))
  a.keys.sendKeys(many, toB)
  while (batches.reduce((sum, n) => sum + n, 0) < 300) await sleep(20)
  t.alike(batches, [128, 128, 44])
})

test('should ignore message keys from a presence that has no key secret', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = createPresence(t, swarmA)
  const b = createPresence(t, swarmB, { keySecret: SECRET })
  let peers = 0
  a.on('keys-peer', () => peers++)
  b.on('keys-peer', () => peers++)
  a.open(ROOM)
  b.open(ROOM)
  await connect(swarmA, swarmB)
  await waitFor(b, 'peers', (count) => count === 1)
  await sleep(300)
  t.is(peers, 0, 'an app without keys (or before 9.2) is never asked')
  t.is(a.keys.askKeys([ID]), 0)
})

// A member running a modified Capy, speaking the channel by hand
async function rogue(t, { secret = null } = {}) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = createPresence(t, swarmA, { keySecret: SECRET, secret })
  a.open(ROOM)
  let channel = null
  swarmB.on('connection', (socket) => {
    socket.on('error', () => {})
    const encodings = [c.string, c.none, c.string, c.none, c.none, c.none, c.string]
    encodings.push(c.string, c.string, c.string)
    channel = Protomux.from(socket).createChannel({
      protocol: 'capy/presence',
      id: ROOM,
      messages: encodings.map((encoding) => ({ encoding }))
    })
    channel.open()
  })
  await connect(swarmA, swarmB)
  await waitFor(a, 'peers', (count) => count === 1)
  const [socket] = swarmB.connections
  const keys = channel.messages[9]
  const send = (value) => keys.send(typeof value === 'string' ? value : JSON.stringify(value))
  const cap = (key) => {
    const side = b4a.from([socket.isInitiator ? 1 : 0])
    const hash = crypto.hash([b4a.from('capy/keys-cap'), key, socket.handshakeHash, side])
    return b4a.toString(hash, 'hex')
  }
  return { a, socket, channel, send, cap }
}

test('should take wants and keys only after the proof, checked, capped and in bounds', async (t) => {
  const { a, send, cap } = await rogue(t)
  const heard = []
  a.on('keys-want', (ids) => heard.push(['want', ids]))
  a.on('keys', (entries) => heard.push(['keys', entries.length]))
  const key = 'ab'.repeat(32)

  // Before it proves the room's key: nothing counts
  send({ want: [ID] })
  send({ keys: [{ id: ID, key }] })
  send({ cap: cap(crypto.randomBytes(32)) }) // not the room's
  send({ cap: 'zz' })
  send('{not json')
  send([1, 2])
  send(null)
  await sleep(200)
  t.alike(heard, [], 'nothing from one that did not prove it is a member')

  const proven = waitFor(a, 'keys-peer')
  send({ cap: cap(SECRET) })
  await proven
  let again = 0
  a.on('keys-peer', () => again++)
  send({ cap: cap(SECRET) }) // twice is once
  send({ want: [ID, 42, '../etc', 'x'.repeat(65), { id: ID }] })
  send({ want: ['nothing-valid!'] })
  send({ want: 'not a list' })
  send({ keys: [{ id: ID, key }, { id: ID, key: 'nothex' }, { id: '?', key }, null, 7] })
  send({ keys: [{ id: ID, key: key.slice(2) }] })
  send({ keys: 'not a list' })
  send({ other: true })
  send({ keys: Array.from({ length: 500 }, () => ({ id: ID, key })) })
  send({ want: Array.from({ length: 500 }, () => ID) })
  send({ pad: 'x'.repeat(70 * 1024) }) // over the size cap: dropped as it decodes
  await sleep(300)
  t.is(again, 0)
  t.alike(heard, [
    ['want', [ID]],
    ['keys', 1],
    ['keys', 128],
    ['want', Array.from({ length: 128 }, () => ID)]
  ])

  // A flood: at most 64 messages in 10 s from one connection, and a connection that
  // proved no identity spends a quarter of the presence budgets: 24, these messages included
  heard.length = 0
  for (let i = 0; i < 200; i++) send({ want: [ID] })
  await sleep(500)
  t.ok(heard.length <= 24 && heard.length > 0, heard.length + ' of 200 heard')
  t.is(a.peers, 1, 'and the connection is still up')
})

test('should wait for the room secret before message keys in a secure room', async (t) => {
  const { a, send, cap } = await rogue(t, { secret: crypto.randomBytes(32) })
  let peers = 0
  a.on('keys-peer', () => peers++)
  send({ cap: cap(SECRET) })
  await sleep(300)
  t.is(peers, 0, 'a secure room tells nothing to one that did not prove its secret')
})

test('should send nothing on a connection that closed', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = createPresence(t, swarmA, { keySecret: SECRET })
  const b = createPresence(t, swarmB, { keySecret: SECRET })
  const peer = waitFor(a, 'keys-peer')
  a.open(ROOM)
  b.open(ROOM)
  await connect(swarmA, swarmB)
  const toB = await peer
  const gone = waitFor(a, 'peers', (count) => count === 0)
  await swarmB.destroy()
  await gone
  t.is(a.keys.sendKeys([{ id: ID, secret: crypto.randomBytes(32) }], toB), 0)
})
