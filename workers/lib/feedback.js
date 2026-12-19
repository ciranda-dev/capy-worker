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
const { TEXT: TYPED, BYTES } = require('./limits') // every limit's number, in one place

// Feedback, bug reports and error reports to the Capy team, peer to peer. The team
// runs an inbox (scripts/feedback-inbox.js, its logic in inbox.js) with a key of its own;
// its public half ships in the app (package.json#capy.feedbackKey) and holds two keys: the
// one the inbox listens on in the DHT, and the one reports are sealed to.
// - The worker reaches the inbox with the docs' HyperDHT `connect(publicKey)` on the swarm's
//   DHT ("Connect two peers by key with HyperDHT"): the Noise handshake proves the other end
//   holds the inbox's secret key, so nobody else can take a report.
// - Each report is sealed to the team key first (a sealed box, hypercore-crypto's `encrypt`),
//   so it is unreadable at rest anywhere but the inbox: in the outbox here, on the wire, and
//   on the inbox's disk until someone there opens it.
// - The outbox keeps them on disk until the inbox acknowledges each by its id, and retries
//   with a growing wait; "Your reports" says which are delivered.
// - Nothing is sent on its own: the window sends what the person saw in the preview. Text is
//   redacted here again before it's sealed (redact.js), with what this device knows.
// Emits 'reports' whenever the list changes.

const PROTOCOL = 'capy/feedback'
const KINDS = ['feedback', 'bug', 'error']
// Where an error came from; 'network': a peer this device couldn't reach (network.js)
const SOURCES = ['window', 'promise', 'worker', 'ai-worker', 'main', 'network']
const IMAGE_TYPES = ['image/jpeg', 'image/png']
const ID = /^[0-9a-f]{32}$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
// The network's words (network.js), the only ones a report's network summary may hold
const NET_STATUS = ['checking', 'open', 'good', 'limited', 'offline']
const NET_REASON = ['nat', 'loss']
const NET_NAT = ['open', 'consistent', 'random']
const NET_CODE = /^[A-Z][A-Z0-9_]{1,47}$/ // HyperDHT's error codes
const NET_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/
const NET_COUNTERS = {
  punches: ['consistent', 'random', 'open', 'tryLater'],
  relaying: ['attempts', 'successes', 'aborts'],
  connects: ['attempted', 'opened', 'accepted']
}
// The call connections a report may carry: their words and their numbers
const NET_LEVEL = ['good', 'fair', 'poor']

const LIMITS = {
  text: TYPED.feedback.max, // characters in each field the person types
  screenshot: BYTES.screenshot, // bytes of the image
  errors: 30, // entries of the error log
  message: 600, // characters of an error's message
  stack: 2000,
  stderr: 4000,
  version: 40, // a version or a system's name
  flags: 24,
  failures: 10, // failed connection attempts in the network summary (network.js keeps 10)
  calls: 8, // call connections in the network summary
  callLog: 15 * 60, // lines of a call's diagnostics (calllog.js: one a second)
  sealed: 2 * 1024 * 1024, // a sealed report on the wire, whatever the inbox says
  ack: 256 // characters of the inbox's answer
}

// How many this device sends: by hand, on its own (Settings → Help & feedback), waiting
const RATES = { hour: 10, autoHour: 3, queued: 50, kept: 50, perConnection: 5 }
const HOUR = 60 * 60 * 1000

const DEFAULTS = {
  retry: 5000, // the first wait after a failure, doubled each time
  maxRetry: 2 * 60 * 1000,
  connectTimeout: 30 * 1000, // finding the inbox on the DHT and holepunching to it
  ackTimeout: 20 * 1000
}

