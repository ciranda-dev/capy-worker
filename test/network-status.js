const test = require('brittle')
const b4a = require('b4a')
const { EventEmitter } = require('events')
const Network = require('../workers/lib/network')
const { Relays } = require('../workers/lib/relays')
const { createSwarms, waitFor } = require('./helpers')

const { statusOf, natOf, bootstrapOf, routeOf, DEFAULT_PORT, FAILURES, PUNCH_FAILURES } = Network
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// What a HyperDHT node knows, as plain fields: bootstrapped, behind a NAT that keeps its port
function fakeDht(fields = {}) {
  return {
    destroyed: false,
    suspended: false,
    bootstrapped: true,
    online: true,
    degraded: false,
    firewalled: true,
    host: '203.0.113.42',
    randomized: false,
    nodes: { length: 20 },
    stats: {
      requests: { responses: 100 },
      punches: { consistent: 1, random: 2, open: 3, tryLater: 4 },
      relaying: { attempts: 5, successes: 4, aborts: 1 }
    },
    ...fields
  }
}

// A socket HyperDHT's connect() would return, and where its UDX stream runs
function fakeSocket(stream = null) {
  const socket = new EventEmitter()
  socket.rawStream = stream
  return socket
}

// A swarm with the few things Network reads, and listeners it can count
function fakeSwarm(dht = {}) {
  const emitter = (target) => {
    const listeners = new Map()
    target.on = (name, fn) => listeners.set(name, (listeners.get(name) || new Set()).add(fn))
    target.removeListener = (name, fn) => listeners.get(name)?.delete(fn)
    target.emit = (name) => {
      for (const fn of listeners.get(name) || []) fn()
    }
    target.listening = (name) => listeners.get(name)?.size || 0
    return target
  }
  const dials = []
  return emitter({
    connections: new Set([{}, {}]),
    keyPair: { publicKey: b4a.alloc(32, 2) },
    stats: { connects: { client: { attempted: 6, opened: 2 }, server: { opened: 1 } } },
    dials, // what connect() was asked for, and the socket it gave
    dht: emitter({
      ...fakeDht(),
      nodes: { length: 3 },
      defaultKeyPair: { publicKey: b4a.alloc(32, 1) },
      bootstrapNodes: [],
      localAddress: () => ({ host: '192.168.1.2', port: DEFAULT_PORT }),
      fullyBootstrapped: () => Promise.resolve(),
      toArray: () => [],
      refresh() {},
      ping: () => Promise.reject(new Error('timeout')),
      connect(key, opts) {
        const socket = fakeSocket()
        dials.push({ key, opts, socket, self: this })
        return socket
      },
      ...dht
    })
  })
}

// Nothing connected or dialled yet: what connections() says with the fake DHT's counters
const QUIET = {
  direct: 2,
  relayed: 0,
  failed: 0,
  punches: { consistent: 1, random: 2, open: 3, tryLater: 4 },
  relaying: { attempts: 5, successes: 4, aborts: 1 },
  connects: { attempted: 6, opened: 2, accepted: 1 },
  failures: []
}

const coded = (code) => Object.assign(new Error(code), { code })
const noop = () => {}

test('should name the network state from what the DHT knows', (t) => {
  t.alike(statusOf(fakeDht()), { status: 'good', reason: null }, 'a NAT that keeps its port')
  t.alike(statusOf(fakeDht({ firewalled: false })), { status: 'open', reason: null })
  t.alike(statusOf(fakeDht({ randomized: true })), { status: 'limited', reason: 'nat' })
  t.alike(statusOf(fakeDht({ host: null })), { status: 'limited', reason: 'nat' }, 'no address')
  t.alike(statusOf(fakeDht({ degraded: true })), { status: 'limited', reason: 'loss' })
  t.alike(statusOf(fakeDht({ degraded: true, firewalled: false })).reason, 'loss')
  t.alike(statusOf(fakeDht({ bootstrapped: false })), { status: 'checking', reason: null })

  const offline = { status: 'offline', reason: null }
  t.alike(statusOf(fakeDht({ online: false })), offline)
  t.alike(statusOf(fakeDht({ nodes: { length: 0 } })), offline, 'no DHT node answered')
  t.alike(statusOf(fakeDht({ destroyed: true })), offline)
  t.alike(statusOf(fakeDht({ suspended: true, bootstrapped: false })), offline)
})

