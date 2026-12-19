const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const createTestnet = require('hyperdht/testnet')
const DHT = require('hyperdht')
const Hyperswarm = require('hyperswarm')
const RelayServer = require('blind-relay').Server
const Presence = require('../workers/lib/presence')
const { lookAgain, Missing } = require('../workers/lib/discovery')
const { SWARM_MAX_PEERS, TOPIC_PEERS, MAX, KnownPeers } = require('../workers/lib/peers')
const { CALL_LIMIT } = require('../workers/lib/seats')
const { newIdentity, waitFor } = require('./helpers')

// Everyone in a room finds everyone. Real swarms on a
// local hyperdht testnet, as the stack's own tests run them: two devices that join at the same
// instant, one that comes later, a link that drops, two that can't hole-punch, and a busy device

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, ms) {
  const deadline = Date.now() + ms
  while (!fn()) {
    if (Date.now() > deadline) return false
    await sleep(50)
  }
  return true
}

function net(t) {
  return createTestnet(3, (fn) => t.teardown(fn, { order: 3 }))
}

// A swarm on the testnet. `unpunchable`: a network nobody hole-punches through, as hyperdht's own
// relay tests make it (test/relaying.js): its node stays firewalled, its server never punches and
// shares no LAN address, and its dials take no LAN shortcut (all on 127.0.0.1 here). `cut`: a
// network that loses the swarm's dials to one device while `cut.on` (cutOf)
function swarmOf(t, bootstrap, { unpunchable = false, codes = null, cut = null, ...opts } = {}) {
  const dht = unpunchable
    ? new DHT({ bootstrap, host: '127.0.0.1', quickFirewall: false, ephemeral: true })
    : new DHT({ bootstrap, host: '127.0.0.1' })
  if (unpunchable) {
    const createServer = dht.createServer.bind(dht)
    dht.createServer = (options, onconnection) =>
      createServer({ ...options, holepunch: false, shareLocalAddress: false }, onconnection)
  }
  const connect = dht.connect.bind(dht)
  dht.connect = (key, options) => {
    const own = options && options.keyPair // the swarm's dials, not a relay's
    const socket = connect(
      key,
      own && unpunchable ? { ...options, localConnection: false } : options
    )
    if (own && codes) socket.on('error', (err) => codes.push(err.code))
    if (own && cut && b4a.equals(key, cut.to)) cut.dial(socket)
    return socket
  }
  const swarm = new Hyperswarm({ dht, ...opts })
  swarm.on('connection', (socket) => socket.on('error', noop))
  t.teardown(() => swarm.destroy(), { order: 1 })
  return swarm
}

// The swarm's dials to the device with this key, counted, and failed while `on` as a hole-punch
// that timed out fails: a code after which Hyperswarm dials again through no relay (index.js
// shouldForceRelaying), as Bruno's and Thiago's did at the test meeting
function cutOf(to) {
  return {
    to,
    on: false,
    dials: 0,
    failed: 0,
    at: 0, // when the last of them was made
    dial(socket) {
      this.dials++
      this.at = Date.now()
      if (!this.on) return
      this.failed++
      const err = new Error('Holepunching probe did not finish in time')
      err.code = 'HOLEPUNCH_PROBE_TIMEOUT'
      socket.destroy(err)
    }
  }
}

function linkedTo(swarm, other) {
  for (const socket of swarm.connections) {
    if (b4a.equals(socket.remotePublicKey, other.keyPair.publicKey)) return true
  }
  return false
}

// Resolves true once `a` holds a connection to `b`, false after `ms`
function link(a, b, ms) {
  return new Promise((resolve) => {
    const done = (value) => {
      clearTimeout(timer)
      a.removeListener('connection', check)
      resolve(value)
    }
    const check = () => {
      if (linkedTo(a, b)) done(true)
    }
    const timer = setTimeout(() => done(false), ms)
    a.on('connection', check)
    check()
  })
}

