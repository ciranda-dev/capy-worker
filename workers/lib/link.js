const { EventEmitter } = require('events')
const BlindPairing = require('blind-pairing')
const Protomux = require('protomux')
const crypto = require('hypercore-crypto')
const c = require('compact-encoding')
const b4a = require('b4a')
const z32 = require('z32')
const logged = require('./logged')
const { getEncoding } = require('../../spec/schema')
const { verifyDevice } = require('./identity')
const { cutTo, deviceCode, deviceLabel, typeOf, platformOf } = require('./devices')
const { TEXT, cleanName } = require('./limits')

// Adding a device: the device that keeps the 24 words makes a link, and a new
// device that uses it is added only once the person accepts it there. As Keet does it, and with
// the maintainer's rules: no code to compare; the link works once, for 10 minutes; a second device
// asking on the same link while the first one waits makes Capy refuse both. Two phases
//  A. blind-pairing, the docs' primitive, only to introduce the two devices. The link is an
//     invite for a random key (never the account's), made and answered by this device alone and
//     kept nowhere; its request carries no secret (anyone with the link can read it: a one-time
//     box key, the new device's swarm key, its type and platform); the answer is sealed to that
//     box: this device's swarm key and a secret for phase B, and its label (its type and
//     the code from its writer key, "Mac · i1hp55", never a name). blind-pairing enforces
//     no expiry and no single use, so the member does (its statuses 2 and 3), and a denied
//     candidate keeps polling until it closes on 'rejected' (as room-members.js _pair does).
//  B. a direct, Noise-encrypted connection (the swarm's joinPeer, through a relay when there's no
//     direct path: still end to end) and a Protomux channel on it, whose id is a hash of the
//     secret. The new device proves it is the one phase A answered (a MAC of the connection's
//     handshake hash with the secret); this device then asks its person. Only Accept sends
//     anything of the account, here and only here: the identity and the pairing secret, then,
//     once the new device says its writer, the account's key and encryption key and the proof the
//     words made for the new device's own key (identity.bootstrapFor)
// Nothing in it names a server; nothing is kept on disk but what the new device keeps once it's in.

const LINK_FOR = 10 * 60 * 1000 // ms a link works, for the whole flow
const REACH_FOR = 60 * 1000 // ms the new device waits for phase B after phase A, then says so
// The other waits for the other device, on each side. One that lasts REACH_FOR without a
// step says so (view().slow), for the screens to say what to try; the state stays (an answer
// that comes after still moves it on)
const WAITS = {
  link: ['taken', 'accepting'], // the new device's hello; its writer, after Accept
  request: ['asking', 'joining'] // phase A's answer; the welcome, after this device's writer
}
const PREFIX = 'capy://device/'
const PROTOCOL = 'capy/device-link'
const [NS_CHANNEL, NS_MAC] = crypto.namespace('capy/device-link', 2)
const Request = getEncoding('@capy/link-request')
const MAX_LINK = 1000 // characters of a link: an invite is about 100
const MAX_MESSAGE = 16 * 1024 // bytes of a phase B message (a welcome is under 1 KB)
const NAME = TEXT.deviceName.max // a device's name, as the list keeps it
const CODE = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{6}$/ // a device's code (devices.deviceCode)

// blind-pairing's statuses (blind-pairing-core): what the member answers instead of an intro
const CANCELLED = 1 // PAIRING_REJECTED
const USED = 2 // INVITE_USED
const EXPIRED = 3 // INVITE_EXPIRED
const REFUSALS = {
  PAIRING_REJECTED: 'cancelled',
  INVITE_USED: 'used',
  INVITE_EXPIRED: 'expired'
}

// The states that end a link, on either side
const ENDED = ['added', 'declined', 'two', 'expired', 'cancelled', 'used', 'failed', 'done']

// capy://device/<z32 invite> (any case, spaces around it ignored) → the invite, or null
function inviteOf(text) {
  if (typeof text !== 'string' || text.length > MAX_LINK) return null
  const link = text.trim()
  if (link.slice(0, PREFIX.length).toLowerCase() !== PREFIX) return null
  let invite = null
  try {
    invite = z32.decode(link.slice(PREFIX.length).replace(/\/+$/, '').toLowerCase())
    BlindPairing.decodeInvite(invite) // throws on what isn't one
  } catch {
    return null
  }
  return invite
}

