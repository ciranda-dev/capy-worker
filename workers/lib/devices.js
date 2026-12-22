const { readRow } = require('./rows')
const BlindPairing = require('blind-pairing')
const logged = require('./logged')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const z32 = require('z32')
const c = require('compact-encoding')
const { getEncoding } = require('../../spec/schema')
const { verify, signable } = require('./identity')
const { record: shape, replaces } = require('./checks')
const { signedIn, isLineageOf } = require('./lineage')
const { TEXT, cleanName, fits } = require('./limits')

const Request = getEncoding('@capy/pairing-request')
const [NS_SEED, NS_KEY, NS_LINK] = crypto.namespace('capy/devices', 3)
const LINK_FOR = 10 * 60 * 1000
const CODE_BYTES = 5

function inviteOf(secret, code = null) {
  const root = code === null ? secret : crypto.hash([NS_LINK, secret, code])
  const seed = crypto.hash([NS_SEED, root])
  const key = crypto.hash([NS_KEY, root])
  const { id, invite, publicKey } = BlindPairing.createInvite(key, { seed })
  return {
    id,
    invite,
    publicKey,
    key,
    secretKey: crypto.keyPair(seed).secretKey,
    discoveryKey: crypto.discoveryKey(key)
  }
}

class Ask {
  constructor(blind, identity, { key, account = null, name, platform }) {
    this.blind = blind
    this.identity = identity
    this.box = crypto.encryptionKeyPair()
    this.fields = { key, box: this.box.publicKey, account, name, platform }
    this.candidates = []
    this.done = false
    this.promise = new Promise((resolve) => {
      this._resolve = resolve
    })
    this._ask(inviteOf(identity.pairingSecret))
  }

  link(code) {
    const bytes = codeOf(code)
    if (!this.done) this._ask(inviteOf(this.identity.pairingSecret, bytes))
  }

  _ask(invite) {
    const request = { ...this.fields, at: Date.now() }
    request.proof = this.identity.sign(signable.pairing(invite.id, request))
    const candidate = this.blind.addCandidate({
      invite: invite.invite,
      userData: c.encode(Request, request),
      onadd: (result) => this._answered(result)
    })
    this.candidates.push(candidate)
  }

  _answered({ data }) {
    const opened = data ? crypto.decrypt(data, this.box) : null
    if (this.done || !opened || opened.byteLength !== 64) return
    this.done = true
    this._resolve({ key: opened.subarray(0, 32), encryptionKey: opened.subarray(32) })
    this.close().catch(logged('device pairing'))
  }

  // an unanswered ask stays on the DHT otherwise and shows up as a device that never opened
  async close() {
    this.done = true
    await Promise.all(this.candidates.map((candidate) => withdraw(candidate)))
  }
}

const WITHDRAW_FOR = 2000

async function withdraw(candidate) {
  let timer = null
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, WITHDRAW_FOR)
  })
  // a poll of the DHT still going holds the close for as long as the DHT takes to answer
  const closed = candidate.close().then(() => {
    if (!candidate.paired && candidate.announced) return candidate._gc()
  })
  await Promise.race([closed.catch(logged('device pairing')), late])
  clearTimeout(timer)
}

class Answer {
  constructor(blind, identity, decide, { linkFor = LINK_FOR } = {}) {
    this.blind = blind
    this.identity = identity
    this.decide = decide
    this.linkFor = linkFor
    this.member = this._member(inviteOf(identity.pairingSecret))
    this.linked = null
  }

  link() {
    this._unlink()
    const bytes = crypto.randomBytes(CODE_BYTES)
    const member = this._member(inviteOf(this.identity.pairingSecret, bytes))
    const timer = setTimeout(() => this._unlink(), this.linkFor)
    this.linked = { member, timer }
    const code = z32.encode(bytes)
    return { code: code.slice(0, 4) + '-' + code.slice(4), expires: Date.now() + this.linkFor }
  }

  _unlink() {
    if (!this.linked) return
    clearTimeout(this.linked.timer)
    this.linked.member.close().catch(logged('link code'))
    this.linked = null
  }

  _member(invite) {
    return this.blind.addMember({
      discoveryKey: invite.discoveryKey,
      onadd: (request) => this._onadd(request, invite)
    })
  }