test('should read a test nobody answered as offline until the DHT hears back', (t) => {
  const quiet = { asked: 5, answered: 0, responses: 100 }
  t.is(statusOf(fakeDht(), quiet).status, 'offline')
  const later = fakeDht({ stats: { requests: { responses: 101 } } })
  t.is(statusOf(later, quiet).status, 'good', 'a node answered since')
  t.is(statusOf(fakeDht(), { ...quiet, answered: 2 }).status, 'good')
  t.is(statusOf(fakeDht(), { ...quiet, asked: 0 }).status, 'good', 'nobody to ask')
})

test('should say the NAT type', (t) => {
  t.is(natOf(fakeDht({ firewalled: false })), 'open')
  t.is(natOf(fakeDht()), 'consistent')
  t.is(natOf(fakeDht({ randomized: true })), 'random')
  t.is(natOf(fakeDht({ host: null })), null)
})

test('should ping the bootstrap nodes by the address they suggest, never a name', (t) => {
  const dht = {
    bootstrapNodes: [
      { host: '88.99.3.86@node1.hyperdht.org', port: 49737 },
      { host: 'node2.hyperdht.org', port: 49737 },
      { host: '127.0.0.1', port: 9000 },
      ...Array.from({ length: 6 }, (_, i) => ({ host: '10.0.0.' + i, port: 1 }))
    ]
  }
  const nodes = bootstrapOf(dht)
  t.alike(nodes.slice(0, 2), [
    { host: '88.99.3.86', port: 49737 },
    { host: '127.0.0.1', port: 9000 }
  ])
  t.is(nodes.length, 5, 'a few')
})

test('should say what this device sees, keys in hex', (t) => {
  const relays = new Relays()
  const network = new Network(fakeSwarm(), { relays, version: '6.34.1' })
  t.alike(network.status(), {
    status: 'good',
    reason: null,
    relay: false,
    version: '6.34.1',
    peers: 2,
    port: DEFAULT_PORT,
    defaultPort: true,
    ip: '203.0.113.42',
    nat: 'consistent',
    nodes: 3,
    dhtKey: '01'.repeat(32),
    swarmKey: '02'.repeat(32),
    test: null,
    connections: QUIET
  })
  relays.setKeys([b4a.alloc(32, 9)])
  t.is(network.status().relay, true, 'a blind relay stands by')

  const unbound = new Network(fakeSwarm({ localAddress: () => null }))
  t.is(unbound.status().port, null, 'no socket yet')
  t.is(unbound.status().relay, false, 'no relays')
  t.is(unbound.status().version, null)
  const closed = new Network(
    fakeSwarm({
      localAddress() {
        throw new Error('closed')
      }
    })
  )
  t.is(closed.status().port, null, 'a socket already closed')
  const other = new Network(fakeSwarm({ localAddress: () => ({ host: '', port: 50000 }) }))
  t.is(other.status().defaultPort, false, 'the default was taken')
})

test('should test by pinging known nodes, else the bootstrap nodes', async (t) => {
  const pinged = []
  let refreshed = 0
  const swarm = fakeSwarm({
    toArray: ({ limit }) =>
      [
        { host: '1.1.1.1', port: 1 },
        { host: '2.2.2.2', port: 2 },
        { host: '3.3.3.3', port: 3 }
      ].slice(0, limit),
    refresh: () => refreshed++,
    ping(node) {
      pinged.push(node.host)
      if (node.host === '3.3.3.3') return Promise.reject(new Error('timeout'))
      return Promise.resolve({ rtt: node.port * 10 })
    }
  })
  const network = new Network(swarm, { now: () => 1234 })
  const [first, second] = await Promise.all([network.test(), network.test()])
  t.alike(pinged, ['1.1.1.1', '2.2.2.2', '3.3.3.3'], 'two clicks, one test')
  t.is(refreshed, 1, 'and a refresh of the routing table')
  t.alike(first.test, { at: 1234, asked: 3, answered: 2, rtt: 15 })
  t.alike(second, first)
  t.is(first.status, 'good')

  // It knows no node: the bootstrap nodes, and nobody answers
  const lost = fakeSwarm({ bootstrapNodes: [{ host: '9.9.9.9', port: 49737 }] })
  const alone = await new Network(lost).test()
  t.alike({ ...alone.test, at: 0 }, { at: 0, asked: 1, answered: 0, rtt: null })
  t.is(alone.status, 'offline', 'nobody answered')

  // The swarm went while the DHT finished its first lookup
  const gone = new Network(fakeSwarm({ destroyed: true }))
  t.is((await gone.test()).test, null, 'nothing tested')
})

