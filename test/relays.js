const test = require('brittle')
const b4a = require('b4a')
const { EventEmitter } = require('events')
const DHT = require('hyperdht')
const Hyperswarm = require('hyperswarm')
const createTestnet = require('hyperdht/testnet')
const IdEncoding = require('hypercore-id-encoding')
const Network = require('../workers/lib/network')
const { Relays, MAX_RELAYS } = require('../workers/lib/relays')

const KEY = b4a.alloc(32, 1)
const OTHER = b4a.alloc(32, 2)
const THIRD = b4a.alloc(32, 3)
const ALL = [KEY, OTHER, THIRD]
const RANDOMIZED = { dht: { randomized: true } }

// A connection HyperDHT would open to a relay: open, or fail with a code, then close
function socket() {
  return new EventEmitter()
}

function opens(relays, key) {
  const s = socket()
  relays.watch(key, s)
  s.emit('open')
  return s
}

function fails(relays, key, code, { opened = false } = {}) {
  const s = socket()
  relays.watch(key, s)
  if (opened) s.emit('open')
  s.emit('error', Object.assign(new Error(code), { code }))
  s.emit('close')
  return s
}

// The relays picked over many calls
function picks(relays, n = 60) {
  const seen = new Set()
  for (let i = 0; i < n; i++) seen.add(IdEncoding.normalize(relays.through(true, {})))
  return seen
}

function idsOf(...keys) {
  return new Set(keys.map((key) => IdEncoding.normalize(key)))
}

test('should keep valid relay keys, in hex or z32, once each', (t) => {
  const relays = new Relays()
  t.is(relays.setKeys([IdEncoding.encode(KEY), b4a.toString(KEY, 'hex'), 'nope', 42, OTHER]), 2)
  t.alike(relays.keys, [KEY, OTHER])
  t.is(relays.setKeys('not a list'), 0, 'not a list: none')
  t.is(relays.setKeys(), 0)
})

test('should keep at most a few relays', (t) => {
  const relays = new Relays()
  const many = Array.from({ length: MAX_RELAYS + 4 }, (_, i) => b4a.alloc(32, i + 1))
  t.is(relays.setKeys(many), MAX_RELAYS)
})

test('should relay only after a direct connection failed, or behind a randomizing NAT', (t) => {
  const relays = new Relays()
  t.is(relays.through(true, RANDOMIZED), null, 'no relays: always direct')

  relays.setKeys([KEY, OTHER])
  t.is(relays.through(false, { dht: { randomized: false } }), null, 'a direct connection first')
  t.is(relays.through(false, undefined), null)
  t.ok([KEY, OTHER].includes(relays.through(true, {})), 'forced after a failed hole punch')
  t.ok([KEY, OTHER].includes(relays.through(false, RANDOMIZED)), 'this NAT randomizes')

  const { through } = relays // the swarm calls it unbound
  t.ok([KEY, OTHER].includes(through(true, {})))
})

test('should pick at random among the relays not tried yet, old and new keys alike', (t) => {
  const relays = new Relays()
  relays.setKeys(ALL)
  t.alike(picks(relays), idsOf(...ALL))
})

test('should prefer a relay whose connection opened, and keep to it', (t) => {
  const relays = new Relays()
  relays.setKeys(ALL)
  opens(relays, THIRD)
  t.alike(picks(relays), idsOf(THIRD), 'the one that answers, over the ones not tried')
  opens(relays, b4a.toString(KEY, 'hex')) // HyperDHT dials with a buffer; text is a key too
  t.alike(picks(relays), idsOf(KEY, THIRD), 'two that answer: either')
})

test('should leave out a relay the DHT can not find, or that does not answer', (t) => {
  const relays = new Relays()
  relays.setKeys(ALL)
  fails(relays, KEY, 'PEER_NOT_FOUND') // nobody listens on its key
  t.alike(picks(relays), idsOf(OTHER, THIRD), 'the ones not tried yet')
  fails(relays, OTHER, 'PEER_CONNECTION_FAILED') // its machine is gone, its record still there
  t.alike(picks(relays), idsOf(THIRD))
  opens(relays, THIRD)
  t.alike(picks(relays), idsOf(THIRD), 'and once it answers, still that one')
})

test('should leave out a relay that dropped an open connection, so the swarm’s retry goes elsewhere', (t) => {
  const relays = new Relays()
  relays.setKeys([KEY, OTHER])
  opens(relays, KEY)
  opens(relays, OTHER)
  fails(relays, KEY, 'ECONNRESET', { opened: true }) // the relay went away under a connection
  t.alike(picks(relays), idsOf(OTHER))
  fails(relays, OTHER, 'ETIMEDOUT', { opened: true })
  t.is(relays.keys.length, 2, 'both down: still relays to try')
})

