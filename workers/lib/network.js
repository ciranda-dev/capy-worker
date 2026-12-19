const b4a = require('b4a')
const { ofProbe } = require('./quality')

// Settings → Network: what this device's DHT node knows about its network right now, read
// from the app's swarm and its HyperDHT (hyperswarm 4.17.2, hyperdht 6.34.1 on dht-rpc 6.27.0)
// and shown by the window only: nothing here goes to a peer. Every value is one the DHT keeps
// for itself, so nothing is measured twice:
// - firewalled: true until other DHT nodes reach the server socket unasked, at the port it
//   bound (dht-rpc's _checkIfFirewalled: at boot, then ~20 minutes in on each network it
//   hasn't checked yet); never true again
// - host and port: the address the DHT nodes see this device at, agreed on by its NAT sampler
//   from their answers (null and 0 until they agree); port 0 with a host is `randomized`: the
//   NAT hands out a new port per peer (symmetric NAT), so holepunching needs luck, or a relay
// - online and degraded: dht-rpc's health check, from the share of its requests that time out
// - bootstrapped: the first lookup on the DHT is over ('ready')
// A test pings a few DHT nodes this device knows (the bootstrap nodes when it knows none) and
// refreshes the routing table: it shows whether the DHT answers now. The NAT and firewall
// checks stay the DHT's own, on its schedule: nothing here makes it run them again.
//
// Connections: what this device's connections did since Capy opened, for the Capy
// team: a bug or error report carries it (summary(), checked again by feedback.js), and the
// tab doesn't show it. From the stack's own counters and sockets, nothing measured on top:
// - punches: hole-punches HyperDHT started (dht.stats.punches: consistent, both NATs keep
//   their port; random, one of them randomizes; open, one side needs none; tryLater, a random
//   punch this device put off as the server, as it runs one at a time and 20 s apart:
//   lib/server.js:600-606). Started, not succeeded: the DHT counts no outcome
// - relaying: connections this device accepted as a server that asked a blind relay to pair
//   them (dht.stats.relaying: attempts, successes, aborts; only lib/server.js counts them).
//   A dial this device made through a relay is in no counter: its failures and retries are
//   below, and an open one counts as relayed
// - connects: the swarm's dials attempted and opened, and the connections it accepted
//   (swarm.stats.connects)
// - direct and relayed: the swarm's open connections now, by the way their stream runs
//   (routeOf)
// - failures: the swarm's dials that failed before they opened, with HyperDHT's error code
//   (PEER_NOT_FOUND, HOLEPUNCH_DOUBLE_RANDOMIZED_NATS…), when, whether a relay stood by for
//   that dial, and what the swarm's next dial to the same peer did: Hyperswarm dials it again
//   on its own, through the relay right away after a failed hole-punch (index.js
//   shouldForceRelaying). Hyperswarm hands over no socket that failed, so every dial on the
//   DHT goes through _dialed: the swarm's own carry its key pair (index.js _connect), and
//   HyperDHT's dials to a relay carry no options (lib/connect.js:809, lib/server.js:699). The
//   peer's key stays in here, to match a retry to its failure: only codes, counts and times
//   leave this file
// - trouble: a dial that failed to hole-punch (the codes after which Hyperswarm retries
//   through a relay) with no connection to that peer TROUBLE_AFTER later, by the relay or any
//   other way, goes to ontrouble once, at most every TROUBLE_EVERY: the window puts it in its
//   error log, whose strip offers a report (sent only on the person's click)

