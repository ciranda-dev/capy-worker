const ReadyResource = require('ready-resource')
const Protomux = require('protomux')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const z32 = require('z32')
const fs = require('fs')
const path = require('path')
const { redact, redactTyped } = require('./redact')
const { isLine } = require('./calllog')
const { TEXT: TYPED, BYTES } = require('./limits')

const PROTOCOL = 'capy/feedback'
const KINDS = ['feedback', 'bug', 'error']
const SOURCES = ['window', 'promise', 'worker', 'ai-worker', 'main', 'network']
const IMAGE_TYPES = ['image/jpeg', 'image/png']
const ID = /^[0-9a-f]{32}$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
const NET_STATUS = ['checking', 'open', 'good', 'limited', 'nearby', 'offline']
const NET_REASON = ['nat', 'loss']
const NET_NAT = ['open', 'consistent', 'random']
const NET_CODE = /^[A-Z][A-Z0-9_]{1,47}$/
const NET_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/
const NET_COUNTERS = {
  punches: ['consistent', 'random', 'open', 'tryLater'],
  relaying: ['attempts', 'successes', 'aborts'],
  connects: ['attempted', 'opened', 'accepted']
}
const NET_LEVEL = ['good', 'fair', 'poor']

const LIMITS = {
  text: TYPED.feedback.max,
  screenshot: BYTES.screenshot,
  errors: 30,
  message: 600,
  stack: 2000,
  stderr: 4000,
  version: 40,
  flags: 24,
  failures: 10,
  calls: 8,
  callLog: 15 * 60,
  sealed: 2 * 1024 * 1024,
  ack: 256
}

const RATES = { hour: 10, autoHour: 3, queued: 50, kept: 50, perConnection: 5 }
const HOUR = 60 * 60 * 1000

const DEFAULTS = {
  retry: 5000,
  maxRetry: 2 * 60 * 1000,
  connectTimeout: 30 * 1000,
  ackTimeout: 20 * 1000
}

class Feedback extends ReadyResource {
  constructor(
    dht,
    dir,
    { key = null, env = {}, network = null, now = Date.now, keyPair, ...opts } = {}
  ) {
    super()
    this.dht = dht
    this.dir = dir
    this.env = env
    this.network = network
    this.now = now
    this.opts = { ...DEFAULTS, ...opts }
    this._keyPair = keyPair || (() => crypto.keyPair())
    this.key = key === null ? null : parseKey(key)
    this.reports = []
    this.attempt = 0
    this.lastError = null
    this._timer = null
    this._socket = null
    this._flushing = null
    this._again = false
    this._saving = Promise.resolve()
  }

  get outbox() {
    return path.join(this.dir, 'outbox')
  }

  async _open() {
    await fs.promises.mkdir(this.outbox, { recursive: true })
    this.reports = await readList(path.join(this.dir, 'reports.json'))
    const files = new Set(await fs.promises.readdir(this.outbox))
    this.reports = this.reports.filter(
      (report) => report.status !== 'queued' || files.has(report.id + '.report')
    )
    this._kick()
  }

  async _close() {
    clearTimeout(this._timer)
    this._timer = null
    if (this._socket) this._socket.destroy()
    if (this._flushing) await this._flushing
  }

  setKey(text) {
    const key = text === null || text === '' ? null : parseKey(text)
    if (key?.text === this.key?.text) return
    this.key = key
    this.attempt = 0
    this.emit('reports', this.status())
    this._kick()
  }

  prepare(input, secrets) {
    return buildReport(input, secrets, this._env())
  }

  _env() {
    return this.network ? { ...this.env, network: this.network() } : this.env
  }

  status() {
    return { ready: this.key !== null, reports: this.list() }
  }

  list() {
    return [...this.reports]
      .sort((a, b) => b.at - a.at)
      .map(({ id, kind, at, auto, status, deliveredAt }) => ({
        id,
        kind,
        at,
        auto,
        status,
        deliveredAt
      }))
  }