function linkOf(invite) {
  return PREFIX + z32.encode(invite)
}

// One line of a name or a platform, as the list keeps them: without the marks and overrides that
// turn a name around, and at most `max` long, cut between code points (limits.cleanName)
function lineOf(text, max) {
  return cutTo(cleanName(String(text || '')), max)
}

// A phase B channel on `mux`: JSON messages of MAX_MESSAGE bytes at most, each handed to
// onmessage, which never throws into Protomux (safety-catch would throw a TypeError on, out of
// reach); onopen(send) once both sides opened it. { channel, send }, or null when Protomux won't
// open one
function channelOn(mux, id, { onopen, onmessage, onclose }) {
  let message = null
  const send = (m) => {
    if (message && !channel.closed) message.send(b4a.from(JSON.stringify(m)))
  }
  const channel = mux.createChannel({ protocol: PROTOCOL, id, onopen: () => onopen(send), onclose })
  if (!channel) return null
  message = channel.addMessage({
    encoding: c.raw,
    onmessage: (raw) => {
      if (raw.byteLength > MAX_MESSAGE) return
      let m = null
      try {
        m = JSON.parse(b4a.toString(raw))
      } catch {
        return
      }
      try {
        onmessage(m)
      } catch (err) {
        logged('device link')(err)
      }
    }
  })
  channel.open()
  return { channel, send }
}

function macOf(secret, handshakeHash) {
  return crypto.hash([NS_MAC, secret, handshakeHash])
}

function channelIdOf(secret) {
  return crypto.hash([NS_CHANNEL, secret])
}

const hex = (buffer) => b4a.toString(buffer, 'hex')
const isHex = (text, bytes) =>
  typeof text === 'string' && text.length === bytes * 2 && /^[0-9a-f]+$/.test(text)

// A side's wait for the other device, watched: a state of `waits` that lasts its
// reachFor sets slow and says so once; any other state, or the next one, starts over
function watch(side, waits) {
  clearTimeout(side._slow)
  side._slow = null
  side.slow = false
  if (!waits.includes(side.state)) return
  side._slow = setTimeout(() => {
    side._slow = null
    side.slow = true
    side.emit('state', side.view())
  }, side.reachFor)
}

// The words device's side: one link, and the device that uses it. Emits 'state' with view() at
// every change: open, taken (phase A answered: a device is connecting), asked (the person decides),
// accepting, adding, then added, declined, two, expired, cancelled or failed (and, 1.0.15, once
// more when 'taken' or 'accepting' turns slow). admit({ device,
// writer, platform }) (the account's) resolves with { key, encryptionKey, lineage } once the new
// device is on its list; secrets() resolves with { identity, pairingSecret } (buffers), what goes
// to it after Accept. name, platform and code: this device's label, for the new device to say
// where to accept it ("Mac · i1hp55", never the name the person gave it here)
class DeviceLink extends EventEmitter {
  constructor(
    blind,
    swarm,
    { name, platform, code = '', admit, secrets, linkFor = LINK_FOR, reachFor = REACH_FOR }
  ) {
    super()
    this.blind = blind
    this.swarm = swarm
    this.name = name
    this.platform = platform
    this.code = code
    this.added = '' // the code of the device it added, from its writer key, once it's in
    this.admit = admit
    this.secrets = secrets
    this.key = crypto.randomBytes(32) // blind-pairing's key: this link's alone
    this.expires = Date.now() + linkFor
    const made = BlindPairing.createInvite(this.key, { expires: this.expires })
    this.invite = made
    this.inviteSecret = crypto.keyPair(made.seed).secretKey // signs the answer's additional data
    this.link = linkOf(made.invite)
    this.secret = crypto.randomBytes(32) // phase B's: only the first device that asks learns it
    this.channelId = channelIdOf(this.secret)
    this.state = 'open'
    this.reachFor = reachFor
    this.slow = false // a wait of WAITS.link that lasted reachFor
    this._slow = null
    this.first = null // the request phase A answered: { box, peer, name, platform }, name its type
    this.deviceKey = null // the new device's key, from its hello
    this.channel = null
    this._send = null
    this._muxes = new Set()
    this._timer = setTimeout(() => this._expire(), linkFor)
    this._onconnection = (socket) => this._pairOn(socket)
    this.swarm.on('connection', this._onconnection)
    for (const socket of this.swarm.connections) this._pairOn(socket)
    this.member = blind.addMember({
      discoveryKey: made.discoveryKey,
      onadd: (request) => this._onadd(request)
    })
  }