  async _onadd(request, invite) {
    const asked = openRequest(request, invite, this.identity)
    if (!asked) return
    const account = await this.decide(asked, invite)
    if (!account) return
    const data = crypto.encrypt(b4a.concat([account.key, account.encryptionKey]), asked.box)
    request.confirm({
      key: invite.key,
      additional: { data, signature: crypto.sign(data, invite.secretKey) }
    })
  }

  async close() {
    this._unlink()
    await this.member.close()
  }
}

function openRequest(request, invite, identity) {
  if (!b4a.equals(request.inviteId, invite.id)) return null
  let asked
  try {
    asked = c.decode(Request, request.open(invite.publicKey))
  } catch {
    return null
  }
  if (verify(asked.proof, signable.pairing(invite.id, asked)) !== identity.hex) return null
  if (asked.key.byteLength !== 32 || asked.box.byteLength !== 32) return null
  if (asked.account && asked.account.byteLength !== 32) return null
  return asked
}

function codeOf(code) {
  const text = typeof code === 'string' ? code.toLowerCase().replace(/[\s-]/g, '') : ''
  let bytes = null
  try {
    bytes = z32.decode(text)
  } catch {
    bytes = null
  }
  if (!bytes || bytes.byteLength !== CODE_BYTES) throw new Error('That is not a link code')
  return bytes
}

const TYPES = {
  darwin: 'Mac',
  win32: 'Windows',
  linux: 'Linux',
  ios: 'iPhone',
  android: 'Android',
  watchos: 'Watch'
}
const CODE_LENGTH = 6

function deviceCode(key) {
  return b4a.isBuffer(key) && key.byteLength > 0 ? z32.encode(key).slice(0, CODE_LENGTH) : ''
}

function typeOf(platform) {
  const id = typeof platform === 'string' ? platform : ''
  if (id.startsWith('ios')) return TYPES.ios
  if (id.startsWith('watchos')) return TYPES.watchos
  return Object.prototype.hasOwnProperty.call(TYPES, id) ? TYPES[id] : 'Device'
}

function platformOf(platform) {
  return typeof platform === 'string' ? platform.replace(/[^a-z0-9]/gi, '').slice(0, 16) : ''
}

function deviceLabel({ key = null, code = deviceCode(key), platform, nickname = '' }) {
  return (nickname || typeOf(platform)) + ' · ' + code
}

function entryName({ key, platform, nickname = '' }) {
  return nickname || deviceLabel({ key, platform })
}

function nicknameOf(name) {
  if (typeof name !== 'string') throw new Error('name must be text')
  const clean = cleanName(name)
  if (clean !== '' && !fits(clean, TEXT.deviceName)) {
    throw new Error(`A device’s name is at most ${TEXT.deviceName.max} characters`)
  }
  return clean
}

function legacyName(hostname) {
  const name = cleanName(
    String(hostname || '')
      .replace(/\.local$/i, '')
      .replace(/[-_]+/g, ' ')
  )
  return cutTo(name, TEXT.deviceName.max)
}

function cutTo(text, max) {
  let out = ''
  for (const point of text) {
    if (out.length + point.length > max) break
    out += point
  }
  return out.trim()
}

async function applyDevice(data, context, me) {
  if (me === null || !shape.device(data)) return
  if (!(await signedIn(context.view, data.proof, signable.device(data), me))) return
  const current = await context.view.get('@capy/devices', { key: data.key })
  if (current?.removed && data.at <= current.at) return
  const { removed, ...record } = data
  record.seen = Math.max(data.seen, current?.seen ?? 0)
  await context.view.insert('@capy/devices', record)
  if (b4a.equals(context.from, data.key)) await context.base.addWriter(data.key, { indexer: true })
  else if (!current || current.removed) await context.base.addWriter(data.key, { indexer: false })
}

async function applyRemoval(data, context, me, baseKey) {
  if (!shape.removal(data) || b4a.toString(data.key, 'hex') !== me) return
  if (!(await signedIn(context.view, data.proof, signable.removal(baseKey, data), me))) return
  const current = await context.view.get('@capy/devices', { key: data.device })
  if (!current || current.removed || data.at < current.at) return
  await context.view.insert('@capy/devices', { ...current, removed: data.at })
  await context.view.insert('@capy/removed-by', {
    device: data.device,
    by: context.from,
    at: data.at
  })
  if (context.base.removeable(data.device)) await context.base.removeWriter(data.device)
}