  async send(input, secrets, { auto = false } = {}) {
    await this.ready()
    if (this.key === null) throw new Error('This build of Capy has no inbox for reports yet')
    const body = buildReport(input, secrets, this._env())
    const now = this.now()
    const recent = this.reports.filter((report) => now - report.at < HOUR)
    if (auto && recent.filter((report) => report.auto).length >= RATES.autoHour) {
      throw new Error('Capy sent enough error reports for now')
    }
    if (recent.length >= RATES.hour) {
      throw new Error('You sent a lot of reports just now. Try again in an hour.')
    }
    if (this.reports.filter((report) => report.status === 'queued').length >= RATES.queued) {
      throw new Error('Too many reports are waiting to be sent')
    }
    const id = b4a.toString(crypto.randomBytes(16), 'hex')
    const report = { v: 1, id, at: now, ...body }
    const sealed = crypto.encrypt(b4a.from(JSON.stringify(report)), this.key.seal)
    await fs.promises.writeFile(path.join(this.outbox, id + '.report'), sealed, { mode: 0o600 })
    this.reports.push({ id, kind: report.kind, at: now, auto, status: 'queued', deliveredAt: null })
    await this._save()
    this.attempt = 0
    this._kick()
    return { id, kind: report.kind, at: now }
  }

  _kick() {
    clearTimeout(this._timer)
    this._timer = null
    this._flush()
  }

  _later(ms) {
    clearTimeout(this._timer)
    this._timer = setTimeout(() => {
      this._timer = null
      this._flush()
    }, ms)
    this._timer.unref()
  }

  _flush() {
    if (this._flushing) {
      this._again = true
      return this._flushing
    }
    this._flushing = this._deliver().finally(() => {
      this._flushing = null
      if (!this._again) return
      this._again = false
      this._flush()
    })
    return this._flushing
  }

  async _deliver() {
    const queued = this.reports.filter((report) => report.status === 'queued')
    if (this.closing || this.key === null || queued.length === 0) return
    let retry = false
    try {
      const batch = queued.slice(0, RATES.perConnection)
      const results = await this._exchange(batch)
      for (const report of batch) {
        const result = results.get(report.id)
        if (result === 'delivered' || result === 'refused') await this._settle(report, result)
        else retry = true
      }
      await this._save()
      this.lastError = retry ? 'NOT_ACKNOWLEDGED' : null
    } catch (err) {
      retry = true
      this.lastError = err.code || err.message
    }
    if (this.closing) return
    if (retry) {
      this.attempt++
      this._later(Math.min(this.opts.maxRetry, this.opts.retry * 2 ** (this.attempt - 1)))
      return
    }
    this.attempt = 0
    if (this.reports.some((report) => report.status === 'queued')) this._later(0)
  }

  async _settle(report, status) {
    report.status = status
    report.deliveredAt = status === 'delivered' ? this.now() : null
    await fs.promises.rm(path.join(this.outbox, report.id + '.report'), { force: true })
  }

  async _exchange(batch) {
    const key = this.key
    const socket = this.dht.connect(key.dht, { keyPair: this._keyPair() })
    this._socket = socket
    socket.on('error', noop)
    try {
      await within(opened(socket), this.opts.connectTimeout, 'CONNECT_TIMEOUT')
      if (!b4a.equals(socket.remotePublicKey, key.dht)) throw new Error('WRONG_INBOX')
      const sealed = new Map()
      for (const report of batch) {
        sealed.set(
          report.id,
          await fs.promises.readFile(path.join(this.outbox, report.id + '.report'))
        )
      }
      return await talk(socket, sealed, this.opts.ackTimeout)
    } finally {
      this._socket = null
      socket.destroy()
    }
  }

  // one write at a time: two at once would race on the same .tmp file
  _save() {
    const next = this._saving.then(() => this._write())
    this._saving = next.catch(noop)
    return next
  }

  async _write() {
    const done = this.reports.filter((report) => report.status !== 'queued')
    const drop = new Set(
      done
        .sort((a, b) => b.at - a.at)
        .slice(RATES.kept)
        .map((report) => report.id)
    )
    this.reports = this.reports.filter((report) => !drop.has(report.id))
    const file = path.join(this.dir, 'reports.json')
    await fs.promises.writeFile(file + '.tmp', JSON.stringify(this.reports), { mode: 0o600 })
    await fs.promises.rename(file + '.tmp', file)
    this.emit('reports', this.status())
  }
}