const DEFAULT_PORT = 49737 // HyperDHT's port when none is given (hyperdht/index.js); Capy gives none
const PINGS = 5 // DHT nodes a test asks
const LINK_WAIT = 12000 // ms the DHT's test next to the lobby's is waited for
const AGAIN = 3000 // ms: a fresh test asked again this soon after one ended is that one
const REUSE = 60000 // ms the last test stands for the call's card while you're alone in it
const SETTLE = 300 // ms: changes that come together go out once
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/
const FAILURES = 10 // failed dials kept, newest first
const CODE = /^[A-Z][A-Z0-9_]{1,47}$/ // HyperDHT's error codes (lib/errors.js), and udx's
// The hole-punch failures after which Hyperswarm dials through a relay (index.js
// shouldForceRelaying)
const PUNCH_FAILURES = new Set([
  'HOLEPUNCH_ABORTED',
  'HOLEPUNCH_DOUBLE_RANDOMIZED_NATS',
  'CANNOT_HOLEPUNCH',
  'REMOTE_NOT_HOLEPUNCHABLE'
])
const TROUBLE_AFTER = 30 * 1000 // ms a relayed retry has to open
const TROUBLE_EVERY = 5 * 60 * 1000 // ms between two troubles told
// The DHT's events after which what it knows may read differently
const DHT_EVENTS = ['ready', 'network-update', 'nat-update', 'persistent']

class Network {
  // swarm: the app's Hyperswarm (its dht is the HyperDHT node); relays: lib/relays.js, whose
  // keys say whether a blind relay stands by, and which hears each connection HyperDHT opens to
  // one (watch); version: the hyperdht package's; onchange(status)
  // gets what status() says, while watched, each time something changed; ontrouble({ code,
  // at, message }) hears a peer this device couldn't reach (see trouble above); onroute() hears
  // a relay connection close, after which a relayed stream may run direct (big files)
  constructor(
    swarm,
    {
      relays = null,
      version = null,
      onchange = noop,
      ontrouble = noop,
      onroute = noop,
      now = Date.now,
      troubleAfter = TROUBLE_AFTER,
      troubleEvery = TROUBLE_EVERY
    } = {}
  ) {
    this.swarm = swarm
    this.relays = relays
    this.version = version
    this.onchange = onchange
    this.ontrouble = ontrouble
    this.onroute = onroute // a relay connection closed: a stream on it went direct, or closed
    this.now = now
    this.troubleAfter = troubleAfter
    this.troubleEvery = troubleEvery
    this._troubles = new Map() // peer (hex) -> the timer that tells its trouble
    this._told = -Infinity // when the last trouble was told
    this.watching = false
    this._test = null // the last test's result
    this._testing = null // the test running, if one is
    this._calls = new Map() // room -> { at, result, running } of its last test before a call
    this._timer = null
    this._changed = this._changed.bind(this)
    this.failed = 0 // the swarm's dials that failed before they opened, since Capy opened
    this._failures = [] // the latest FAILURES of them, newest first: { peer, code, at, relay, retry }
    this._retries = new Map() // peer (hex) -> its latest failure, until the swarm dials it again
    this._relaySockets = new Set() // HyperDHT's connections to a blind relay, until they close
    this._connect = null
    this._ownConnect = false
    this._observe()
  }

  // What this device sees now: { status, reason, relay, version, peers, port, defaultPort, ip,
  // nat, nodes, dhtKey, swarmKey, test, connections }. status is 'checking' (still joining
  // the DHT), 'open' (others reach it unasked), 'good' (behind a NAT that keeps its port:
  // holepunching works), 'limited' (reason 'nat': the NAT randomizes, or its address isn't
  // agreed on; 'loss': the network drops most requests) or 'offline'. peers: the swarm's open
  // connections, one per peer (your devices, your rooms' people, the app's update peers; a
  // secure room's own network is not the swarm). port: the UDP port the DHT listens on. The
  // keys are hex. connections: see connections()
  status() {
    const dht = this.swarm.dht
    const { status, reason } = statusOf(dht, this._test)
    const port = portOf(dht)
    const test = this._test
    return {
      status,
      reason,
      relay: this._hasRelay(),
      version: this.version,
      peers: this.swarm.connections.size,
      port,
      defaultPort: port === DEFAULT_PORT,
      ip: dht.host,
      nat: natOf(dht),
      nodes: dht.nodes.length,
      dhtKey: b4a.toString(dht.defaultKeyPair.publicKey, 'hex'),
      swarmKey: b4a.toString(this.swarm.keyPair.publicKey, 'hex'),
      test: test && { at: test.at, asked: test.asked, answered: test.answered, rtt: test.rtt },
      connections: this.connections()
    }
  }

