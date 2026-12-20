const { performance } = require('perf_hooks')
const b4a = require('b4a')
const { ofProbe } = require('./quality')

const DEFAULT_PORT = 49737
const PINGS = 5
const LINK_WAIT = 12000
const AGAIN = 3000
const REUSE = 60000
const SETTLE = 300
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/
const FAILURES = 10
const CODE = /^[A-Z][A-Z0-9_]{1,47}$/
const PUNCH_FAILURES = new Set([
  'HOLEPUNCH_ABORTED',
  'HOLEPUNCH_DOUBLE_RANDOMIZED_NATS',
  'CANNOT_HOLEPUNCH',
  'REMOTE_NOT_HOLEPUNCHABLE'
])
const TROUBLE_AFTER = 30 * 1000
const TROUBLE_EVERY = 5 * 60 * 1000
const DHT_EVENTS = ['ready', 'network-update', 'nat-update', 'persistent']

class Network {
  constructor(
    swarm,
    {
      relays = null,
      lan = null,
      version = null,
      onchange = noop,
      ontrouble = noop,
      onroute = noop,
      now = Date.now,
      mono = () => performance.now(),
      troubleAfter = TROUBLE_AFTER,
      troubleEvery = TROUBLE_EVERY
    } = {}
  ) {
    this.swarm = swarm
    this.relays = relays
    this.lan = lan
    this.version = version
    this.onchange = onchange
    this.ontrouble = ontrouble
    this.onroute = onroute
    this.now = now
    this.mono = mono
    this.troubleAfter = troubleAfter
    this.troubleEvery = troubleEvery
    this._troubles = new Map()
    this._told = -Infinity
    this.watching = false
    this._test = null
    this._testing = null
    this._calls = new Map()
    this._timer = null
    this._changed = this._changed.bind(this)
    this.failed = 0
    this._failures = []
    this._retries = new Map()
    this._relaySockets = new Set()
    this._connect = null
    this._ownConnect = false
    this._observe()
  }