  // { state, expires, name, platform, code, slow }: the device that asks, by its type (it has no
  // code until it's in: its writer is made once the person accepts it), then its code once it's
  // added. slow: the device this one waits for in 'taken' or 'accepting' hasn't come in
  // reachFor
  view() {
    const { state, expires, slow } = this
    const asked = this.first ? { name: this.first.name, platform: this.first.platform } : {}
    return { state, expires, ...asked, code: this.added, slow }
  }

  get ended() {
    return ENDED.includes(this.state)
  }

  _set(state) {
    if (this.state === state) return
    this.state = state
    watch(this, WAITS.link)
    this.emit('state', this.view())
  }

  _onadd(request) {
    if (!b4a.equals(request.inviteId, this.invite.id)) return
    let asked = null
    try {
      asked = c.decode(Request, request.open(this.invite.publicKey))
    } catch {
      return // not sealed to this invite, or not a request
    }
    if (asked.box.byteLength !== 32 || asked.peer.byteLength !== 32) return
    // What it is, from the platform it says, never the name it gives itself (a request
    // anyone with the link can write; one from before held the computer's own name)
    asked.platform = platformOf(asked.platform)
    asked.name = typeOf(asked.platform)
    // The same request again (blind-pairing sends it over the DHT and over a connection): the
    // same answer
    if (this.first && b4a.equals(this.first.box, asked.box)) {
      if (!this.ended || this.state === 'two') this._intro(request, asked)
      else request.deny({ status: this._status() })
      return
    }
    if (this.ended) return request.deny({ status: this._status() })
    if (Date.now() >= this.expires) {
      this._expire()
      return request.deny({ status: EXPIRED })
    }
    if (this.first) {
      // A second device while the first one waits: both refused (the maintainer's rule), so a
      // copied link can't slip in beside yours. After Accept it only hears "already used"
      if (['accepting', 'adding'].includes(this.state)) return request.deny({ status: USED })
      this._seal(request, asked, { kind: 'two' })
      this._tell({ t: 'refuse', why: 'two' })
      this._end('two')
      return
    }
    this.first = asked
    this._intro(request, asked)
    this._set('taken')
  }

  // What a request on a link that ended hears: cancelled, expired, or used
  _status() {
    if (this.state === 'cancelled') return CANCELLED
    if (this.state === 'expired') return EXPIRED
    return USED
  }

  _intro(request, asked) {
    if (this.state === 'two') return this._seal(request, asked, { kind: 'two' })
    this._seal(request, asked, {
      kind: 'intro',
      peer: hex(this.swarm.keyPair.publicKey),
      secret: hex(this.secret),
      name: this.name,
      platform: this.platform,
      code: this.code
    })
  }

  // The answer, sealed to the request's one-time box: only the device that asked opens it
  _seal(request, asked, message) {
    const data = crypto.encrypt(b4a.from(JSON.stringify(message)), asked.box)
    request.confirm({
      key: this.key, // what blind-pairing checks against the invite's topic
      additional: { data, signature: crypto.sign(data, this.inviteSecret) }
    })
  }

  // Phase B: the new device opens the channel; this side pairs it on every connection while the
  // link lives, and takes it only from the swarm key phase A named
  _pairOn(socket) {
    const mux = Protomux.from(socket)
    if (this._muxes.has(mux)) return
    this._muxes.add(mux)
    mux.pair({ protocol: PROTOCOL, id: this.channelId }, () => this._open(socket, mux))
    socket.once('close', () => this._muxes.delete(mux))
  }