  // Since Capy opened: { direct, relayed, failed, punches: { consistent, random, open,
  // tryLater }, relaying: { attempts, successes, aborts }, connects: { attempted, opened,
  // accepted }, failures: [{ code, at, relay, retry: null | { relay, opened } }] }. direct and
  // relayed add up to peers; failed counts every failed dial, failures holds the latest few.
  // A failure's retry is the swarm's next dial to that peer: relay, whether a relay stood by
  // for it, and opened, true or false once it's over (null while it runs)
  connections() {
    const { punches, relaying } = this.swarm.dht.stats
    const { client, server } = this.swarm.stats.connects
    return {
      ...routeOf(this.swarm.connections, this._relaySockets),
      failed: this.failed,
      punches: {
        consistent: punches.consistent,
        random: punches.random,
        open: punches.open,
        tryLater: punches.tryLater
      },
      relaying: {
        attempts: relaying.attempts,
        successes: relaying.successes,
        aborts: relaying.aborts
      },
      connects: { attempted: client.attempted, opened: client.opened, accepted: server.opened },
      failures: this._failures.map(({ code, at, relay, retry }) => ({
        code,
        at,
        relay,
        retry: retry && { relay: retry.relay, opened: retry.opened }
      }))
    }
  }

  // Whether this connection goes through a blind relay: its stream runs on a relay's
  // socket, at the relay's address. A connection that isn't one of the swarm's (a secure
  // room's own network) is never relayed here
  relayed(socket) {
    if (!socket || !this.swarm.connections.has(socket)) return false
    return relayedOf(this.swarm.connections, this._relaySockets).has(socket)
  }

  // What a report says of the network (Help & feedback; feedback.js checks it again): the
  // state, this device's NAT, the counters and the failures' codes. Never the address, a key
  // or anything of a peer's; the UDP port is this device's own, as the tab shows it
  summary() {
    const dht = this.swarm.dht
    const { status, reason } = statusOf(dht, this._test)
    return {
      status,
      reason,
      relay: this._hasRelay(),
      nat: natOf(dht),
      firewalled: dht.firewalled === true,
      randomized: dht.randomized === true,
      version: this.version,
      port: portOf(dht),
      peers: this.swarm.connections.size,
      connections: this.connections()
    }
  }

  _hasRelay() {
    return Boolean(this.relays && this.relays.keys.length > 0)
  }

  // Every dial on the swarm's DHT comes through here first (HyperDHT's own relay dials too:
  // they call this.dht.connect), and goes on as it was: the socket is HyperDHT's, untouched
  _observe() {
    const dht = this.swarm.dht
    const connect = dht.connect
    this._connect = connect
    this._ownConnect = Object.prototype.hasOwnProperty.call(dht, 'connect')
    dht.connect = (remotePublicKey, opts) => {
      const socket = connect.call(dht, remotePublicKey, opts)
      this._dialed(socket, remotePublicKey, opts)
      return socket
    }
  }

