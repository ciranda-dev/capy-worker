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

// One account on many devices, after the docs' ChatAccount, whose account invite pairs
// a whole account through blind-pairing. Here the invite isn't a code someone could pass on:
// every device of an identity derives the same one from its words, so a device where you
// type them finds your other devices by itself and nobody without them can ask. A link code
// (Settings → Devices) names another invite, which also needs the words. What asks:
// - a device that has no account yet (a restore), or one removed that comes back;
// - a device whose account was started fresh while the others were away, to merge into theirs.
// The request (blind-pairing's userData, sealed to the invite) carries the device's new writer
// key, a key made for this request alone and the identity's signature over both and the
// invite; the answer seals the account's key and encryption key to that one-time key, so a
// replayed request gets nothing anyone can open.

const Request = getEncoding('@capy/pairing-request')
const [NS_SEED, NS_KEY, NS_LINK] = crypto.namespace('capy/devices', 3)
const LINK_FOR = 10 * 60 * 1000 // ms a link code works
const CODE_BYTES = 5 // 8 characters of z32

// The invite the words give (the same on every device), or the one a link code names. The seed
// that signs a request, the topic it's asked on and the key that opens it all come from the
// pairing secret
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

// Asks the identity's other devices to let `key` (this device's writer in the account it would
// open) in: on the invite the words give, and on each link code typed here. `account` is the
// account it's leaving, when it merges. Resolves with the account's { key, encryptionKey }
class Ask {
  constructor(blind, identity, { key, account = null, name, platform }) {
    this.blind = blind
    this.identity = identity
    this.box = crypto.encryptionKeyPair() // only this request's answer opens with it
    this.fields = { key, box: this.box.publicKey, account, name, platform }
    this.candidates = []
    this.done = false
    this.promise = new Promise((resolve) => {
      this._resolve = resolve
    })
    this._ask(inviteOf(identity.pairingSecret))
  }

  // Also asks the device showing this link code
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
    // In the background: blind-pairing calls this and drops what it returns, and a rejection
    // nobody handles stops the worker
    this.close().catch(logged('device pairing'))
  }

  // An ask nobody answered is taken off the DHT as it closes. Blind-pairing leaves it
  // there otherwise (it unannounces only an answered one), and a device of yours that comes
  // online in the next minutes finds it, answers it and lists a device that is long gone: a
  // second Capy on the same computer (a dev instance, another --storage) that started, asked
  // and quit before the app came up showed as a device that never opened. Best effort, and for
  // WITHDRAW_FOR ms at most, so a quit isn't held up: a crash still leaves its ask behind
  async close() {
    this.done = true
    await Promise.all(this.candidates.map((candidate) => withdraw(candidate)))
  }
}

const WITHDRAW_FOR = 2000 // ms an unanswered ask may take to leave the DHT as it closes

async function withdraw(candidate) {
  await candidate.close()
  if (candidate.paired || !candidate.announced) return
  let timer = null
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, WITHDRAW_FOR)
  })
  await Promise.race([candidate._gc(), late]) // _gc never throws
  clearTimeout(timer)
}

// Answers the devices of this identity that ask to come in: on the invite the words give, and
// on a link code while it's shown. decide(request) resolves with the account's { key,
// encryptionKey } to let the device in, or null
class Answer {
  constructor(blind, identity, decide, { linkFor = LINK_FOR } = {}) {
    this.blind = blind
    this.identity = identity
    this.decide = decide
    this.linkFor = linkFor
    this.member = this._member(inviteOf(identity.pairingSecret))
    this.linked = null // { member, timer } while a link code is shown
  }

  // A new link code, which works for linkFor ms and replaces the one before: { code, expires }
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
    this.linked.member.close().catch(logged('link code')) // also from a timer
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
      key: invite.key, // what blind-pairing checks against the invite's topic
      additional: { data, signature: crypto.sign(data, invite.secretKey) }
    })
  }

  async close() {
    this._unlink()
    await this.member.close()
  }
}

// The request inside a blind-pairing request, or null unless it answers this invite and this
// identity signed it, for this invite and the keys in it
function openRequest(request, invite, identity) {
  if (!b4a.equals(request.inviteId, invite.id)) return null
  let asked
  try {
    asked = c.decode(Request, request.open(invite.publicKey))
  } catch {
    return null // not sealed to this invite, or not a request
  }
  if (verify(asked.proof, signable.pairing(invite.id, asked)) !== identity.hex) return null
  if (asked.key.byteLength !== 32 || asked.box.byteLength !== 32) return null
  if (asked.account && asked.account.byteLength !== 32) return null
  return asked
}