  _open(socket, mux) {
    if (!this.first || !b4a.equals(socket.remotePublicKey, this.first.peer)) return
    if (this.channel && !this.channel.closed) return
    let opened = null
    opened = channelOn(mux, this.channelId, {
      // A device that comes back after the link ended hears why
      onopen: (send) => {
        if (this.ended) send({ t: 'refuse', why: this.state })
      },
      onmessage: (m) => this._onmessage(m, socket).catch(logged('device link')),
      onclose: () => {
        if (this.channel === opened?.channel) this.channel = null
      }
    })
    if (!opened) return
    this.channel = opened.channel
    this._send = opened.send
  }

  _tell(message) {
    if (this.channel && !this.channel.closed) this._send(message)
  }

  async _onmessage(m, socket) {
    if (!m || typeof m !== 'object' || this.ended) return
    if (m.t === 'hello' && this.state === 'taken') {
      if (!isHex(m.mac, 32) || !isHex(m.device, 32)) return
      if (!b4a.equals(b4a.from(m.mac, 'hex'), macOf(this.secret, socket.handshakeHash))) return
      this.deviceKey = b4a.from(m.device, 'hex')
      this._tell({ t: 'asked' })
      this._set('asked') // the person decides: Accept or Decline
      return
    }
    if (m.t === 'hello' && this.state === 'asked') return this._tell({ t: 'asked' })
    if (m.t === 'writer' && this.state === 'accepting') {
      if (!isHex(m.key, 32)) return
      this._set('adding')
      try {
        const writer = b4a.from(m.key, 'hex')
        const added = await this.admit({
          device: this.deviceKey,
          writer,
          platform: this.first.platform
        })
        this.added = deviceCode(writer)
        this._tell({
          t: 'welcome',
          account: hex(added.key),
          encryptionKey: hex(added.encryptionKey),
          lineage: hex(added.lineage)
        })
        this._end('added')
      } catch (err) {
        this._tell({ t: 'refuse', why: 'failed' })
        this._end('failed')
        throw err
      }
    }
  }

  // The person's answer on this device
  accept() {
    if (this.state !== 'asked') throw new Error('No device is waiting to be added')
    if (Date.now() >= this.expires) {
      this._expire()
      throw new Error('This link has expired')
    }
    this._set('accepting')
    const { identity, pairingSecret } = this.secrets()
    this._tell({ t: 'accept', identity: hex(identity), secret: hex(pairingSecret) })
  }

  decline() {
    if (this.ended) return
    this._tell({ t: 'refuse', why: 'declined' })
    this._end('declined')
  }

  cancel() {
    if (this.ended) return
    this._tell({ t: 'refuse', why: 'cancelled' })
    this._end('cancelled')
  }

  _expire() {
    if (this.ended) return
    this._tell({ t: 'refuse', why: 'expired' })
    this._end('expired')
  }

  // The link ends: nothing more goes over it. Its member stays until the link's time is up, so a
  // late request still hears why (cancelled, expired or used), then goes
  _end(state) {
    this._set(state)
    clearTimeout(this._timer)
    const left = Math.max(0, this.expires - Date.now())
    this._timer = setTimeout(() => this.close().catch(logged('device link')), left)
    // The channel closes once its last word is out
    const channel = this.channel
    if (channel) setTimeout(() => channel.close(), 1000)
  }

  async close() {
    clearTimeout(this._timer)
    clearTimeout(this._slow)
    this.swarm.removeListener('connection', this._onconnection)
    for (const mux of this._muxes) mux.unpair({ protocol: PROTOCOL, id: this.channelId })
    this._muxes.clear()
    if (this.channel && !this.channel.closed) this.channel.close()
    if (!this.ended) this._set('cancelled')
    await this.member.close()
  }
}