test('should check the connection for the lobby with a test that looks like a call (16v)', async (t) => {
  const swarm = fakeSwarm({
    toArray: () => [{ host: '1.1.1.1', port: 1 }],
    ping: () => Promise.resolve({ rtt: 40 })
  })
  let now = 0
  const network = new Network(swarm, { now: () => now })
  let runs = 0
  const reading = { lost: 0, jitter: 2, rate: 660000, need: 662272, holds: 'video', rtt: 30 }
  const probe = () => {
    runs++
    return Promise.resolve({ online: 1, asked: 1, answered: 1, readings: [reading], links: [] })
  }
  const good = await network.callTest('r1', probe)
  t.is(good.source, 'peers', 'counted with the people of the room')
  t.is(good.level, 'good')
  t.is(good.nat, 'consistent', 'this fake NAT keeps its port')
  t.is(good.rtt, 30, 'the people’s round trip, never the DHT nodes’')

  // Asked again at once: the test that just ran; a fresh one a little later runs again
  t.is(await network.callTest('r1', probe), good, 'one burst for two asks this close')
  now += Network.AGAIN
  await network.callTest('r1', probe)
  t.is(runs, 2, 'a fresh test runs again')
  // The call's card while alone in it takes the last one while it is recent
  now += Network.REUSE - 1
  await network.callTest('r1', probe, { fresh: false })
  t.is(runs, 2, 'a minute old is still recent')
  now += 1
  await network.callTest('r1', probe, { fresh: false })
  t.is(runs, 3, 'older is not')

  // Two asks while one runs are that one
  let release = null
  const slowProbe = () => new Promise((resolve) => (release = () => resolve(null)))
  const first = network.callTest('r2', slowProbe)
  const second = network.callTest('r2', probe)
  await new Promise((resolve) => setImmediate(resolve))
  release()
  t.is(await first, await second, 'the same test')
  t.is(runs, 3, 'the second ask ran nothing')

  // Nobody online, or a room that isn't open here: nothing measured, and no verdict
  const alone = await network.callTest('r3', () => null)
  t.is(alone.source, 'none')
  t.is(alone.level, null)
  const broken = await network.callTest('r4', () => Promise.reject(new Error('gone')))
  t.is(broken.level, null, 'a test that failed measured nothing')

  // A DHT test that never comes back: what the DHT knows without it
  const slow = new Network(
    fakeSwarm({ bootstrapped: false, fullyBootstrapped: () => new Promise(() => {}) })
  )
  const late = await slow.callTest('r1', () => null, { wait: 20 })
  t.is(late.level, null, 'still checking: nothing to say')
  t.is(late.status, 'checking')

  // A DHT test that fails: the check fails, and nothing of it is kept
  const failing = new Network(fakeSwarm())
  failing.test = () => Promise.reject(new Error('Node destroyed'))
  await t.exception(() => failing.callTest('r1', () => null), /Node destroyed/)
  t.is(failing._calls.size, 0)
  network.close()
  t.is(network._calls.size, 0, 'closing forgets the tests')
})