function talk(socket, sealed, timeout) {
  return new Promise((resolve) => {
    const results = new Map()
    const done = () => {
      clearTimeout(timer)
      resolve(results)
    }
    const timer = setTimeout(done, timeout)
    const mux = Protomux.from(socket)
    const channel = mux.createChannel({
      protocol: PROTOCOL,
      messages: [
        { encoding: reportEncoding, onmessage: noop },
        { encoding: jsonUpTo(LIMITS.ack), onmessage: onack }
      ],
      onopen() {
        for (const [id, data] of sealed) channel.messages[0].send({ id, sealed: data })
      },
      onclose: done
    })
    channel.open()

    function onack(ack) {
      if (!ack || typeof ack.id !== 'string' || !sealed.has(ack.id) || results.has(ack.id)) return
      const refused = ack.ok !== true && (ack.error === 'invalid' || ack.error === 'unreadable')
      results.set(ack.id, ack.ok === true ? 'delivered' : refused ? 'refused' : 'retry')
      if (results.size === sealed.size) done()
    }
  })
}

function opened(socket) {
  return new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('close', () => reject(new Error('INBOX_UNREACHABLE')))
  })
}

function within(promise, ms, code) {
  let timer = null
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(code)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function buildReport(input, secrets = {}, env = {}, { scrub = true } = {}) {
  if (!input || typeof input !== 'object') throw new Error('A report must be an object')
  const { kind } = input
  if (!KINDS.includes(kind)) throw new Error('A report is feedback, a bug or an error')
  const clean = scrub ? redact : same
  const report = { kind }
  const fields = kind === 'bug' ? ['happened', 'expected'] : ['message']
  for (const field of fields) {
    const text = typed(input[field], scrub ? redactTyped : same, secrets)
    if (text) report[field] = text
  }
  if (kind === 'feedback' && !report.message) throw new Error('Write something to send')
  if (kind === 'bug' && !report.happened) throw new Error('Say what happened')
  if (input.screenshot) {
    if (kind === 'feedback') throw new Error('Feedback has no screenshot')
    report.screenshot = screenshotOf(input.screenshot)
  }
  if (input.diagnostics) {
    report.diagnostics = diagnosticsOf(input.diagnostics, clean, secrets, env, scrub)
  }
  return report
}

function same(text) {
  return text
}

function typed(value, clean, secrets) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error('Text must be text')
  return clean(value.trim(), secrets).slice(0, LIMITS.text)
}

function screenshotOf(shot) {
  const { type, data } = shot
  if (!IMAGE_TYPES.includes(type)) throw new Error('A screenshot is a JPEG or a PNG')
  if (typeof data !== 'string' || !BASE64.test(data)) throw new Error('A screenshot is base64')
  if ((data.length * 3) / 4 > LIMITS.screenshot) throw new Error('The screenshot is too big')
  return { type, data }
}

function diagnosticsOf(input, clean, secrets, env, scrub) {
  if (typeof input !== 'object') throw new Error('Diagnostics must be an object')
  const out = {}
  for (const field of ['app', 'os', 'osVersion', 'arch', 'electron', 'chrome', 'node']) {
    const value = version(input[field], clean, secrets)
    if (value) out[field] = value
  }
  for (const field of ['bare', 'pearRuntime']) {
    const value = version(env[field] ?? input[field], clean, secrets)
    if (value) out[field] = value
  }
  const flags = flagsOf(input.flags)
  if (flags) out.flags = flags
  const network = networkOf(input.network ?? env.network)
  if (network) out.network = network
  if (Array.isArray(input.errors)) {
    const errors = input.errors.slice(-LIMITS.errors)
    out.errors = errors.flatMap((entry) => errorOf(entry, clean, secrets))
    if (scrub) out.errors.sort((a, b) => b.at - a.at)
  }
  return out
}