class Feedback extends ReadyResource {
  // dht: the swarm's (main.js); dir: where the outbox lives (app-storage/feedback); env: the
  // worker's versions, added to diagnostics; network(): what the network says for a report
  // (network.js summary()), added to diagnostics too; keyPair() makes the key each connection
  // uses, a new one each time, so the inbox can't tell two connections are the same device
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
    this.reports = [] // { id, kind, at, auto, status: 'queued' | 'delivered' | 'refused', deliveredAt }
    this.attempt = 0 // failures in a row
    this.lastError = null
    this._timer = null
    this._socket = null
    this._flushing = null
    this._again = false
    this._saving = Promise.resolve() // the last write of reports.json
  }

  get outbox() {
    return path.join(this.dir, 'outbox')
  }

  async _open() {
    await fs.promises.mkdir(this.outbox, { recursive: true })
    this.reports = await readList(path.join(this.dir, 'reports.json'))
    // A queued report whose sealed copy is gone can't be sent: it's dropped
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

  // The app's inbox key (main sends it over the pipe at boot). Throws, changing nothing, when
  // it isn't one
  setKey(text) {
    const key = text === null || text === '' ? null : parseKey(text)
    if (key?.text === this.key?.text) return
    this.key = key
    this.attempt = 0
    this.emit('reports', this.status())
    this._kick()
  }

  // What goes in the preview and then the box: the report as it would be sent, redacted
  prepare(input, secrets) {
    return buildReport(input, secrets, this._env())
  }

  // The worker's own part of the diagnostics: its versions, and the network as it is now
  _env() {
    return this.network ? { ...this.env, network: this.network() } : this.env
  }

  // { ready: whether this build has an inbox, reports: yours, newest first }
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

  // Seals the report and puts it in the outbox; it goes when the inbox can be reached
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

  // One delivery at a time; a kick while one runs runs another after it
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
        else retry = true // the inbox is busy, or never answered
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

  // One connection to the inbox: send the batch, wait for each one's answer. Resolves with
  // id -> 'delivered' | 'refused' | 'retry' for each report the inbox answered in time
  async _exchange(batch) {
    const key = this.key
    const socket = this.dht.connect(key.dht, { keyPair: this._keyPair() })
    this._socket = socket
    socket.on('error', noop) // a refused or dropped connection says so by closing
    try {
      await within(opened(socket), this.opts.connectTimeout, 'CONNECT_TIMEOUT')
      // The Noise handshake already proved it; this says it again, in our own words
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

  // One write at a time: two at once would race on the same .tmp file (one renames it away
  // under the other)
  _save() {
    const next = this._saving.then(() => this._write())
    this._saving = next.catch(noop)
    return next
  }

  async _write() {
    // Delivered and refused reports beyond the newest `kept` are forgotten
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

// Sends each sealed report on one channel and collects the answers to the ids it sent, until
// all are in, the connection closes or the time is up. An answer to anything else, or that
// isn't one, is ignored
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
        { encoding: reportEncoding, onmessage: noop }, // only the inbox takes reports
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

// The report itself, from what the window sends: only the fields a report has, each checked
// and cut to size, the typed text without secrets and the diagnostics without anything that
// says who, what or where. Running it on its own output changes nothing. `scrub: false`
// only checks and cuts (the inbox can't know a device's secrets)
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

// Versions, the system, a few settings, the network and the error log; never anything a
// person wrote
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
  // The one the preview showed when there is one (the window sends it back with the report,
  // so what's sealed is what the person saw), else the worker's, now
  const network = networkOf(input.network ?? env.network)
  if (network) out.network = network
  if (Array.isArray(input.errors)) {
    const errors = input.errors.slice(-LIMITS.errors)
    out.errors = errors.flatMap((entry) => errorOf(entry, clean, secrets))
    // Newest first, so a report opens with the latest error. The inbox only checks
    // and cuts (`scrub: false`): reports from 1.0.4 to 1.0.9 keep the oldest-first order they
    // were sent in, and it must read them back as they are
    if (scrub) out.errors.sort((a, b) => b.at - a.at)
  }
  return out
}

// The network summary (network.js summary()): its words, switches and counts, each checked,
// and nothing else. No free text: the failures are HyperDHT's codes and times, so there is
// nothing to redact; the address, the keys and anything of a peer's never come this far. A
// summary that isn't one is left out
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

// A call's diagnostics (calllog.js): its lines, each only the words and numbers that
// file writes, the newest ones kept; null when there is none
function callLogOf(input) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.lines)) return null
  const lines = input.lines.filter(isLine).slice(-LIMITS.callLog)
  return lines.length > 0 ? { ongoing: input.ongoing === true, lines } : null
}

// The call connections this device measures: their level and their numbers, and
// nothing else: no key, no name, nothing of a peer's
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

// A number of a measurement, in ms or in a share, or null
function measure(value) {
  if (!Number.isFinite(value) || value < 0) return null
  return Math.round(value * 10) / 10
}

// One failed connection attempt: its code, when, whether a relay stood by, and the retry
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

// Settings that say how the app is set up: a name and a switch, a number or a short word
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

// One entry of the error log, or none when it isn't one
function errorOf(entry, clean, secrets) {
  if (!entry || typeof entry !== 'object' || !SOURCES.includes(entry.source)) return []
  const out = { source: entry.source, at: Number.isFinite(entry.at) ? entry.at : 0 }
  // The version of the app it happened in; older apps don't say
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

// The inbox checks a report it opened (inbox.js): exactly the fields, kinds and sizes a
// report has, and the id its envelope said. Anything else is refused whole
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

// What the worker knows by heart and a report must never say: the words, and every key,
// invite and name this device holds (yours, the rooms', the people's, secure rooms' too, and
// your devices' names, the ones from before 1.0.12 that held a host name included, and
// this computer's host name)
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

// The key as package.json holds it: z32 of the inbox's DHT key and its sealing key, 64 bytes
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

// The inbox's two key pairs from one secret seed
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
  // Never throws (Protomux would take that for a bug): anything that isn't a report is null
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

// JSON of at most `max` characters, as presence's codec: bad or long JSON decodes to null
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