// The new device's side: it asks with a link and waits. Emits 'state' with view() at every
// change (and once more when 'asking' or 'joining' turns slow), and 'accepted' ({ identity, pairingSecret }) once the person accepted it on the other
// device: the session answers with writer(key), this device's writer in the account it will open.
// Then 'done' ({ identity, publicKey, secretKey, lineage, pairingSecret, account, encryptionKey,
// by }) once it's in. it says what it is by its type alone ("Mac", from its platform):
// never a name, and it has no code yet (its writer in the account is made after Accept)
class LinkRequest extends EventEmitter {
  constructor(blind, swarm, link, { platform, reachFor = REACH_FOR }) {
    super()
    this.blind = blind
    this.swarm = swarm
    this.invite = inviteOf(link)
    if (!this.invite) throw new Error('That isn’t a device link')
    this.reachFor = reachFor
    this.box = crypto.encryptionKeyPair() // only this request's answer opens with it
    this.device = crypto.keyPair() // this device's own key, which the words device attests
    const kind = platformOf(platform)
    this.fields = { name: typeOf(kind), platform: kind }
    this.code = '' // this device's code, from its writer in the account, once it has one
    this.state = 'asking'
    this.slow = false // a wait of WAITS.request that lasted reachFor
    this._slow = null
    this.other = null // the device that keeps the words: { name, platform, code }, from its answer
    this.identity = null
    this.pairingSecret = null
    this.candidate = null
    this.channel = null
    this._send = null
    this._intro = null // { peer, secret }
    this._reach = null
    this._onconnection = (socket) => this._connected(socket)
    const { expires } = BlindPairing.decodeInvite(this.invite)
    this.expires = expires || 0
    this._timer = null // the link's end, which the invite says: nothing more comes after it
  }

  // { state, expires, device: what this device says it is ({ name, platform, code }, its code
  // once it has a writer), other: the device that keeps the words, once it answered ({ name,
  // platform, code }), slow: nothing came in reachFor while 'asking' or 'joining' }
  view() {
    const other = this.other ? { ...this.other } : null
    const device = { ...this.fields, code: this.code }
    return { state: this.state, expires: this.expires, device, other, slow: this.slow }
  }

  get ended() {
    return ENDED.includes(this.state)
  }

  _set(state) {
    if (this.state === state) return
    this.state = state
    watch(this, WAITS.request)
    this.emit('state', this.view())
  }

  start() {
    // A link past its time asks nothing: the invite says when it ends
    if (this.expires && this.expires <= Date.now()) {
      this._set('expired')
      return
    }
    this.swarm.listen().catch(logged('device link')) // the words device may connect back
    if (this.expires) {
      this._timer = setTimeout(() => {
        if (!this.ended && this.state !== 'joining') this._end('expired')
      }, this.expires - Date.now())
    }
    const request = { box: this.box.publicKey, peer: this.swarm.keyPair.publicKey }
    Object.assign(request, this.fields, { at: Date.now() })
    this.candidate = this.blind.addCandidate({
      invite: this.invite,
      userData: c.encode(Request, request),
      onadd: (result) => this._answered(result)
    })
    // A refusal: the link was cancelled, used or ran out. One that doesn't even open isn't one
    this.candidate.request.on('rejected', (err) => {
      const state = REFUSALS[err?.code]
      if (!state) return
      this._end(state)
    })
    watch(this, WAITS.request)
    this.emit('state', this.view())
  }

  _answered({ data }) {
    let answer = null
    try {
      answer = JSON.parse(b4a.toString(crypto.decrypt(data, this.box)))
    } catch {
      return // not sealed to this request's box
    }
    if (this.ended || this._intro) return
    if (answer?.kind === 'two') return this._end('two')
    if (answer?.kind !== 'intro' || !isHex(answer.peer, 32) || !isHex(answer.secret, 32)) return
    // Its label, as the list will show it ("Mac · i1hp55"), from its platform and code;
    // the name an answer gives only when it has no code (a words device from before)
    const platform = platformOf(answer.platform)
    const code = typeof answer.code === 'string' && CODE.test(answer.code) ? answer.code : ''
    this.other = {
      name: code ? deviceLabel({ code, platform }) : lineOf(answer.name, NAME) || 'Unnamed device',
      platform,
      code
    }
    this._intro = { peer: b4a.from(answer.peer, 'hex'), secret: b4a.from(answer.secret, 'hex') }
    this._connect()
  }

  // Phase B: a direct connection to the device that answered, and the channel on it
  _connect() {
    this._set('connecting')
    this.swarm.on('connection', this._onconnection)
    for (const socket of this.swarm.connections) this._connected(socket)
    this.swarm.joinPeer(this._intro.peer)
    clearTimeout(this._reach)
    this._reach = setTimeout(() => {
      if (this.state === 'connecting') this._set('cantreach')
    }, this.reachFor)
  }