  status() {
    const dht = this.swarm.dht
    const { status, reason } = statusOf(dht, this._test, this.lan?.status())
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

  relayed(socket) {
    if (!socket || !this.swarm.connections.has(socket)) return false
    return relayedOf(this.swarm.connections, this._relaySockets).has(socket)
  }

  summary() {
    const dht = this.swarm.dht
    const { status, reason } = statusOf(dht, this._test, this.lan?.status())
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
      if (opts === undefined && this.relays) this.relays.watch(key, socket)
      this._relaySockets.add(socket)
      socket.once('close', () => {
        this._relaySockets.delete(socket)
        this.onroute()
        if (this.watching) this._changed()
      })
      return
    }
    if (opts.keyPair !== this.swarm.keyPair) return
    const peer = typeof key === 'string' ? key : b4a.toString(key, 'hex')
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
      // a code-less error isn't the network's (Hyperswarm drops a duplicate with a plain Error)
      if (opened || !CODE.test(err?.code)) return
      const failure = { peer, code: err.code, at: this.now(), relay, retry: null }
      this._failed(failure)
      if (PUNCH_FAILURES.has(err.code)) this._watch(failure)
    })
  }

  _watch(failure) {
    if (this._troubles.has(failure.peer)) return
    const timer = setTimeout(() => {
      this._troubles.delete(failure.peer)
      if (this._connectedTo(failure.peer) || this.mono() - this._told < this.troubleEvery) return
      this._told = this.mono()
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

  async test() {
    if (this._testing === null) {
      this._testing = this._run().finally(() => {
        this._testing = null
      })
    }
    await this._testing
    return this.status()
  }

  async callTest(key, run, { fresh = true, wait = LINK_WAIT } = {}) {
    const last = this._calls.get(key) || null
    if (last && last.running) return last.running
    if (last && last.result && this.mono() - last.at < (fresh ? AGAIN : REUSE)) return last.result
    const running = this._callTest(run, wait).then((result) => {
      this._calls.set(key, { at: this.mono(), result, running: null })
      return result
    })
    this._calls.set(key, { ...(last || { at: 0, result: null }), running })
    try {
      return await running
    } finally {
      const now = this._calls.get(key)
      if (now && now.running === running) this._calls.delete(key)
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
    let nodes = dht.toArray({ limit: PINGS })
    if (nodes.length === 0) nodes = bootstrapOf(dht)
    dht.refresh()
    const answers = await Promise.allSettled(nodes.map((node) => dht.ping(node)))
    const rtts = answers.filter((a) => a.status === 'fulfilled').map((a) => a.value.rtt)
    this._test = {
      at: this.now(),
      asked: nodes.length,
      answered: rtts.length,
      rtt: rtts.length ? Math.round(rtts.reduce((sum, rtt) => sum + rtt, 0) / rtts.length) : null,
      responses: dht.stats.requests.responses
    }
  }

  watch() {
    if (this.watching) return
    this.watching = true
    for (const name of DHT_EVENTS) this.swarm.dht.on(name, this._changed)
    this.swarm.on('update', this._changed)
    this.lan?.on('change', this._changed)
  }

  unwatch() {
    if (!this.watching) return
    this.watching = false
    for (const name of DHT_EVENTS) this.swarm.dht.removeListener(name, this._changed)
    this.swarm.removeListener('update', this._changed)
    this.lan?.removeListener('change', this._changed)
    clearTimeout(this._timer)
    this._timer = null
  }

  _changed() {
    if (this._timer !== null) return
    this._timer = setTimeout(() => {
      this._timer = null
      this.onchange(this.status())
    }, SETTLE)
  }

  close() {
    this.unwatch()
    for (const timer of this._troubles.values()) clearTimeout(timer)
    this._troubles.clear()
    this._calls.clear()
    const dht = this.swarm.dht
    if (this._ownConnect) dht.connect = this._connect
    else delete dht.connect
  }
}

function routeOf(connections, relaySockets) {
  const relayed = relayedOf(connections, relaySockets)
  return { direct: connections.size - relayed.size, relayed: relayed.size }
}

function relayedOf(connections, relaySockets) {
  const relays = new Map()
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

const udpSockets = new WeakMap()
let udpCount = 0
function endOf(socket) {
  const stream = socket.rawStream
  if (!stream || !stream.socket || !stream.remoteHost) return null
  if (!udpSockets.has(stream.socket)) udpSockets.set(stream.socket, ++udpCount)
  return udpSockets.get(stream.socket) + '/' + stream.remoteHost + ':' + stream.remotePort
}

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

function statusOf(dht, test = null, lan = null) {
  if (dht.destroyed || dht.suspended || lan?.blocked || lan?.failed) {
    return { status: 'offline', reason: null }
  }
  if (!dht.bootstrapped) return { status: 'checking', reason: null }
  if (!dht.online || unanswered(dht, test)) return { status: 'offline', reason: null }
  // in the nearby mode the swarm's DHT starts empty and gets the local network's nodes as they are heard
  if (dht.nodes.length === 0) return { status: lan ? 'checking' : 'offline', reason: null }
  if (lan) return { status: 'nearby', reason: null }
  if (dht.degraded) return { status: 'limited', reason: 'loss' }
  if (!dht.firewalled) return { status: 'open', reason: null }
  if (dht.host === null || dht.randomized) return { status: 'limited', reason: 'nat' }
  return { status: 'good', reason: null }
}

function unanswered(dht, test) {
  if (!test || test.asked === 0 || test.answered > 0) return false
  return dht.stats.requests.responses === test.responses
}

function natOf(dht) {
  if (!dht.firewalled) return 'open'
  if (dht.host === null) return null
  return dht.randomized ? 'random' : 'consistent'
}

function portOf(dht) {
  try {
    const address = dht.localAddress()
    return address ? address.port : null
  } catch {
    return null
  }
}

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
