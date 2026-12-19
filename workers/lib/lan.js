const dgram = require('dgram')
const os = require('os')
const EventEmitter = require('events')
const b4a = require('b4a')
const DHT = require('hyperdht')
const crypto = require('hypercore-crypto')
const { lookAgain } = require('./discovery')

const GROUP = '239.255.70.79'
// not 49737, the port a DHT node tries first
const PORT = 49740
const WAIT = 1000
const ANSWERS_WAIT = 100
const BEACON = 5000
const MISSED = 3
const MAX_NODES = 64

class Lan extends EventEmitter {
  constructor({ host = lanAddress(), port = PORT, wait = WAIT, beacon = BEACON } = {}) {
    super()
    this.host = host
    this.port = port
    this.wait = wait
    this.beacon = beacon
    this.id = b4a.toString(crypto.randomBytes(16), 'hex')
    this.socket = null
    this.node = null
    this.nodes = new Map()
    this.blocked = false
    this.failed = false
    this._started = false
    this._beacon = null
    this._suspended = false
    this._pausing = null
    this._closing = null
  }

  open() {
    return this._open().catch(async (err) => {
      if (this._closing) return
      const node = this.node
      this.node = null
      await this._fail(destroy(node))
      throw err
    })
  }

  async _open() {
    await this._listen()
    const heard = await this._find()
    const port = heard.length ? 0 : await freePort()
    if (this._closing) return
    // with no one to learn it from, the first node must be told its address or it stays ephemeral
    const node = heard.length
      ? new DHT({ bootstrap: heard, ephemeral: false, firewalled: false })
      : DHT.bootstrapper(port, this.host)
    this.node = node
    if (this._suspended) await (this._pausing = node.suspend())
    await node.fullyBootstrapped()
    if (this._closing) return
    for (const other of this.nodes.values()) node.addNode(other)
    this._started = true
    this._add({ host: this.host, port: node.address().port, own: true })
    this._tell()
  }

  status() {
    const { host, blocked, failed } = this
    return { host, nodes: this.nodes.size, blocked, failed }
  }

  // a phone may lose its sockets while suspended, so the multicast one is made again on resume
  async suspend() {
    this._suspended = true
    clearInterval(this._beacon)
    await this._unlisten()
    this._pausing = this.node?.suspend()
    await this._pausing
  }

  async resume() {
    this._suspended = false
    // a node resumed while it still suspends leaves a socket open
    await this._pausing
    await this.node?.resume()
    if (this._closing || this.failed || this.socket) return
    try {
      await this._listen()
    } catch (err) {
      await this._fail()
      throw err
    }
    this._tell()
  }

  close() {
    if (this._closing) return this._closing
    clearInterval(this._beacon)
    this._closing = Promise.all([this._unlisten(), destroy(this.node)])
    return this._closing
  }

  async _fail(cleanup) {
    this.failed = true
    clearInterval(this._beacon)
    this.nodes.clear()
    await Promise.all([this._unlisten(), cleanup])
    this.emit('change')
  }

  _listen() {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    socket.on('message', (data, from) => this._onmessage(data, from))
    this.socket = socket
    return new Promise((resolve, reject) => {
      socket.once('error', reject)
      // closed by a suspend before it was bound
      socket.once('close', resolve)
      socket.bind(this.port, () => {
        socket.off('error', reject)
        socket.on('error', (err) => this.emit('warning', err))
        try {
          socket.addMembership(GROUP, this.host)
          socket.setMulticastInterface(this.host)
          socket.setMulticastTTL(1)
          socket.setMulticastLoopback(true)
          resolve()
        } catch (err) {
          reject(err)
        }
      })
    })
  }

  _unlisten() {
    const socket = this.socket
    this.socket = null
    return socket ? new Promise((resolve) => socket.close(resolve)) : null
  }

  _tell() {
    clearInterval(this._beacon)
    if (!this.node || this._suspended || this._closing) return
    this._send(false)
    this._beacon = setInterval(() => {
      this._forget()
      this._send(false)
    }, this.beacon)
  }