test('should push what changed while watched, once for changes together', async (t) => {
  const swarm = fakeSwarm()
  const pushed = []
  const network = new Network(swarm, { onchange: (status) => pushed.push(status) })
  network.watch()
  network.watch()
  t.is(swarm.listening('update'), 1, 'the swarm, once')
  t.is(swarm.dht.listening('nat-update'), 1)
  swarm.emit('update')
  swarm.dht.emit('network-update')
  swarm.dht.emit('ready')
  await sleep(400)
  t.is(pushed.length, 1, 'one push')
  t.is(pushed[0].peers, 2)

  swarm.emit('update')
  network.close() // the tab closed before it went
  network.unwatch()
  await sleep(400)
  t.is(pushed.length, 1, 'nothing after unwatch')
  t.is(swarm.listening('update'), 0)
  t.is(swarm.dht.listening('persistent'), 0)

  // Without onchange it pushes to nobody
  const quiet = new Network(swarm)
  quiet.watch()
  swarm.dht.emit('persistent')
  await sleep(400)
  quiet.unwatch()
  t.pass('no listener')
})

test('should read a real swarm on a local DHT', async (t) => {
  const [a, b] = await createSwarms(t, 2)
  const pushed = []
  const network = new Network(a, { version: '6.34.1', onchange: (status) => pushed.push(status) })
  t.teardown(() => network.close())
  network.watch()

  const before = network.status()
  t.ok(['checking', 'good', 'open'].includes(before.status), 'joining, or joined: ' + before.status)
  t.is(before.peers, 0)

  await a.dht.fullyBootstrapped()
  const joined = network.status()
  t.ok(['good', 'open'].includes(joined.status), 'on the DHT: ' + joined.status)
  t.is(joined.ip, '127.0.0.1', 'the address the DHT nodes see')
  t.ok(Number.isInteger(joined.port) && joined.port > 0, 'a UDP port')
  t.is(joined.port, a.dht.localAddress().port)
  t.ok(joined.nodes > 0, 'it knows DHT nodes')
  t.ok(/^[0-9a-f]{64}$/.test(joined.dhtKey) && /^[0-9a-f]{64}$/.test(joined.swarmKey))
  t.not(joined.dhtKey, joined.swarmKey, 'the swarm and its DHT have key pairs of their own')
  t.is(joined.swarmKey, b4a.toString(a.keyPair.publicKey, 'hex'))

  // A peer: the swarm's connection counts, and the open tab hears it
  const topic = b4a.alloc(32, 7)
  await a.join(topic, { server: true, client: false }).flushed()
  const connected = waitFor(a, 'connection')
  b.join(topic, { server: false, client: true })
  await connected
  await sleep(400)
  t.is(network.status().peers, 1, 'one peer connected')
  t.ok(
    pushed.some((status) => status.peers === 1),
    'pushed while watched'
  )

  const tested = await network.test()
  t.ok(tested.test.asked > 0, 'asked some DHT nodes')
  t.ok(tested.test.answered > 0, 'and they answered')
  t.ok(Number.isInteger(tested.test.rtt), 'in some ms')

  // Bruno's connection, as the swarm and the DHT count it: direct, on a local DHT
  const seen = network.status().connections
  t.is(seen.direct, 1, 'one direct connection')
  t.is(seen.relayed, 0, 'none through a relay')
  t.is(seen.connects.accepted, 1, 'ana accepted it')
  t.is(seen.failed, 0)

  // A peer nobody is: the swarm dials it, and again a while later, and each finds no one
  const nobody = b4a.alloc(32, 0x42)
  a.joinPeer(nobody)
  await until(() => network.connections().failures.length >= 2, 'two failed dials')
  a.leavePeer(nobody)
  const [second, first] = network.connections().failures
  t.is(first.code, 'PEER_NOT_FOUND', 'the peer isn’t on the DHT')
  t.is(first.relay, false, 'no relay stood by')
  t.alike(first.retry, { relay: false, opened: false }, 'the swarm dialled it again, in vain')
  t.is(second.code, 'PEER_NOT_FOUND')
  t.ok(network.connections().connects.attempted >= 2, 'the swarm counts its dials')
  t.ok(second.at >= first.at && first.at > 0, 'when')
  t.absent(JSON.stringify(network.status().connections).includes('42'.repeat(32)), 'no key')

  network.close()
  t.absent(Object.prototype.hasOwnProperty.call(a.dht, 'connect'), 'HyperDHT’s own connect again')
})