test('two devices that open a room at the same instant meet, as the room looks again', async (t) => {
  t.timeout(60000)
  const { bootstrap } = await net(t)

  // Without looking again: what the race does on this testnet (measured, not asserted: it is a
  // race, and Hyperswarm's own look again is 10 minutes away)
  const [x, y] = [swarmOf(t, bootstrap), swarmOf(t, bootstrap)]
  await Promise.all([x.dht.fullyBootstrapped(), y.dht.fullyBootstrapped()])
  const lone = crypto.randomBytes(32)
  x.join(lone)
  y.join(lone)
  t.comment(
    (await link(x, y, 3000))
      ? 'without looking again they met this time'
      : 'without looking again they missed each other, as the race does'
  )

  // With the room's look again (lookAgain, the docs' discovery.refresh())
  const [a, b] = [swarmOf(t, bootstrap), swarmOf(t, bootstrap)]
  await Promise.all([a.dht.fullyBootstrapped(), b.dht.fullyBootstrapped()])
  const topic = crypto.randomBytes(32)
  const stops = [lookAgain(a.join(topic), [500, 1500]), lookAgain(b.join(topic), [500, 1500])]
  t.teardown(() => stops.forEach((stop) => stop()))
  t.ok(await link(a, b, 10000), 'linked within the room’s first looks')
})

test('a member that opens Capy later finds the others by its own lookup', async (t) => {
  t.timeout(60000)
  const { bootstrap } = await net(t)
  const topic = crypto.randomBytes(32)
  const a = swarmOf(t, bootstrap)
  await a.join(topic).flushed()
  await sleep(1000) // a while later
  const b = swarmOf(t, bootstrap)
  b.join(topic)
  t.ok(await link(b, a, 10000), 'found the one that was there, with no look again')
})

test('a member is found again after the link drops, and after it restarts', async (t) => {
  t.timeout(90000)
  const { bootstrap } = await net(t)
  const topic = crypto.randomBytes(32)
  const a = swarmOf(t, bootstrap)
  let b = swarmOf(t, bootstrap)
  await a.join(topic).flushed()
  b.join(topic)
  t.ok(await link(a, b, 10000), 'linked')

  // The link drops (a network blip): the swarm that dialed it dials it again by itself
  for (const socket of [...a.connections]) socket.destroy()
  for (const socket of [...b.connections]) socket.destroy()
  await sleep(100)
  t.absent(linkedTo(a, b), 'dropped')
  t.ok(await link(a, b, 20000), 'linked again, with nobody doing anything')

  // It restarts, under a new key as Capy's swarm does: its own lookup finds the other
  await b.destroy()
  b = swarmOf(t, bootstrap)
  b.join(topic)
  t.ok(await link(b, a, 15000), 'found again after the restart')
})

test('two devices that can’t hole-punch link through a blind relay, by the swarm’s own retry', async (t) => {
  t.timeout(90000)
  const { bootstrap } = await net(t)

  // The team's relay: blind-relay's Server on an always-on node, as the docs' how-to runs it
  const host = new DHT({ bootstrap, host: '127.0.0.1' })
  const relay = new RelayServer({
    createStream: (opts) => host.createRawStream({ ...opts, framed: true })
  })
  const server = host.createServer((socket) => {
    relay.accept(socket, { id: socket.remotePublicKey }).on('error', noop)
  })
  const relayKeys = DHT.keyPair()
  await server.listen(relayKeys)
  t.teardown(
    async () => {
      await relay.close()
      await host.destroy()
    },
    { order: 2 }
  )

  // Hyperswarm's documented relayThrough: a relay only once a direct dial failed (force)
  const relayThrough = (force) => (force ? relayKeys.publicKey : null)
  const codes = []
  const a = swarmOf(t, bootstrap, { unpunchable: true, codes, relayThrough })
  const b = swarmOf(t, bootstrap, { unpunchable: true, relayThrough })
  await Promise.all([a.dht.fullyBootstrapped(), b.dht.fullyBootstrapped()])
  t.ok(a.dht.firewalled && b.dht.firewalled, 'both behind a firewall')

  const topic = crypto.randomBytes(32)
  await b.join(topic).flushed()
  a.join(topic, { client: true, server: false })
  t.ok(await link(a, b, 60000), 'linked, through the relay')
  t.ok(codes.includes('HOLEPUNCH_ABORTED'), 'after the hole-punch failed')
})

