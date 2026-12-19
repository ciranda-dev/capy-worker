const ReadyResource = require('ready-resource')
const Protomux = require('protomux')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const { PROTOCOL, LIMITS, checkReport, inboxKeys, reportEncoding, jsonUpTo } = require('./feedback')

// The Capy team's inbox for feedback, bug reports and error reports: what
// scripts/feedback-inbox.js runs on a machine that stays on. It's the server half of the docs'
// "Connect two peers by key with HyperDHT": a key pair from a secret seed kept in its folder,
// `createServer` + `listen(keyPair)` on a DHT node, and one Protomux channel per connection
// (feedback.js has the client and the codecs). The worker never loads this file; it sits next
// to the client so the same tests cover both ends.
// - A report arrives sealed to the inbox's own key, is opened only to check it (the fields,
//   kinds and sizes a report has, and its id), and is kept sealed on disk: reports/<id>.report.
//   `list` and `show` open them to read.
// - Each one is acknowledged by its id once it's on disk; the same id again is acknowledged
//   and not written twice (the first copy wins).
// - Anyone can dial a public key, and a client can run modified code, so everything is
//   bounded: connections at once and per address, reports per connection and per hour, the
//   size of a frame, the folder's size, and a connection that says nothing is dropped.

const LIMITS_IN = {
  connections: 16, // at once
  perAddress: 20, // connections from one address in `window`
  window: 10 * 60 * 1000,
  perConnection: 10, // reports on one connection
  hour: 300, // reports taken in an hour, from everyone
  stored: 10000, // reports kept
  bytes: 2 * 1024 * 1024 * 1024, // and their size on disk
  idle: 60 * 1000 // a connection that sends nothing for this long is closed
}
const HOUR = 60 * 60 * 1000
const FILE = /^([0-9a-f]{32})\.report$/

class Inbox extends ReadyResource {
  constructor(dht, dir, { now = Date.now, limits = {} } = {}) {
    super()
    this.dht = dht
    this.dir = dir
    this.now = now
    this.limits = { ...LIMITS_IN, ...limits }
    this.keys = null // { dht, seal, key }
    this.server = null
    this.sockets = new Set()
    this.stored = new Set() // ids on disk
    this.bytes = 0
    this.taken = [] // when each report of the last hour was taken
    this.attempts = new Map() // address -> times it connected within the window
    this.stats = { received: 0, stored: 0, refused: 0, dropped: 0 }
  }

  get reportsDir() {
    return path.join(this.dir, 'reports')
  }

  // What package.json#capy.feedbackKey holds: the DHT key and the sealing key, as z32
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

  // The secret everything comes from, made once and kept next to the reports, readable only by
  // whoever runs the inbox. The same folder gives the same key again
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

  // The docs' firewall (true blocks). HyperDHT also passes the address the request came from
  // (lib/server.js, not in the docs): too many connections from one are refused before any
  // holepunching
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
        { encoding: jsonUpTo(LIMITS.ack), onmessage: noop } // only clients take answers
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
      // Garbage, or more than one connection may carry: the connection goes
      if (report === null || ++count > this.limits.perConnection) return drop()
      try {
        const error = await this._take(report)
        if (error) this.stats.refused++
        ack(report.id, error)
      } catch {
        ack(report.id, 'busy') // the disk said no: the client tries again later
      }
    }
  }

  // Keeps a report, or says why not: 'busy' and 'full' (try later), 'unreadable' and
  // 'invalid' (never)
  async _take({ id, sealed }) {
    if (this.stored.has(id)) return null // delivered before; its answer got lost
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

  // Every report kept, newest first: { id, kind, at, receivedAt, app, summary }. An error
  // report's summary is its most recent error (apps now send them newest first, those
  // of 1.0.4 to 1.0.9 oldest first, so it goes by time, not by place)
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

  // One report, opened, or null when there's no such id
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

// The message of the most recent error in a report's log, '' when it has none
function latest(errors) {
  let best = null
  for (const entry of errors || []) if (!best || entry.at > best.at) best = entry
  return best ? best.message : ''
}

function noop() {}

module.exports = Inbox
module.exports.LIMITS = LIMITS_IN