test('should count the connections that run through a relay, per address', (t) => {
  const udp = {}
  const other = {}
  const at = (socket, host, port) => ({ rawStream: { socket, remoteHost: host, remotePort: port } })
  const relay = at(udp, '198.51.100.7', 49737) // HyperDHT's connection to the relay
  const relayed = at(udp, '198.51.100.7', 49737) // a stream it carries, on its socket
  const seeder = at(udp, '198.51.100.7', 49737) // a peer on the relay's own DHT node
  const peer = at(udp, '203.0.113.9', 50000)
  t.alike(routeOf(new Set([relayed, peer]), new Set([relay])), { direct: 1, relayed: 1 })
  t.alike(
    routeOf(new Set([relayed, seeder, peer]), new Set([relay])),
    { direct: 2, relayed: 1 },
    'one relay connection carries one stream'
  )
  t.alike(
    routeOf(new Set([relayed, seeder]), new Set([relay, at(udp, '198.51.100.7', 49737)])),
    { direct: 0, relayed: 2 },
    'two relay connections, two streams'
  )
  t.alike(
    routeOf(new Set([at(other, '198.51.100.7', 49737)]), new Set([relay])),
    { direct: 1, relayed: 0 },
    'the same address from another UDP socket'
  )
  const nowhere = [{ rawStream: null }, { rawStream: { socket: null } }, at(udp, null, 0)]
  t.alike(
    routeOf(new Set([relayed, ...nowhere]), new Set(nowhere)),
    { direct: 4, relayed: 0 },
    'streams that run nowhere yet'
  )
  t.alike(routeOf(new Set(), new Set([relay])), { direct: 0, relayed: 0 })
})

test('should keep the swarm’s failed dials, their codes and what the next dial did', (t) => {
  const swarm = fakeSwarm()
  let now = 1000
  const network = new Network(swarm, { relays: new Relays(), now: () => now })
  const { keyPair } = swarm
  const dial = (key, opts) => swarm.dht.connect(key, opts)
  const fail = (socket, err) => {
    socket.emit('error', err)
    socket.emit('close')
  }
  const peer = b4a.alloc(32, 5)
  const RELAY = b4a.alloc(32, 9)

  // Both NATs randomize: the swarm dials again, through the relay, and that one opens
  const first = dial(peer, { keyPair, relayThrough: null })
  t.is(swarm.dials[0].self, swarm.dht, 'HyperDHT dials as itself')
  t.is(swarm.dials[0].opts.keyPair, keyPair, 'with what the swarm gave')
  fail(first, coded('HOLEPUNCH_DOUBLE_RANDOMIZED_NATS'))
  t.is(network.connections().failed, 1)
  t.alike(network.connections().failures, [
    { code: 'HOLEPUNCH_DOUBLE_RANDOMIZED_NATS', at: 1000, relay: false, retry: null }
  ])
  now = 2000
  const second = dial(peer, { keyPair, relayThrough: RELAY })
  t.alike(network.connections().failures[0].retry, { relay: true, opened: null }, 'retrying')
  second.emit('open')
  t.alike(network.connections().failures[0].retry, { relay: true, opened: true }, 'it opened')
  fail(second, coded('ECONNRESET')) // the open connection's own, later
  t.is(network.connections().failed, 1, 'an open connection’s error isn’t a failed dial')
  t.alike(network.connections().failures[0].retry, { relay: true, opened: true })
  dial(peer, { keyPair }).emit('close')
  t.alike(network.connections().failures[0].retry, { relay: true, opened: true }, 'retried once')

  // A retry that fails too is a failure of its own, for the next dial to follow
  const other = b4a.alloc(32, 6)
  fail(dial(other, { keyPair }), coded('PEER_NOT_FOUND'))
  now = 3000
  fail(dial(other, { keyPair, relayThrough: RELAY }), coded('RELAY_ABORTED'))
  const [newest, older] = network.connections().failures
  t.alike(older, {
    code: 'PEER_NOT_FOUND',
    at: 2000,
    relay: false,
    retry: { relay: true, opened: false }
  })
  t.alike(newest, { code: 'RELAY_ABORTED', at: 3000, relay: true, retry: null })

  // One that closes without a code (Hyperswarm's duplicate) is over, and isn't a failure
  fail(dial(other, { keyPair }), new Error('Duplicate connection'))
  t.alike(network.connections().failures[0].retry, { relay: false, opened: false })
  t.is(network.connections().failed, 3)

  // A blind peer's, a secure room's or a report's dial is not the swarm's
  const theirs = dial(peer, { keyPair: { publicKey: b4a.alloc(32, 3) } })
  theirs.on('error', noop) // as its owner listens
  t.is(theirs.listenerCount('error'), 1, 'nothing listens on it but its owner')
  fail(theirs, coded('PEER_NOT_FOUND'))
  t.is(network.connections().failed, 3, 'only the swarm’s')
  const shown = JSON.stringify(network.status().connections)
  t.absent(shown.includes('05'.repeat(32)) || shown.includes('06'.repeat(32)), 'never a key')
  network.close()
})