async function applyClaim(data, context, roomKey) {
  if (!shape.claim(data) || !b4a.equals(context.from, data.key)) return
  if (!(await signedIn(context.view, data.proof, signable.claim(roomKey, data), data.identity))) {
    return
  }
  const joined = await context.view.get('@capy/writers', { key: data.key })
  if (joined?.identity && !b4a.equals(joined.identity, data.identity)) return
  const claimed = await readRow(context.view, '@capy/claims', { key: data.key })
  await context.view.insert('@capy/claims', data)
  if (claimed || b4a.toString(data.key, 'hex') === roomKey) return
  const owner = await context.view.findOne('@capy/owners', {})
  if (owner && b4a.equals(owner.key, data.identity)) {
    await context.base.addWriter(data.key, { indexer: true })
  }
}

async function applyRoomRemoval(data, context, roomKey) {
  if (!shape.removal(data)) return
  if (!(await signedIn(context.view, data.proof, signable.removal(roomKey, data), data.key))) {
    return
  }
  for (const claim of await context.view.find('@capy/claims', {}).toArray()) {
    if (!b4a.equals(claim.identity, data.key) || !b4a.equals(claim.device, data.device)) continue
    if (claim.since > data.at) continue
    await context.view.delete('@capy/claims', claim)
    if (context.base.removeable(claim.key)) await context.base.removeWriter(claim.key)
  }
}

async function applyDeviceKey(data, context, me, baseKey) {
  if (me === null || !shape.deviceKey(data) || b4a.toString(data.key, 'hex') !== me) return
  if (data.words === !!data.lineage) return
  if (data.lineage && !isLineageOf(data.lineage, data.key)) return
  if (!(await signedIn(context.view, data.proof, signable.deviceKey(baseKey, data), me))) return
  const current = await context.view.get('@capy/device-keys', { writer: data.writer })
  if (current && current.at >= data.at) return
  await context.view.insert('@capy/device-keys', data)
}

async function applyPinReset(data, context, me, baseKey) {
  if (me === null || !shape.pinReset(data) || b4a.toString(data.key, 'hex') !== me) return
  if (!b4a.equals(context.from, data.device)) return
  if (!(await signedIn(context.view, data.proof, signable.pinReset(baseKey, data), me))) return
  if (await context.view.get('@capy/pin-resets', { nonce: data.nonce })) return
  const { approved, approvedAt, ...ask } = data
  await context.view.insert('@capy/pin-resets', ask)
}

async function applyPinApproval(data, context, me, baseKey) {
  if (me === null || !shape.pinReset(data) || b4a.toString(data.key, 'hex') !== me) return
  if (b4a.equals(context.from, data.device)) return
  if (!(await signedIn(context.view, data.proof, signable.pinApproval(baseKey, data), me))) return
  const ask = await context.view.get('@capy/pin-resets', { nonce: data.nonce })
  if (!ask || ask.approved || !b4a.equals(ask.device, data.device)) return
  const approver = await context.view.get('@capy/devices', { key: context.from })
  if (!approver || approver.removed) return
  await context.view.insert('@capy/pin-resets', {
    ...ask,
    approved: context.from,
    approvedAt: data.at
  })
}

async function applyDeviceName(data, context, me, baseKey) {
  if (me === null || !shape.deviceName(data) || b4a.toString(data.key, 'hex') !== me) return
  if (!(await signedIn(context.view, data.proof, signable.deviceName(baseKey, data), me))) return
  const device = await context.view.get('@capy/devices', { key: data.device })
  if (!device || device.removed) return
  const current = await context.view.get('@capy/device-names', { device: data.device })
  if (!replaces(current, data)) return
  await context.view.insert('@capy/device-names', data)
}

function removalOf(identity, baseKey, device, at) {
  const record = { device, key: identity.key, at }
  record.proof = identity.sign(signable.removal(baseKey, record))
  return record
}

module.exports = {
  Ask,
  Answer,
  inviteOf,
  openRequest,
  codeOf,
  deviceCode,
  typeOf,
  platformOf,
  deviceLabel,
  entryName,
  nicknameOf,
  legacyName,
  cutTo,
  applyDevice,
  applyRemoval,
  applyClaim,
  applyRoomRemoval,
  applyDeviceKey,
  applyDeviceName,
  applyPinReset,
  applyPinApproval,
  removalOf,
  LINK_FOR,
  WITHDRAW_FOR
}