test('should learn nothing from a connection this side closed, or its own DHT stopping', (t) => {
  const relays = new Relays()
  relays.setKeys([KEY, OTHER])
  opens(relays, OTHER)
  const s = opens(relays, KEY)
  s.emit('close') // HyperDHT let it go: the stream went direct, or ended
  t.alike(picks(relays), idsOf(KEY, OTHER), 'still up')

  fails(relays, KEY, 'SUSPENDED')
  fails(relays, KEY, 'NODE_DESTROYED')
  const plain = socket()
  relays.watch(KEY, plain)
  plain.emit('error', new Error('no code')) // not the network's
  plain.emit('close')
  const undone = socket()
  relays.watch(KEY, undone)
  undone.emit('close') // closed before it opened, with no error: HyperDHT no longer needed it
  t.alike(picks(relays), idsOf(KEY, OTHER), 'nothing changed')
})

test('should try the relay that failed longest ago once every one failed, and take it back when it opens', (t) => {
  let now = 0
  const relays = new Relays({ now: () => now })
  relays.setKeys(ALL)
  fails(relays, OTHER, 'PEER_NOT_FOUND')
  now = 10
  fails(relays, KEY, 'PEER_NOT_FOUND')
  now = 20
  fails(relays, THIRD, 'PEER_CONNECTION_FAILED')
  t.alike(picks(relays), idsOf(OTHER), 'a relay that may be back beats none')

  // The swarm's next attempt goes through it and fails again: the next one is tried
  now = 30
  fails(relays, OTHER, 'PEER_CONNECTION_FAILED')
  t.alike(picks(relays), idsOf(KEY))

  // It's back: its next connection opens, and it's the one picked
  opens(relays, KEY)
  t.alike(picks(relays), idsOf(KEY))

  relays.setKeys([THIRD])
  t.alike(relays.through(true, {}), THIRD, 'a lone relay that failed is still tried')
})

test('should listen to nothing but the app’s relays, and drop what a relay that left the list says', (t) => {
  const relays = new Relays({ random: () => 0 })
  relays.setKeys([KEY, OTHER])

  const stranger = socket()
  relays.watch(THIRD, stranger)
  t.is(
    stranger.listenerCount('open') + stranger.listenerCount('error'),
    0,
    'not a relay: untouched'
  )
  relays.watch('nope', stranger)
  relays.watch(undefined, stranger)
  t.is(stranger.listenerCount('close'), 0)

  // A relay leaves the list while its connection is open: what it says then is dropped
  const leaving = socket()
  relays.watch(KEY, leaving)
  relays.setKeys([OTHER])
  leaving.emit('open')
  relays.setKeys([KEY, OTHER])
  t.alike(picks(relays), idsOf(KEY), 'KEY came back with nothing known: first of the untried')
})

test('should keep what a relay that stays in the list said', (t) => {
  const relays = new Relays()
  relays.setKeys([KEY, OTHER])
  fails(relays, KEY, 'PEER_NOT_FOUND')
  relays.setKeys([IdEncoding.encode(KEY), OTHER])
  t.alike(picks(relays), idsOf(OTHER))
  relays.setKeys([OTHER])
  relays.setKeys([KEY, OTHER])
  t.alike(picks(relays), idsOf(KEY, OTHER), 'one that left and came back starts over')
})

test('should learn from HyperDHT’s own connections to the relays, through the network', async (t) => {
  const { bootstrap } = await createTestnet(3, (fn) => t.teardown(fn, { order: 2 }))
  const host = new DHT({ bootstrap, host: '127.0.0.1' })
  const live = DHT.keyPair()
  const relayServer = host.createServer((s) => s.on('error', () => {}))
  await relayServer.listen(live)
  const relays = new Relays({ random: () => 0 })
  const dht = new DHT({ bootstrap, host: '127.0.0.1' })
  const swarm = new Hyperswarm({ dht, relayThrough: relays.through })
  const network = new Network(swarm, { relays })
  t.teardown(
    async () => {
      network.close()
      await swarm.destroy()
      await host.destroy()
    },
    { order: 1 }
  )

  const nobody = DHT.keyPair().publicKey
  relays.setKeys([nobody, live.publicKey])
  // HyperDHT goes through a relay as it does for a peer that can't hole-punch: its own connection
  // to the relay first, with no options (lib/connect.js relayConnection)
  const first = swarm.dht.connect(nobody)
  first.on('error', () => {})
  await new Promise((resolve) => first.once('close', resolve))
  t.alike(relays.through(true, swarm), live.publicKey, 'the key nobody listens on is left out')

  const second = swarm.dht.connect(live.publicKey)
  second.on('error', () => {})
  await new Promise((resolve) => second.once('open', resolve))
  second.destroy()
  for (let i = 0; i < 20; i++) t.alike(relays.through(true, swarm), live.publicKey)
})