test('should keep the latest failures only', (t) => {
  const swarm = fakeSwarm()
  const network = new Network(swarm)
  const { keyPair } = swarm
  const fail = (n) => {
    const socket = swarm.dht.connect(b4a.alloc(32, n), { keyPair })
    socket.emit('error', coded('PEER_NOT_FOUND'))
    socket.emit('close')
  }
  fail(2) // falls off first, while its retry's failure stays
  fail(2) // then falls off too, so nothing of peer 2's is left to follow
  fail(1)
  for (let n = 3; n <= FAILURES + 1; n++) fail(n)
  t.is(network.connections().failures.length, FAILURES)
  t.is(network.connections().failed, FAILURES + 2)
  swarm.dht.connect(b4a.alloc(32, 2), { keyPair }).emit('open')
  t.ok(
    network.connections().failures.every((failure) => failure.retry === null),
    'a peer whose failures fell off is dialled again without one to follow'
  )
  swarm.dht.connect(b4a.alloc(32, 1), { keyPair }).emit('open')
  t.alike(
    network.connections().failures[FAILURES - 1].retry,
    { relay: false, opened: true },
    'one whose failure stayed is followed'
  )
  network.close()
})

test('should follow HyperDHT’s connections to a blind relay while they last', async (t) => {
  const relays = new Relays()
  const RELAY = b4a.alloc(32, 9)
  relays.setKeys([RELAY])
  const swarm = fakeSwarm()
  const pushed = []
  const network = new Network(swarm, { relays, onchange: (status) => pushed.push(status) })
  const udp = {}
  const end = { socket: udp, remoteHost: '198.51.100.7', remotePort: 49737 }
  const route = () => {
    const { direct, relayed } = network.connections()
    return { direct, relayed }
  }

  // HyperDHT dials a relay with no options (lib/connect.js, lib/server.js); one of the app's
  // relays counts too, however it's dialled
  const pairing = swarm.dht.connect(b4a.alloc(32, 8))
  const ours = swarm.dht.connect(RELAY, { keyPair: swarm.keyPair })
  pairing.rawStream = end
  swarm.connections = new Set([{ rawStream: { ...end } }, {}])
  t.alike(route(), { direct: 1, relayed: 1 })
  t.is(ours.listenerCount('error'), 0, 'its errors stay HyperDHT’s')
  ours.on('error', noop)
  ours.emit('error', coded('PEER_NOT_FOUND'))
  t.is(network.connections().failed, 0, 'a relay connection isn’t one of the swarm’s dials')

  network.watch()
  pairing.emit('close') // the stream went direct, or closed
  t.alike(route(), { direct: 2, relayed: 0 })
  await sleep(400)
  t.is(pushed.length, 1, 'the open tab hears it')
  network.unwatch()
  ours.emit('close')
  await sleep(400)
  t.is(pushed.length, 1, 'nothing once the tab is closed')

  // A key as text is never one of the app's relays; without relays nothing is
  const text = swarm.dht.connect(b4a.toString(RELAY, 'hex'), { keyPair: swarm.keyPair })
  text.emit('error', coded('PEER_NOT_FOUND'))
  t.is(network.connections().failed, 1, 'a dial of the swarm’s')
  network.close()
  const bare = fakeSwarm()
  const plain = new Network(bare)
  bare.dht.connect(RELAY, { keyPair: bare.keyPair }).emit('error', coded('PEER_NOT_FOUND'))
  t.is(plain.connections().failed, 1, 'no relays: a dial of the swarm’s')
  plain.close()
})