  _dialed(socket, key, opts) {
    if (opts === undefined || this._isRelay(key)) {
      // HyperDHT's own connection to a relay says to relays.js whether that relay answers
      if (opts === undefined && this.relays) this.relays.watch(key, socket)
      this._relaySockets.add(socket)
      socket.once('close', () => {
        this._relaySockets.delete(socket)
        this.onroute()
        if (this.watching) this._changed() // a stream that went direct, or closed
      })
      return
    }
    // A blind peer, a secure room or a report dials with a key pair of its own
    if (opts.keyPair !== this.swarm.keyPair) return
    const peer = typeof key === 'string' ? key : b4a.toString(key, 'hex') // connect() takes both
    const relay = Boolean(opts.relayThrough)
    const earlier = this._retries.get(peer)
    const retry = earlier ? { relay, opened: null } : null
    if (earlier) {
      earlier.retry = retry
      this._retries.delete(peer)
    }
    let opened = false
    socket.once('open', () => {
      opened = true
      if (retry) retry.opened = true
    })
    socket.once('close', () => {
      if (retry && !opened) retry.opened = false
    })
    socket.on('error', (err) => {
      // Once open, an error is the connection's, not the dial's; one without a code isn't the
      // network's (Hyperswarm drops a duplicate with a plain Error)
      if (opened || !CODE.test(err?.code)) return
      const failure = { peer, code: err.code, at: this.now(), relay, retry: null }
      this._failed(failure)
      if (PUNCH_FAILURES.has(err.code)) this._watch(failure)
    })
  }

  // A failed hole-punch: if no connection to that peer is open troubleAfter later (through
  // the relay the swarm retries with, or any other way), it's told, once per peer at a time
  // and at most every troubleEvery
  _watch(failure) {
    if (this._troubles.has(failure.peer)) return
    const timer = setTimeout(() => {
      this._troubles.delete(failure.peer)
      if (this._connectedTo(failure.peer) || this.now() - this._told < this.troubleEvery) return
      this._told = this.now()
      this.ontrouble({ code: failure.code, at: failure.at, message: troubleOf(failure, this) })
    }, this.troubleAfter)
    this._troubles.set(failure.peer, timer)
  }

  _connectedTo(peer) {
    for (const connection of this.swarm.connections) {
      const key = connection.remotePublicKey
      if (key && b4a.toString(key, 'hex') === peer) return true
    }
    return false
  }

  _failed(failure) {
    this.failed++
    this._failures.unshift(failure)
    for (const old of this._failures.splice(FAILURES)) {
      if (this._retries.get(old.peer) === old) this._retries.delete(old.peer)
    }
    this._retries.set(failure.peer, failure)
  }

  _isRelay(key) {
    if (!this.relays || !b4a.isBuffer(key)) return false
    return this.relays.keys.some((relay) => b4a.equals(relay, key))
  }

  // Pings up to PINGS DHT nodes (after the DHT's first lookup) and refreshes the routing
  // table, then says what the device sees. Two at once share one test
  async test() {
    if (this._testing === null) {
      this._testing = this._run().finally(() => {
        this._testing = null
      })
    }
    await this._testing
    return this.status()
  }

  // The lobby's check, its Test button and the call's card while you're alone in it:
  // a test that looks like a call, to the people of the room online (`run()`, the room's
  // presence.prober.probe, probe.js), and next to it this test of the DHT, which says only whether
  // the network answers at all and what its NAT is (nothing of it is judged as a call: its nodes
  // are anywhere in the world). quality.js ofProbe says what both mean. One per room at a time:
  // asked while one runs, it is that one. `fresh` (the lobby opening, Test): a new test unless one
  // ended in the last AGAIN ms; else (the call's card asking now and then) the last one while it is
  // under REUSE ms old, so a call alone sends a burst a minute at most. A DHT test that doesn't
  // come back in `wait` ms says what the DHT knows without it
  async callTest(key, run, { fresh = true, wait = LINK_WAIT } = {}) {
    const last = this._calls.get(key) || null
    if (last && last.running) return last.running
    if (last && last.result && this.now() - last.at < (fresh ? AGAIN : REUSE)) return last.result
    const running = this._callTest(run, wait).then((result) => {
      this._calls.set(key, { at: this.now(), result, running: null })
      return result
    })
    this._calls.set(key, { ...(last || { at: 0, result: null }), running })
    try {
      return await running
    } finally {
      const now = this._calls.get(key)
      if (now && now.running === running) this._calls.delete(key) // it failed: nothing to keep
    }
  }