// A link code as typed: 8 characters, with or without the dash and in any case
function codeOf(code) {
  const text = typeof code === 'string' ? code.toLowerCase().replace(/[\s-]/g, '') : ''
  let bytes = null
  try {
    bytes = z32.decode(text)
  } catch {
    bytes = null // a character z32 doesn't have
  }
  if (!bytes || bytes.byteLength !== CODE_BYTES) throw new Error('That is not a link code')
  return bytes
}

// What a device is called everywhere (the Devices list, "Add this device?", "Accept it on
// …", who removed this one, a PIN reset): its type and a short code from its writer key in the
// account, the key the list and a removal name it by, "Mac · i1hp55". Never the computer's or the
// phone's own name, which says whose it is. The person may give one a name of their own in
// Settings → Devices (Rename), shown with the code: "Work laptop · i1hp55". The types are
// products' names, written the same in every language. an Apple Watch linked from the
// device that keeps the words (watchlink.js) says its platform is 'watchos' ("Watch · i1hp55")
const TYPES = {
  darwin: 'Mac',
  win32: 'Windows',
  linux: 'Linux',
  ios: 'iPhone',
  android: 'Android',
  watchos: 'Watch'
}
const CODE_LENGTH = 6 // z32 characters of the writer key: 30 bits, plenty among one's devices

function deviceCode(key) {
  return b4a.isBuffer(key) && key.byteLength > 0 ? z32.encode(key).slice(0, CODE_LENGTH) : ''
}

// What a platform is, as a device says it (os.platform(), as the list keeps it): an iPhone's
// simulator is one too, and a watch's
function typeOf(platform) {
  const id = typeof platform === 'string' ? platform : ''
  if (id.startsWith('ios')) return TYPES.ios
  if (id.startsWith('watchos')) return TYPES.watchos
  return Object.prototype.hasOwnProperty.call(TYPES, id) ? TYPES[id] : 'Device'
}

// A platform as the list keeps it: letters and digits, 16 at most
function platformOf(platform) {
  return typeof platform === 'string' ? platform.replace(/[^a-z0-9]/gi, '').slice(0, 16) : ''
}

// "Mac · i1hp55", or "Work laptop · i1hp55" for one the person gave a name; by its writer key, or
// by its code when that is what is known (a link's answer)
function deviceLabel({ key = null, code = deviceCode(key), platform, nickname = '' }) {
  return (nickname || typeOf(platform)) + ' · ' + code
}

// The name a device's entry carries, which an app before 1.0.12 shows as it is: the name the
// person gave it, or its label. 1.0.11 takes only a name of 1 to TEXT.deviceName characters, and
// a label is at most 16
function entryName({ key, platform, nickname = '' }) {
  return nickname || deviceLabel({ key, platform })
}

// A name the person gives a device: as every name, without what turns it around, or '' to take
// it off. Nothing is cut: the window holds it to TEXT.deviceName, and a longer one is refused
function nicknameOf(name) {
  if (typeof name !== 'string') throw new Error('name must be text')
  const clean = cleanName(name)
  if (clean !== '' && !fits(clean, TEXT.deviceName)) {
    throw new Error(`A device’s name is at most ${TEXT.deviceName.max} characters`)
  }
  return clean
}

// Before 1.0.12, what the Devices list called a device, from its host name:
// "Lias-MacBook-Pro.local" was "Lias MacBook Pro". Entries from then may still hold such a name
// (each device gives its own its label the first time 1.0.12 opens it), so a bug report takes
// this one out of what it says (feedback.secretsOf); nothing else uses it
function legacyName(hostname) {
  const name = cleanName(
    String(hostname || '')
      .replace(/\.local$/i, '')
      .replace(/[-_]+/g, ' ')
  )
  return cutTo(name, TEXT.deviceName.max)
}

// At most `max` UTF-16 units of `text`, cut between code points, trimmed
function cutTo(text, max) {
  let out = ''
  for (const point of text) {
    if (out.length + point.length > max) break
    out += point
  }
  return out.trim()
}

// The records, as each base's apply checks them. In the account: a device of its identity,
// only with the identity's signature; the first time, or again after a removal, it becomes a
// writer. A removed device comes back only with a newer `at`: another device let it in again,
// once it proved the words again (a replayed record, or its own last one, changes nothing).
// It becomes an indexer only once it writes its own record: a device that was let in and never
// opened the account (it started fresh instead, or never came) would otherwise be an indexer
// that never signs, and the account would stop indexing
async function applyDevice(data, context, me) {
  if (me === null || !shape.device(data)) return // shape and size first
  // Signed by no lineage the account revoked (a device it removed)
  if (!(await signedIn(context.view, data.proof, signable.device(data), me))) return
  const current = await context.view.get('@capy/devices', { key: data.key })
  if (current?.removed && data.at <= current.at) return
  const { removed, ...record } = data
  record.seen = Math.max(data.seen, current?.seen ?? 0)
  await context.view.insert('@capy/devices', record)
  if (b4a.equals(context.from, data.key)) await context.base.addWriter(data.key, { indexer: true })
  else if (!current || current.removed) await context.base.addWriter(data.key, { indexer: false })
}

