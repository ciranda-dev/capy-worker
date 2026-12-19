const { performance } = require('perf_hooks')
const ReadyResource = require('ready-resource')
const Protomux = require('protomux')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const { PROTOCOL, LIMITS, checkReport, inboxKeys, reportEncoding, jsonUpTo } = require('./feedback')

const LIMITS_IN = {
  connections: 16,
  perAddress: 20,
  window: 10 * 60 * 1000,
  perConnection: 10,
  hour: 300,
  stored: 10000,
  bytes: 2 * 1024 * 1024 * 1024,
  idle: 60 * 1000
}
const HOUR = 60 * 60 * 1000
const FILE = /^([0-9a-f]{32})\.report$/

class Inbox extends ReadyResource {
  constructor(dht, dir, { now = () => performance.now(), limits = {} } = {}) {
    super()
    this.dht = dht
    this.dir = dir
    this.now = now
    this.limits = { ...LIMITS_IN, ...limits }
    this.keys = null
    this.server = null
    this.sockets = new Set()
    this.stored = new Set()
    this.bytes = 0
    this.taken = []
    this.attempts = new Map()
    this.stats = { received: 0, stored: 0, refused: 0, dropped: 0 }
  }

  get reportsDir() {
    return path.join(this.dir, 'reports')
  }

  get key() {
    return this.keys.key
  }

  async _open() {
    await fs.promises.mkdir(this.reportsDir, { recursive: true })
    this.keys = inboxKeys(await this._seed())
    for (const name of await fs.promises.readdir(this.reportsDir)) {
      const match = FILE.exec(name)
      if (!match) continue
      this.stored.add(match[1])
      this.bytes += (await fs.promises.stat(path.join(this.reportsDir, name))).size
    }
  }

  async _seed() {
    const file = path.join(this.dir, 'inbox-seed')
    try {
      const seed = b4a.from((await fs.promises.readFile(file, 'utf8')).trim(), 'hex')
      if (seed.byteLength === 32) return seed
    } catch {}
    const seed = crypto.randomBytes(32)
    await fs.promises.writeFile(file, b4a.toString(seed, 'hex'), { mode: 0o600 })
    return seed
  }

  async listen() {
    await this.ready()
    this.server = this.dht.createServer(
      { firewall: (remotePublicKey, payload, address) => this._firewall(address) },
      (socket) => this._onconnection(socket)
    )
    await this.server.listen(this.keys.dht)
  }

  async _close() {
    for (const socket of this.sockets) socket.destroy()
    if (this.server) await this.server.close()
  }

  // HyperDHT passes the request address: refuse too many from one before any holepunching
  _firewall(address) {
    if (this.sockets.size >= this.limits.connections) return true
    const host = address?.host
    if (!host) return false
    const now = this.now()
    const recent = (this.attempts.get(host) || []).filter((at) => now - at < this.limits.window)
    recent.push(now)
    this.attempts.set(host, recent)
    if (this.attempts.size > 10000) this.attempts.delete(this.attempts.keys().next().value)
    return recent.length > this.limits.perAddress
  }

  _onconnection(socket) {
    socket.on('error', noop)
    if (this.closing || this.sockets.size >= this.limits.connections) {
      socket.destroy()
      return
    }
    this.sockets.add(socket)
    let idle = null
    socket.on('close', () => {
      clearTimeout(idle)
      this.sockets.delete(socket)
    })
    const wait = () => {
      clearTimeout(idle)
      idle = setTimeout(() => socket.destroy(), this.limits.idle)
    }
    wait()
    let count = 0
    const mux = Protomux.from(socket)
    const channel = mux.createChannel({
      protocol: PROTOCOL,
      messages: [
        { encoding: reportEncoding, onmessage: (report) => onreport(report) },
        { encoding: jsonUpTo(LIMITS.ack), onmessage: noop }
      ]
    })
    channel.open()
    const ack = (id, error) =>
      channel.messages[1].send(error ? { id, ok: false, error } : { id, ok: true })
    const drop = () => {
      this.stats.dropped++
      socket.destroy()
    }

    const onreport = async (report) => {
      wait()
      this.stats.received++
      if (report === null || ++count > this.limits.perConnection) return drop()
      try {
        const error = await this._take(report)
        if (error) this.stats.refused++
        ack(report.id, error)
      } catch {
        ack(report.id, 'busy')
      }
    }
  }

  async _take({ id, sealed }) {
    if (this.stored.has(id)) return null
    const now = this.now()
    this.taken = this.taken.filter((at) => now - at < HOUR)
    if (this.taken.length >= this.limits.hour) return 'busy'
    if (
      this.stored.size >= this.limits.stored ||
      this.bytes + sealed.byteLength > this.limits.bytes
    ) {
      return 'full'
    }
    const opened = crypto.decrypt(sealed, this.keys.seal)
    if (opened === null) return 'unreadable'
    let report = null
    try {
      report = JSON.parse(b4a.toString(opened))
    } catch {}
    if (!checkReport(report, id)) return 'invalid'
    this.taken.push(now)
    this.stored.add(id)
    this.bytes += sealed.byteLength
    const file = path.join(this.reportsDir, id + '.report')
    await fs.promises.writeFile(file + '.tmp', sealed, { mode: 0o600 })
    await fs.promises.rename(file + '.tmp', file)
    this.stats.stored++
    this.emit('report', { id, kind: report.kind, bytes: sealed.byteLength })
    return null
  }

  async list() {
    await this.ready()
    const out = []
    for (const id of this.stored) {
      const { report, receivedAt } = await this._read(id)
      const text = report.message || report.happened || latest(report.diagnostics?.errors)
      out.push({
        id,
        kind: report.kind,
        at: report.at,
        receivedAt,
        app: report.diagnostics?.app || '',
        summary: text.split('\n')[0]
      })
    }
    return out.sort((a, b) => b.receivedAt - a.receivedAt)
  }

  async show(id) {
    await this.ready()
    if (!this.stored.has(id)) return null
    return (await this._read(id)).report
  }

  async _read(id) {
    const file = path.join(this.reportsDir, id + '.report')
    const sealed = await fs.promises.readFile(file)
    const { mtime } = await fs.promises.stat(file)
    const report = JSON.parse(b4a.toString(crypto.decrypt(sealed, this.keys.seal)))
    return { report, receivedAt: mtime.getTime() }
  }
}

function latest(errors) {
  let best = null
  for (const entry of errors || []) if (!best || entry.at > best.at) best = entry
  return best ? best.message : ''
}

function noop() {}

module.exports = Inbox
module.exports.LIMITS = LIMITS_IN