test('should leave the DHT’s dials alone once closed', (t) => {
  const swarm = fakeSwarm()
  const own = swarm.dht.connect
  const network = new Network(swarm)
  t.not(swarm.dht.connect, own, 'dials come through the network')
  network.close()
  t.is(swarm.dht.connect, own, 'and no longer')
})

test('should say what a report may say of the network, and nothing more', (t) => {
  const relays = new Relays()
  relays.setKeys([b4a.alloc(32, 9)])
  const network = new Network(fakeSwarm({ randomized: true }), { relays, version: '6.34.1' })
  t.alike(network.summary(), {
    status: 'limited',
    reason: 'nat',
    relay: true,
    nat: 'random',
    firewalled: true,
    randomized: true,
    version: '6.34.1',
    port: DEFAULT_PORT,
    peers: 2,
    connections: QUIET
  })
  const json = JSON.stringify(network.summary())
  t.absent(json.includes('203.0.113.42') || json.includes('192.168.1.2'), 'no address')
  t.absent(json.includes('01'.repeat(32)) || json.includes('02'.repeat(32)), 'no key')
  const open = new Network(fakeSwarm({ firewalled: false }))
  t.alike(
    [open.summary().firewalled, open.summary().randomized, open.summary().nat],
    [false, false, 'open']
  )
  network.close()
  open.close()
})

test('should tell of a peer it couldn’t hole-punch to and didn’t reach another way', async (t) => {
  const told = []
  const swarm = fakeSwarm()
  const relays = new Relays()
  const network = new Network(swarm, {
    relays,
    ontrouble: (trouble) => told.push(trouble),
    now: () => 5000,
    troubleAfter: 50,
    troubleEvery: 0
  })
  const { keyPair } = swarm
  const RELAY = b4a.alloc(32, 9)
  const fail = (n, code, opts = {}) => {
    const socket = swarm.dht.connect(b4a.alloc(32, n), { keyPair, ...opts })
    socket.emit('error', coded(code))
    socket.emit('close')
    return socket
  }
  t.alike(
    [...PUNCH_FAILURES].sort(),
    [
      'CANNOT_HOLEPUNCH',
      'HOLEPUNCH_ABORTED',
      'HOLEPUNCH_DOUBLE_RANDOMIZED_NATS',
      'REMOTE_NOT_HOLEPUNCHABLE'
    ],
    'the codes after which Hyperswarm retries through a relay'
  )

  // Both NATs randomize, there's no relay, and nothing dials it again: told once
  fail(1, 'HOLEPUNCH_DOUBLE_RANDOMIZED_NATS')
  fail(2, 'PEER_NOT_FOUND') // not a hole-punch
  await sleep(150)
  t.is(told.length, 1)
  t.is(told[0].code, 'HOLEPUNCH_DOUBLE_RANDOMIZED_NATS')
  t.is(told[0].at, 5000)
  t.is(
    told[0].message,
    "A peer couldn't be reached: the hole-punch failed (HOLEPUNCH_DOUBLE_RANDOMIZED_NATS) and " +
      'no connection to it opened within 0 s; no relay is configured, the swarm had not dialled ' +
      'it again'
  )
  t.absent(told[0].message.includes('01'.repeat(32)), 'no key')

  // Through the relay: still running, failed, or opened and closed again
  relays.setKeys([RELAY])
  fail(3, 'CANNOT_HOLEPUNCH')
  swarm.dht.connect(b4a.alloc(32, 3), { keyPair, relayThrough: RELAY })
  fail(4, 'REMOTE_NOT_HOLEPUNCHABLE')
  fail(4, 'RELAY_ABORTED', { relayThrough: RELAY })
  fail(5, 'HOLEPUNCH_ABORTED')
  const retry = swarm.dht.connect(b4a.alloc(32, 5), { keyPair, relayThrough: RELAY })
  retry.emit('open')
  retry.emit('close')
  fail(6, 'HOLEPUNCH_ABORTED')
  fail(6, 'HOLEPUNCH_ABORTED') // the same peer again, while it's watched: once
  await sleep(150)
  const lines = told.slice(1).map((trouble) => trouble.message.split('; ')[1])
  t.alike(lines.sort(), [
    'a relay is configured, its retry through the relay failed',
    'a relay is configured, its retry through the relay opened and closed again',
    'a relay is configured, its retry through the relay was still running',
    'a relay is configured, its retry without a relay failed'
  ])

  // A connection to it opened (through the relay, or it dialled in): nothing to tell
  const peer = b4a.alloc(32, 7)
  fail(7, 'HOLEPUNCH_ABORTED')
  swarm.connections.add({ remotePublicKey: peer })
  await sleep(150)
  t.is(told.length, 5, 'reached after all')
  network.close()
})