function networkOf(input) {
  if (!input || typeof input !== 'object' || !NET_STATUS.includes(input.status)) return null
  const counts = input.connections && typeof input.connections === 'object' ? input.connections : {}
  const connections = {
    direct: count(counts.direct),
    relayed: count(counts.relayed),
    failed: count(counts.failed)
  }
  for (const [group, names] of Object.entries(NET_COUNTERS)) {
    const values = counts[group] && typeof counts[group] === 'object' ? counts[group] : {}
    connections[group] = {}
    for (const name of names) connections[group][name] = count(values[name])
  }
  const failures = Array.isArray(counts.failures) ? counts.failures : []
  connections.failures = failures.slice(0, LIMITS.failures).flatMap(failureOf)
  return {
    status: input.status,
    reason: NET_REASON.includes(input.reason) ? input.reason : null,
    relay: input.relay === true,
    nat: NET_NAT.includes(input.nat) ? input.nat : null,
    firewalled: input.firewalled === true,
    randomized: input.randomized === true,
    version:
      typeof input.version === 'string' && NET_VERSION.test(input.version) ? input.version : null,
    port: Number.isInteger(input.port) && input.port > 0 && input.port < 65536 ? input.port : null,
    peers: count(input.peers),
    connections,
    calls: callsOf(input.calls),
    callLog: callLogOf(input.callLog)
  }
}

function callLogOf(input) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.lines)) return null
  const lines = input.lines.filter(isLine).slice(-LIMITS.callLog)
  return lines.length > 0 ? { ongoing: input.ongoing === true, lines } : null
}

function callsOf(input) {
  if (!Array.isArray(input)) return []
  const out = []
  for (const reading of input.slice(0, LIMITS.calls)) {
    if (!reading || typeof reading !== 'object') continue
    out.push({
      level: NET_LEVEL.includes(reading.level) ? reading.level : null,
      rtt: measure(reading.rtt),
      lost: measure(reading.lost),
      jitter: measure(reading.jitter),
      relayed: reading.relayed === true
    })
  }
  return out
}

function measure(value) {
  if (!Number.isFinite(value) || value < 0) return null
  return Math.round(value * 10) / 10
}

function failureOf(entry) {
  if (!entry || typeof entry !== 'object' || !NET_CODE.test(entry.code)) return []
  const retry = entry.retry && typeof entry.retry === 'object' ? entry.retry : null
  return [
    {
      code: entry.code,
      at: Number.isFinite(entry.at) ? entry.at : 0,
      relay: entry.relay === true,
      retry: retry && {
        relay: retry.relay === true,
        opened: typeof retry.opened === 'boolean' ? retry.opened : null
      }
    }
  ]
}

function count(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0
}

function version(value, clean, secrets) {
  if (typeof value !== 'string') return ''
  return clean(value, secrets).slice(0, LIMITS.version)
}

function flagsOf(flags) {
  if (!flags || typeof flags !== 'object') return null
  const out = {}
  for (const [name, value] of Object.entries(flags).slice(0, LIMITS.flags)) {
    if (!/^[a-zA-Z]{1,32}$/.test(name)) continue
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      out[name] = value
    } else if (typeof value === 'string' && /^[\w-]{0,16}$/.test(value)) {
      out[name] = value
    }
  }
  return out
}

function errorOf(entry, clean, secrets) {
  if (!entry || typeof entry !== 'object' || !SOURCES.includes(entry.source)) return []
  const out = { source: entry.source, at: Number.isFinite(entry.at) ? entry.at : 0 }
  const app = version(entry.app, clean, secrets)
  if (app) out.app = app
  out.message = clean(String(entry.message ?? ''), secrets).slice(0, LIMITS.message)
  if (typeof entry.stack === 'string') {
    out.stack = clean(entry.stack, secrets).slice(0, LIMITS.stack)
  }
  if (Number.isInteger(entry.code) || entry.code === null) out.code = entry.code
  if (typeof entry.stderr === 'string') {
    out.stderr = clean(entry.stderr, secrets).slice(-LIMITS.stderr)
  }
  if (Number.isInteger(entry.count) && entry.count > 1) out.count = entry.count
  return [out]
}