test('a busy device keeps dialing the devices a room finds (SWARM_MAX_PEERS)', async (t) => {
  t.timeout(90000)
  t.is(SWARM_MAX_PEERS, 4 * TOPIC_PEERS, "four times what the topics get: Hyperswarm's factor")
  t.ok(TOPIC_PEERS >= CALL_LIMIT && TOPIC_PEERS >= 64, 'a whole call, and Hyperswarm’s own default')
  t.ok(MAX >= 4, 'peers.js joins four devices or more, so the factor is 4')

  // Hyperswarm's rule, at a small scale: with four devices joined by key, a swarm dials what a
  // topic finds only while 4 × its connections < maxPeers. maxPeers 24 leaves the topic 6
  // connections, 4 of them the joined devices: 2 of the 3 a room finds are dialed, not the third
  const { bootstrap } = await net(t)
  const joined = [0, 1, 2, 3].map(() => swarmOf(t, bootstrap))
  await Promise.all(joined.map((one) => one.listen()))
  const topic = crypto.randomBytes(32)
  const servers = [0, 1, 2].map(() => swarmOf(t, bootstrap))
  await Promise.all(
    servers.map((one) => one.join(topic, { server: true, client: false }).flushed())
  )

  const dialed = async (maxPeers) => {
    const busy = swarmOf(t, bootstrap, { maxPeers })
    for (const one of joined) busy.joinPeer(one.keyPair.publicKey)
    while (!joined.every((one) => linkedTo(busy, one))) await sleep(50)
    busy.join(topic, { server: false, client: true })
    await busy.flush()
    await sleep(500)
    return servers.filter((one) => linkedTo(busy, one)).length
  }
  t.is(await dialed(24), 2, 'Hyperswarm stops at maxPeers / 4 connections')
  t.is(await dialed(SWARM_MAX_PEERS), 3, 'with Capy’s maxPeers it dials every one')
})

test('the call counts who in it has no link to you, from what the people in it say', async (t) => {
  t.timeout(90000)
  // Item 8's room of three: Ana and Cris have no connection between them, and both have one to
  // Bruno. A firewall on each keeps that one pair apart, as a network would
  const { bootstrap } = await net(t)
  const [idA, idB, idC] = [await newIdentity(), await newIdentity(), await newIdentity()]
  const keys = [crypto.keyPair(), crypto.keyPair(), crypto.keyPair()]
  const apart = (other) => (remote) => b4a.equals(remote, keys[other].publicKey)
  const swarms = [
    swarmOf(t, bootstrap, { keyPair: keys[0], firewall: apart(2) }),
    swarmOf(t, bootstrap, { keyPair: keys[1] }),
    swarmOf(t, bootstrap, { keyPair: keys[2], firewall: apart(0) })
  ]
  const members = new Set([idA.hex, idB.hex, idC.hex])
  const room = crypto.randomBytes(32)
  const [a, b, c] = [idA, idB, idC].map((identity, i) => {
    const one = new Presence(swarms[i], { identity, members })
    t.teardown(() => one.close())
    one.open(room)
    return one
  })
  for (const swarm of swarms) await swarm.join(room).flushed()
  const online = (one, n) =>
    one.online.size === n ? null : waitFor(one, 'online', (seen) => seen.size === n)
  await Promise.all([online(a, 1), online(b, 2), online(c, 1)])
  t.absent(a.online.has(idC.hex), 'Ana has no link to Cris')

  for (const one of [a, b, c]) one.callState.joinCall()
  const counted = (one) => one.call.size === 1 && one.unlinked.size === 1
  t.ok(await until(() => counted(a) && counted(c), 30000), 'each counts the other')
  t.alike([...a.call.keys()], [idB.hex], 'Ana has Bruno in the call')
  t.alike([...a.unlinked], [idC.hex], 'and Bruno says he seats Cris: one not connected to Ana')
  t.alike([...c.unlinked], [idA.hex], 'the same seen from Cris')
  t.is(b.unlinked.size, 0, 'Bruno is connected to everyone in it')

  c.callState.leaveCall()
  t.ok(await until(() => a.unlinked.size === 0, 15000), 'Cris left: nobody in it is out of reach')
})

// Hyperswarm's steps between dials to a device that failed (lib/retry-timer.js: about 1, 5 and
// 15 s), made short for the tests below; the last one, 10 minutes, as it is
const BACKOFFS = [100, 200, 400, 10 * 60 * 1000]