// A device the identity removed from the account: kept on the list as removed, and no longer a
// writer (unless it's the last indexer, which Autobase can't remove). Only the device as it
// was then: once it came back in (a newer `at`), replaying the removal removes nothing
async function applyRemoval(data, context, me, baseKey) {
  if (!shape.removal(data) || b4a.toString(data.key, 'hex') !== me) return
  if (!(await signedIn(context.view, data.proof, signable.removal(baseKey, data), me))) return
  const current = await context.view.get('@capy/devices', { key: data.device })
  if (!current || current.removed || data.at < current.at) return
  await context.view.insert('@capy/devices', { ...current, removed: data.at })
  // And which device removed it, for the screen the removed one shows
  await context.view.insert('@capy/removed-by', {
    device: data.device,
    by: context.from,
    at: data.at
  })
  if (context.base.removeable(data.device)) await context.base.removeWriter(data.device)
}

// In a room: a writer says which device of which identity it is. Only the writer itself can
// say it, only with that identity's signature, and only for the identity it came in with when
// its join was signed (the writers), so nobody else's writer passes for yours.
// Writers come in as plain ones, and the room's creator is its first indexer. A device of the
// room's owner becomes one too with its first claim (the owner holds the room's trust already);
// a member's devices, and keys a member added, never do: anyone can make identities, so none of
// them can make the indexers a quorum that stops signing when they go away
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

// In a room: the identity removes one of its devices, and every writer that device claimed
// before it came back in (if it did) stops being one. Nobody can remove a writer another
// identity claimed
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

// What a device of the account is, in apply (route @capy/set-device-key): signed
// by the identity for this account, from no revoked lineage; a linked device's names its lineage
// (a device proof of the identity alone) and keeps no words, a words device's names none. The
// newest one per device counts (a words device that forgets its words becomes a linked one)
async function applyDeviceKey(data, context, me, baseKey) {
  if (me === null || !shape.deviceKey(data) || b4a.toString(data.key, 'hex') !== me) return
  if (data.words === !!data.lineage) return // one or the other
  if (data.lineage && !isLineageOf(data.lineage, data.key)) return
  if (!(await signedIn(context.view, data.proof, signable.deviceKey(baseKey, data), me))) return
  const current = await context.view.get('@capy/device-keys', { writer: data.writer })
  if (current && current.at >= data.at) return
  await context.view.insert('@capy/device-keys', data)
}

// A device asks to reset its PIN (route @capy/ask-pin-reset): written by that device's own
// writer, signed by the identity for this account, from no revoked lineage; once per nonce
async function applyPinReset(data, context, me, baseKey) {
  if (me === null || !shape.pinReset(data) || b4a.toString(data.key, 'hex') !== me) return
  if (!b4a.equals(context.from, data.device)) return
  if (!(await signedIn(context.view, data.proof, signable.pinReset(baseKey, data), me))) return
  if (await context.view.get('@capy/pin-resets', { nonce: data.nonce })) return
  const { approved, approvedAt, ...ask } = data
  await context.view.insert('@capy/pin-resets', ask)
}

// ...and another device of the account approves it (route @capy/approve-pin-reset): a writer that
// isn't the asking one, on the list and not removed, signed for that ask from no revoked lineage.
// The first approval counts; the asking device checks the time (an apply can't read a clock)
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

// The name the person gave a device of the account (route @capy/set-device-name): signed
// by the identity for this account, from no revoked lineage, for a device on the list and not
// removed; the newest one counts (checks.replaces), '' taking it off. Only this identity's
// devices write in its account, and only its signature counts
async function applyDeviceName(data, context, me, baseKey) {
  if (me === null || !shape.deviceName(data) || b4a.toString(data.key, 'hex') !== me) return
  if (!(await signedIn(context.view, data.proof, signable.deviceName(baseKey, data), me))) return
  const device = await context.view.get('@capy/devices', { key: data.device })
  if (!device || device.removed) return
  const current = await context.view.get('@capy/device-names', { device: data.device })
  if (!replaces(current, data)) return
  await context.view.insert('@capy/device-names', data)
}

// A removal of `device` as it came in at `at` from the base with key `baseKey` (hex), signed
// by `identity`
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