  // Try again (can't reach): phase B anew, while the link lives
  retry() {
    if (this.state !== 'cantreach' || !this._intro) throw new Error('Nothing to try again')
    if (this.expires && this.expires <= Date.now()) return this._end('expired')
    this.swarm.leavePeer(this._intro.peer)
    this.swarm.removeListener('connection', this._onconnection)
    this._connect()
  }

  _connected(socket) {
    if (!this._intro || this.ended || !b4a.equals(socket.remotePublicKey, this._intro.peer)) return
    if (this.channel && !this.channel.closed) return
    const { secret } = this._intro
    let opened = null
    opened = channelOn(Protomux.from(socket), channelIdOf(secret), {
      // Who this device is: the one phase A answered (only it has the secret), on this connection
      onopen: (send) => {
        send({
          t: 'hello',
          mac: hex(macOf(secret, socket.handshakeHash)),
          device: hex(this.device.publicKey)
        })
      },
      onmessage: (m) => this._onmessage(m),
      onclose: () => {
        if (this.channel === opened?.channel) this.channel = null
      }
    })
    if (!opened) return
    this.channel = opened.channel
    this._send = opened.send
  }

  _onmessage(m) {
    if (!m || typeof m !== 'object' || this.ended) return
    if (m.t === 'asked') {
      clearTimeout(this._reach)
      if (['connecting', 'cantreach'].includes(this.state)) this._set('asked')
      return
    }
    if (m.t === 'refuse') {
      const why = ['declined', 'two', 'expired', 'cancelled', 'used'].includes(m.why)
        ? m.why
        : 'failed'
      return this._end(why)
    }
    if (m.t === 'accept' && this.state === 'asked') {
      if (!isHex(m.identity, 32) || !isHex(m.secret, 32)) return
      this.identity = b4a.from(m.identity, 'hex')
      this.pairingSecret = b4a.from(m.secret, 'hex')
      this._set('accepted')
      this.emit('accepted', { identity: this.identity, pairingSecret: this.pairingSecret })
      return
    }
    if (m.t === 'welcome' && this.state === 'joining') {
      if (!isHex(m.account, 32) || !isHex(m.encryptionKey, 32)) return this._end('failed')
      if (typeof m.lineage !== 'string' || m.lineage.length > MAX_MESSAGE) {
        return this._end('failed')
      }
      const lineage = /^[0-9a-f]+$/.test(m.lineage) ? b4a.from(m.lineage, 'hex') : null
      // The proof must attest this device's own key for the identity it was told
      if (!lineage || !verifyDevice(lineage, this.identity, this.device.publicKey)) {
        return this._end('failed')
      }
      this._set('done')
      this.emit('done', {
        identity: this.identity,
        publicKey: this.device.publicKey,
        secretKey: this.device.secretKey,
        lineage,
        pairingSecret: this.pairingSecret,
        account: b4a.from(m.account, 'hex'),
        encryptionKey: b4a.from(m.encryptionKey, 'hex'),
        by: this.other.name
      })
      this.close().catch(logged('device link'))
    }
  }

  // This device's writer in the account it will open, once it knows the identity
  writer(key) {
    if (this.state !== 'accepted') return
    this.code = deviceCode(key)
    this._set('joining')
    this._send?.({ t: 'writer', key: hex(key) })
  }

  _end(state) {
    this._set(state)
    this.close().catch(logged('device link'))
  }

  // Cancel, or the end: the ask leaves the DHT and the connection's channel closes
  async close() {
    clearTimeout(this._reach)
    clearTimeout(this._timer)
    clearTimeout(this._slow)
    if (!this.ended) this._set('cancelled')
    this.swarm.removeListener('connection', this._onconnection)
    if (this._intro) this.swarm.leavePeer(this._intro.peer)
    if (this.channel && !this.channel.closed) this.channel.close()
    await this.candidate?.close()
  }
}

module.exports = {
  DeviceLink,
  LinkRequest,
  inviteOf,
  linkOf,
  macOf,
  channelIdOf,
  LINK_FOR,
  REACH_FOR,
  PREFIX
}