function checkReport(report, id) {
  if (!report || typeof report !== 'object' || report.v !== 1 || report.id !== id) return false
  if (!Number.isFinite(report.at)) return false
  const body = { ...report }
  delete body.v
  delete body.id
  delete body.at
  try {
    const again = buildReport(body, {}, {}, { scrub: false })
    return JSON.stringify(again) === JSON.stringify(body)
  } catch {
    return false
  }
}

async function secretsOf(session) {
  const values = []
  const add = (text, label) => {
    if (typeof text === 'string' && text.trim() !== '') values.push({ text, label })
  }
  let words = []
  try {
    words = await session.getWords()
  } catch {}
  for (const name of session.hostNames || []) add(name, '[device]')
  const me = session.me
  if (me) {
    add(me.name, '[name]')
    add(me.key, '[key]')
    add('#' + me.tag, '[name]')
  }
  const account = session.account
  if (!account) return { words, values }
  for (const name of await account.devices.deviceNames().catch(() => [])) add(name, '[device]')
  const rooms = await account.roomList.getRooms().catch(() => [])
  for (const room of rooms) {
    add(room.name, '[room]')
    add(room.invite, '[invite]')
    add(room.id, '[key]')
    if (!room.secure) continue
    for (const member of await account.members.getMembers(room.id).catch(() => [])) {
      add(member.name, '[name]')
    }
  }
  for (const contact of await account.contactBook.getContacts().catch(() => [])) {
    add(contact.name, '[name]')
    add(contact.key, '[key]')
  }
  return { words, values }
}

function parseKey(text) {
  const value = typeof text === 'string' ? text.trim() : ''
  let bytes = null
  try {
    bytes = /^[0-9a-f]{128}$/i.test(value) ? b4a.from(value, 'hex') : z32.decode(value)
  } catch {}
  if (!bytes || bytes.byteLength !== 64) throw new Error('That is not a feedback key')
  return { dht: bytes.subarray(0, 32), seal: bytes.subarray(32), text: z32.encode(bytes) }
}

function keyText({ dht, seal }) {
  return z32.encode(b4a.concat([dht, seal]))
}

function inboxKeys(seed) {
  const dht = crypto.keyPair(crypto.hash([b4a.from('capy/feedback/dht'), seed]))
  const seal = crypto.encryptionKeyPair(crypto.hash([b4a.from('capy/feedback/seal'), seed]))
  return { dht, seal, key: keyText({ dht: dht.publicKey, seal: seal.publicKey }) }
}

const reportEncoding = {
  preencode(state, m) {
    c.string.preencode(state, m.id)
    c.buffer.preencode(state, m.sealed)
  },
  encode(state, m) {
    c.string.encode(state, m.id)
    c.buffer.encode(state, m.sealed)
  },
  decode(state) {
    try {
      const id = c.string.decode(state)
      const sealed = c.buffer.decode(state)
      if (!ID.test(id) || !sealed || sealed.byteLength > LIMITS.sealed) return null
      return { id, sealed }
    } catch {
      return null
    }
  }
}

function jsonUpTo(max) {
  return {
    preencode: c.json.preencode,
    encode: c.json.encode,
    decode(state) {
      try {
        const text = c.string.decode(state)
        if (text.length > max) return null
        return JSON.parse(text)
      } catch {
        return null
      }
    }
  }
}

async function readList(file) {
  let list = null
  try {
    list = JSON.parse(await fs.promises.readFile(file, 'utf8'))
  } catch {}
  if (!Array.isArray(list)) return []
  return list.filter(
    (report) => report && ID.test(report.id) && KINDS.includes(report.kind) && report.at > 0
  )
}

function noop() {}

module.exports = Feedback
module.exports.PROTOCOL = PROTOCOL
module.exports.LIMITS = LIMITS
module.exports.RATES = RATES
module.exports.buildReport = buildReport
module.exports.checkReport = checkReport
module.exports.secretsOf = secretsOf
module.exports.parseKey = parseKey
module.exports.inboxKeys = inboxKeys
module.exports.reportEncoding = reportEncoding
module.exports.jsonUpTo = jsonUpTo