  async _callTest(run, wait) {
    let timer = null
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, wait, null)
    })
    const [status, probe] = await Promise.all([
      Promise.race([this.test(), late]).then((tested) => tested || this.status()),
      Promise.resolve()
        .then(run)
        .catch(() => null)
    ])
    clearTimeout(timer)
    return ofProbe({ probe, status: status.status, nat: status.nat })
  }

  async _run() {
    const dht = this.swarm.dht
    await dht.fullyBootstrapped()
    if (dht.destroyed) return
    let nodes = dht.toArray({ limit: PINGS }) // the ones heard from last first
    if (nodes.length === 0) nodes = bootstrapOf(dht)
    dht.refresh() // a lookup in the background, as the DHT runs every few minutes
    const answers = await Promise.allSettled(nodes.map((node) => dht.ping(node)))
    const rtts = answers.filter((a) => a.status === 'fulfilled').map((a) => a.value.rtt)
    this._test = {
      at: this.now(),
      asked: nodes.length,
      answered: rtts.length,
      rtt: rtts.length ? Math.round(rtts.reduce((sum, rtt) => sum + rtt, 0) / rtts.length) : null,
      responses: dht.stats.requests.responses // a test nobody answered holds until one does
    }
  }

  // While the tab is open: onchange(status) after the DHT's events and the swarm's updates
  watch() {
    if (this.watching) return
    this.watching = true
    for (const name of DHT_EVENTS) this.swarm.dht.on(name, this._changed)
    this.swarm.on('update', this._changed)
  }

  unwatch() {
    if (!this.watching) return
    this.watching = false
    for (const name of DHT_EVENTS) this.swarm.dht.removeListener(name, this._changed)
    this.swarm.removeListener('update', this._changed)
    clearTimeout(this._timer)
    this._timer = null
  }

  _changed() {
    if (this._timer !== null) return
    this._timer = setTimeout(() => {
      this._timer = null
      this.onchange(this.status()) // unwatch() clears a timer still waiting
    }, SETTLE)
  }

  // Stops watching, and the DHT's dials no longer come through here
  close() {
    this.unwatch()
    for (const timer of this._troubles.values()) clearTimeout(timer)
    this._troubles.clear()
    this._calls.clear()
    const dht = this.swarm.dht
    if (this._ownConnect) dht.connect = this._connect
    else delete dht.connect // HyperDHT's own, on its prototype, again
  }
}

// How many of the swarm's open connections go through a blind relay, and how many direct. No
// socket says so (it's in HyperDHT's own connect state, and a relayed stream can switch to a
// direct path), but HyperDHT runs a relayed stream on the relay connection's own UDP socket,
// to the relay's address (lib/connect.js:825-829, lib/server.js:725-729), and keeps that
// connection exactly as long: closed with the stream, or once a direct path takes over
// (lib/relay-connection.js), when the stream changes its remote to the peer's. So each relay
// connection open accounts for one connection at its address, at most. A peer on the relay's
// own DHT node (an always-on host that also seeds or keeps rooms) shares that address, so
// this counts per address and says nothing about which peer is which; a relay connection
// still pairing (15 s at most) can count one too many for that long
function routeOf(connections, relaySockets) {
  const relayed = relayedOf(connections, relaySockets)
  return { direct: connections.size - relayed.size, relayed: relayed.size }
}

// The connections that go through a blind relay: the ones whose stream runs at a relay's
// address, where a relay connection is open
function relayedOf(connections, relaySockets) {
  const relays = new Map() // where a relay connection runs -> how many run there
  for (const socket of relaySockets) {
    const end = endOf(socket)
    if (end !== null) relays.set(end, (relays.get(end) || 0) + 1)
  }
  const relayed = new Set()
  for (const connection of connections) {
    const end = endOf(connection)
    const left = end === null ? 0 : relays.get(end) || 0
    if (left === 0) continue
    relays.set(end, left - 1)
    relayed.add(connection)
  }
  return relayed
}