test('should tell of one trouble every few minutes at most, and none once closed', async (t) => {
  const told = []
  const swarm = fakeSwarm()
  let now = 0
  const network = new Network(swarm, {
    ontrouble: (trouble) => told.push(trouble),
    now: () => now,
    troubleAfter: 30,
    troubleEvery: 1000
  })
  const fail = (n) => {
    const socket = swarm.dht.connect(b4a.alloc(32, n), { keyPair: swarm.keyPair })
    socket.emit('error', coded('HOLEPUNCH_ABORTED'))
    socket.emit('close')
  }
  fail(1)
  fail(2)
  await sleep(100)
  t.is(told.length, 1, 'two peers at once: one told')
  now = 999
  fail(3)
  await sleep(100)
  t.is(told.length, 1, 'too soon after')
  now = 1000
  fail(4)
  await sleep(100)
  t.is(told.length, 2, 'a few minutes later')
  fail(5)
  network.close()
  now = 5000
  await sleep(100)
  t.is(told.length, 2, 'none once closed')

  const quiet = new Network(fakeSwarm(), { troubleAfter: 10, troubleEvery: 0 })
  const socket = quiet.swarm.dht.connect(b4a.alloc(32, 1), { keyPair: quiet.swarm.keyPair })
  socket.emit('error', coded('HOLEPUNCH_ABORTED'))
  await sleep(50)
  t.pass('nobody to tell')
  quiet.close()
})

async function until(fn, what, ms = 30000) {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting for ' + what)
    await sleep(100)
  }
}

test('should tell whether a connection goes through a blind relay (12.7)', (t) => {
  const udp = {}
  const at = (host, port) => ({ rawStream: { socket: udp, remoteHost: host, remotePort: port } })
  const carried = at('198.51.100.7', 49737)
  const direct = at('203.0.113.9', 50000)
  const swarm = fakeSwarm()
  swarm.connections = new Set([carried, direct])
  const network = new Network(swarm)
  network._relaySockets.add(at('198.51.100.7', 49737)) // the swarm's connection to the relay
  t.ok(network.relayed(carried), 'a stream the relay carries')
  t.absent(network.relayed(direct), 'a direct one')
  t.absent(network.relayed(at('198.51.100.7', 49737)), 'not one of the swarm’s: a secure room’s')
  t.absent(network.relayed(null), 'nothing at all')
  network.close()
})

test('should say when a relay connection closes, after which a stream may run direct (13.20)', (t) => {
  let routes = 0
  const swarm = fakeSwarm()
  const network = new Network(swarm, { onroute: () => routes++ })
  const relay = swarm.dht.connect(b4a.alloc(32, 8)) // HyperDHT's dial to a relay: no options
  const peer = swarm.dht.connect(b4a.alloc(32, 3), { keyPair: swarm.keyPair })
  peer.emit('close')
  t.is(routes, 0, 'a peer that goes is not a change of route')
  relay.emit('close')
  t.is(routes, 1, 'the big files go on the connections now direct')
  network.close()
})