// The test meeting's call ("Daily ASF"): Bruno, Fabricio and Thiago in
// a room's call, each with the room's presence and the devices it keeps connected (peers.js, as
// account.js wires it). Bruno's key is the larger, so his device is the one that dials Thiago's
async function dailyASF(t, bootstrap) {
  const [bruno, thiago] = [crypto.keyPair(), crypto.keyPair()].sort((x, y) =>
    b4a.compare(y.publicKey, x.publicKey)
  )
  const keys = { bruno, fabricio: crypto.keyPair(), thiago }
  const cuts = { bruno: cutOf(thiago.publicKey), thiago: cutOf(bruno.publicKey) }
  const ids = {}
  for (const name of Object.keys(keys)) ids[name] = await newIdentity()
  const members = new Set(Object.values(ids).map((id) => id.hex))
  const room = crypto.randomBytes(32)
  const keySecret = crypto.randomBytes(32) // the room's key, which members prove
  const people = {}
  for (const name of Object.keys(keys)) {
    const options = { keyPair: keys[name], cut: cuts[name], backoffs: BACKOFFS, jitter: 0 }
    const swarm = swarmOf(t, bootstrap, options)
    const presence = new Presence(swarm, { identity: ids[name], members, keySecret })
    const known = new KnownPeers(swarm)
    presence.on('member', (peer, key) => known.seen('room', peer.userData.remotePublicKey, key))
    known.openRoom('room')
    t.teardown(async () => {
      await known.close()
      await presence.close()
    })
    presence.open(room)
    const discovery = swarm.join(room)
    await discovery.flushed() // one after the other: at the same instant they'd miss each other
    people[name] = { swarm, presence, known, id: ids[name], discovery }
  }
  const everyone = Object.values(people)
  t.ok(
    await until(() => everyone.every(({ presence }) => presence.online.size === 2), 30000),
    'the three of them in the room'
  )
  for (const { presence } of everyone) presence.callState.joinCall()
  t.ok(
    await until(() => everyone.every(({ presence }) => presence.call.size === 2), 30000),
    'and in its call'
  )
  const thiagoHex = b4a.toString(thiago.publicKey, 'hex')
  t.ok(
    await until(() => people.bruno.known.joined.has(thiagoHex), 10000),
    "Bruno's device keeps Thiago's connected (peers.js)"
  )
  return { ...people, cuts }
}

// Their link drops, and the network loses every dial between them: each counts the other as not
// connected, since Fabricio, whom both reach, seats them both
async function cutApart(t, { bruno, thiago, cuts }) {
  cuts.bruno.on = cuts.thiago.on = true
  for (const socket of bruno.swarm.connections) {
    if (b4a.equals(socket.remotePublicKey, thiago.swarm.keyPair.publicKey)) socket.destroy()
  }
  for (const socket of thiago.swarm.connections) {
    if (b4a.equals(socket.remotePublicKey, bruno.swarm.keyPair.publicKey)) socket.destroy()
  }
  const apart = () =>
    bruno.presence.unlinked.has(thiago.id.hex) && thiago.presence.unlinked.has(bruno.id.hex)
  t.ok(await until(apart, 15000), "'3 in call · 1 not connected to you', for each of them")
}

test('two people in a call whose dials failed stay apart until a third one leaves', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await net(t)
  const call = await dailyASF(t, bootstrap)
  const { bruno, fabricio, thiago, cuts } = call
  await cutApart(t, call)

  // Hyperswarm dials again a few times, then waits 10 minutes (BACKOFFS)
  const quiet = () => cuts.bruno.failed >= 3 && Date.now() - cuts.bruno.at > 1500
  t.ok(await until(quiet, 20000), 'Bruno’s device dialed Thiago’s again, then stopped')
  const dials = cuts.bruno.dials + cuts.thiago.dials

  // The network lets them through again, and nothing dials
  cuts.bruno.on = cuts.thiago.on = false
  await sleep(5000)
  t.is(
    cuts.bruno.dials + cuts.thiago.dials,
    dials,
    'nobody dials again, with a way between them open'
  )
  t.absent(linkedTo(bruno.swarm, thiago.swarm), 'so they stay apart')
  t.ok(bruno.presence.unlinked.has(thiago.id.hex), 'and Thiago is still not connected to Bruno')

  // Fabricio closes Capy: a connection that closes makes Bruno's swarm dial the devices it keeps
  // connected (Hyperswarm's index.js _attemptClientConnections), and the way is open by now
  await fabricio.presence.close()
  await fabricio.swarm.destroy()
  t.ok(await link(bruno.swarm, thiago.swarm, 10000), 'the moment he does, Bruno and Thiago connect')
  t.ok(
    await until(() => bruno.presence.call.has(thiago.id.hex), 10000),
    'and see each other in the call'
  )
})