// Where a connection's UDX stream runs: its UDP socket and the remote address, as one string
// that stays in here; null before it runs anywhere
const udpSockets = new WeakMap()
let udpCount = 0
function endOf(socket) {
  const stream = socket.rawStream
  if (!stream || !stream.socket || !stream.remoteHost) return null
  if (!udpSockets.has(stream.socket)) udpSockets.set(stream.socket, ++udpCount)
  return udpSockets.get(stream.socket) + '/' + stream.remoteHost + ':' + stream.remotePort
}

// The error log's line for a peer this device couldn't reach: the code, the relay, and what
// the swarm's retry did. No key, no address: only words the app writes and HyperDHT's code
function troubleOf(failure, network) {
  const seconds = Math.round(network.troubleAfter / 1000)
  const relay = network._hasRelay() ? 'a relay is configured' : 'no relay is configured'
  const retried = retryOf(failure.retry)
  return (
    `A peer couldn't be reached: the hole-punch failed (${failure.code}) and no ` +
    `connection to it opened within ${seconds} s; ${relay}, ${retried}`
  )
}

function retryOf(retry) {
  if (!retry) return 'the swarm had not dialled it again'
  const how = retry.relay ? 'its retry through the relay' : 'its retry without a relay'
  if (retry.opened === null) return how + ' was still running'
  return how + (retry.opened ? ' opened and closed again' : ' failed')
}

// The state the window names, from what the DHT knows. A test nobody answered reads offline
// until the DHT hears from any node again
function statusOf(dht, test = null) {
  if (dht.destroyed || dht.suspended) return { status: 'offline', reason: null }
  if (!dht.bootstrapped) return { status: 'checking', reason: null }
  if (!dht.online || dht.nodes.length === 0 || unanswered(dht, test)) {
    return { status: 'offline', reason: null }
  }
  if (dht.degraded) return { status: 'limited', reason: 'loss' }
  if (!dht.firewalled) return { status: 'open', reason: null }
  if (dht.host === null || dht.randomized) return { status: 'limited', reason: 'nat' }
  return { status: 'good', reason: null }
}

function unanswered(dht, test) {
  if (!test || test.asked === 0 || test.answered > 0) return false
  return dht.stats.requests.responses === test.responses
}

// 'open' (no NAT in the way), 'consistent' (one public port per socket), 'random' (a new one
// per peer), or null until the DHT nodes agree on the address
function natOf(dht) {
  if (!dht.firewalled) return 'open'
  if (dht.host === null) return null
  return dht.randomized ? 'random' : 'consistent'
}

// The UDP port of the DHT's server socket (dht-rpc's localAddress()), null before it's bound
function portOf(dht) {
  try {
    const address = dht.localAddress()
    return address ? address.port : null
  } catch {
    return null // a socket already closed has no address
  }
}

// The DHT's bootstrap nodes, for a test when it knows no other node: the address each one
// suggests ('ip@name:port'), never a name to look up
function bootstrapOf(dht) {
  const nodes = []
  for (const { host, port } of dht.bootstrapNodes) {
    const ip = host.split('@')[0]
    if (IPV4.test(ip) && nodes.length < PINGS) nodes.push({ host: ip, port })
  }
  return nodes
}

function noop() {}

module.exports = Network
module.exports.statusOf = statusOf
module.exports.natOf = natOf
module.exports.bootstrapOf = bootstrapOf
module.exports.routeOf = routeOf
module.exports.DEFAULT_PORT = DEFAULT_PORT
module.exports.AGAIN = AGAIN
module.exports.REUSE = REUSE
module.exports.FAILURES = FAILURES
module.exports.PUNCH_FAILURES = PUNCH_FAILURES