  _find() {
    const asks = [0, 1, 2].map((i) => setTimeout(() => this._send(true), (i * this.wait) / 3))
    return new Promise((resolve) => {
      const done = () => {
        asks.forEach(clearTimeout)
        clearTimeout(timer)
        this.off('node', early)
        resolve([...this.nodes.values()])
      }
      const early = () => setTimeout(done, ANSWERS_WAIT)
      const timer = setTimeout(done, this.wait)
      this.once('node', early)
    })
  }

  _send(ask) {
    if (this._closing || !this.socket) return
    const port = this.node?.address().port
    const message = b4a.from(JSON.stringify({ capy: 1, id: this.id, ask, port }))
    const socket = this.socket
    socket.send(message, this.port, GROUP, (err) => {
      // a send cut short by a suspend or a close says nothing about the network
      if (socket !== this.socket || Boolean(err) === this.blocked) return
      // a computer that may not use the local network fails every send, so it is said once
      this.blocked = Boolean(err)
      if (err) this.emit('warning', err)
      this.emit('change')
    })
  }

  _onmessage(data, from) {
    let message = null
    try {
      message = JSON.parse(b4a.toString(data))
    } catch {
      return
    }
    if (message?.capy !== 1 || message.id === this.id) return
    if (message.ask && this.node) this._send(false)
    if (!Number.isInteger(message.port) || message.port < 1 || message.port > 65535) return
    const node = { host: from.address, port: message.port }
    const known = this.nodes.get(addressOf(node))
    if (known) {
      known.missed = 0
      return
    }
    if (this.nodes.size >= MAX_NODES) return
    this._add(node)
    if (!this.node) return
    // two DHTs started at once, or a device that came back, become one
    this.node.addNode(node)
    this.node.refresh()
  }

  _add({ host, port, own = false }) {
    this.nodes.set(addressOf({ host, port }), { host, port, own, missed: 0 })
    this.emit('node', { host, port })
    // the nodes heard while it starts are said with its own
    if (this._started) this.emit('change')
  }

  _forget() {
    const before = this.nodes.size
    for (const [address, node] of this.nodes) {
      if (!node.own && ++node.missed > MISSED) this.nodes.delete(address)
    }
    if (this.nodes.size !== before) this.emit('change')
  }
}

// a swarm can't reach a peer through its own DHT node, so its DHT stays a client of these
function feed(swarm, lan) {
  let cancel = noop
  lan.on('node', (node) => {
    swarm.dht.addNode(node)
    cancel()
    // a server that listened before any node was heard announces its relays seconds after them
    const looks = [...swarm.topics()].map((discovery) => {
      discovery.refresh().catch(noop)
      return lookAgain(discovery)
    })
    cancel = () => looks.forEach((stop) => stop())
  })
}

// dht-rpc 6.31.1 leaves its watcher open when destroy follows a failed bind (holepunchto/dht-rpc#154)
function destroy(node) {
  return node?.destroy().catch(() => node.io.networkInterfaces.destroy())
}

function addressOf({ host, port }) {
  return host + ':' + port
}

// the first address listed may be a VPN's or a container bridge's
function lanAddress(interfaces = os.networkInterfaces()) {
  const addresses = Object.values(interfaces)
    .flat()
    .filter((entry) => entry.family === 'IPv4' && !entry.internal)
    .map((entry) => entry.address)
    .filter((address) => !address.startsWith('169.254.'))
  return addresses.find(isPrivate) ?? addresses[0] ?? '127.0.0.1'
}

function isPrivate(address) {
  const [a, b] = address.split('.').map(Number)
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
}

function freePort() {
  const socket = dgram.createSocket('udp4')
  return new Promise((resolve) =>
    socket.bind(0, () => {
      const { port } = socket.address()
      socket.close(() => resolve(port))
    })
  )
}

function noop() {}

module.exports = { Lan, feed, lanAddress, GROUP }