test('two people in a call with no link between them are dialed again while it goes on', async (t) => {
  t.timeout(120000)
  const { bootstrap } = await net(t)
  const call = await dailyASF(t, bootstrap)
  const { bruno, fabricio, thiago, cuts } = call
  // Each device looks the room up again while someone in its call has no link to it, at
  // the call's tick (account-call-state.js _tick), here every 100 ms and with the looks 4 s apart:
  // Hyperswarm's own retries (BACKOFFS) are over between two of them
  const looks = { bruno: 0, fabricio: 0, thiago: 0 }
  for (const [name, { presence, discovery }] of Object.entries({ bruno, fabricio, thiago })) {
    const look = () => {
      looks[name]++
      discovery.refresh().catch(noop)
    }
    const missing = new Missing(look, [4000])
    const tick = setInterval(() => missing.tick(presence.unlinked.size > 0), 100)
    t.teardown(() => clearInterval(tick))
  }
  await cutApart(t, call)
  const last = () => Math.max(cuts.bruno.at, cuts.thiago.at)
  const quiet = () => looks.bruno > 0 && looks.thiago > 0 && Date.now() - last() > 1500
  t.ok(await until(quiet, 30000), 'each looked again, and the swarm gave up on the dials since')
  t.is(looks.fabricio, 0, 'Fabricio, who reaches both, never looks')

  // The network lets them through again: the next look finds the other one, and dials it
  cuts.bruno.on = cuts.thiago.on = false
  const dials = cuts.bruno.dials + cuts.thiago.dials
  t.ok(
    await link(bruno.swarm, thiago.swarm, 10000),
    'Bruno and Thiago connect, with Fabricio there'
  )
  t.ok(cuts.bruno.dials + cuts.thiago.dials > dials, 'dialed again after a look')
  const together = (one, other) => one.presence.call.has(other.id.hex)
  t.ok(
    await until(() => together(bruno, thiago) && together(thiago, bruno), 10000),
    'and see each other in the call'
  )
  t.ok(together(fabricio, bruno) && together(fabricio, thiago), 'Fabricio still in it')
  t.is(bruno.presence.unlinked.size + thiago.presence.unlinked.size, 0, 'nobody not connected')
})

test('the unlinked are members only, never you, the removed, the blocked or more than a call', async (t) => {
  const identity = await newIdentity()
  const swarm = { on: noop, removeListener: noop }
  const me = identity.hex
  const key = (n) => n.toString(16).padStart(64, '0')
  const p = new Presence(swarm, { identity, capacity: 3, members: new Set() })
  const bruno = {} // a channel: Bruno's, in the call
  const dani = {} // Dani's, connected, in the call too
  const state = (seats) => ({ since: 1, speaking: false, callId: 'c1', seats, holds: 3 })
  p._who.set(bruno, key(1))
  p._who.set(dani, key(4))
  p.members = new Set([key(1), key(2), key(3), key(4), key(5), key(6), key(7), key(8)])
  p.banned = new Set([key(5)])
  p.blocked = new Set([key(6)])
  p._removals.set('c1 ' + key(7), { call: 'c1', key: key(7) })
  p._voice.set(bruno, state([me, key(1), key(2), key(4), key(5), key(6), key(7), key(9)]))
  p._voice.set(dani, state(null)) // an app before 1.0.10 says nobody
  t.alike([...p.unlinked], [key(2)], 'only a member, with no link here, still in the call')

  p._voice.set(bruno, state([key(2), key(3), key(8), key(1)]))
  t.is(p.unlinked.size, 3, 'no more than the call takes')
  p.members = null
  p._voice.set(bruno, state([key(9)]))
  t.alike([...p.unlinked], [key(9)], 'with no member list (a test room), anyone named')
  p.identity = null
  t.is(p.unlinked.size, 0, 'nobody signed in: nobody')
})

function noop() {}
