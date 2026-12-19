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

// blind-pairing enforces no expiry or single use, so the member does

const LINK_FOR = 10 * 60 * 1000
const REACH_FOR = 60 * 1000
const WAITS = {
  link: ['taken', 'accepting'],
  request: ['asking', 'joining']
}
const PREFIX = 'capy://device/'
const PROTOCOL = 'capy/device-link'
const [NS_CHANNEL, NS_MAC] = crypto.namespace('capy/device-link', 2)
const Request = getEncoding('@capy/link-request')
const MAX_LINK = 1000
const MAX_MESSAGE = 16 * 1024
const NAME = TEXT.deviceName.max
const CODE = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{6}$/

const CANCELLED = 1
const USED = 2
const EXPIRED = 3
const REFUSALS = {
  PAIRING_REJECTED: 'cancelled',
  INVITE_USED: 'used',
  INVITE_EXPIRED: 'expired'
}

const ENDED = ['added', 'declined', 'two', 'expired', 'cancelled', 'used', 'failed', 'done']

function inviteOf(text) {
  if (typeof text !== 'string' || text.length > MAX_LINK) return null
  const link = text.trim()
  if (link.slice(0, PREFIX.length).toLowerCase() !== PREFIX) return null
  let invite = null
  try {
    invite = z32.decode(link.slice(PREFIX.length).replace(/\/+$/, '').toLowerCase())
    BlindPairing.decodeInvite(invite)
  } catch {
    return null
  }
  return invite
}

function linkOf(invite) {
  return PREFIX + z32.encode(invite)
}

function lineOf(text, max) {
  return cutTo(cleanName(String(text || '')), max)
}

// onmessage never throws into Protomux: safety-catch would rethrow a TypeError out of reach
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
    this.added = ''
    this.admit = admit
    this.secrets = secrets
    this.key = crypto.randomBytes(32)
    this.expires = Date.now() + linkFor
    const made = BlindPairing.createInvite(this.key, { expires: this.expires })
    this.invite = made
    this.inviteSecret = crypto.keyPair(made.seed).secretKey
    this.link = linkOf(made.invite)
    this.secret = crypto.randomBytes(32)
    this.channelId = channelIdOf(this.secret)
    this.state = 'open'
    this.reachFor = reachFor
    this.slow = false
    this._slow = null
    this.first = null
    this.deviceKey = null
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
      return
    }
    if (asked.box.byteLength !== 32 || asked.peer.byteLength !== 32) return
    asked.platform = platformOf(asked.platform)
    asked.name = typeOf(asked.platform)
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
      // refuse both when a second device asks, so a copied link can't slip in beside yours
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

  _seal(request, asked, message) {
    const data = crypto.encrypt(b4a.from(JSON.stringify(message)), asked.box)
    request.confirm({
      key: this.key,
      additional: { data, signature: crypto.sign(data, this.inviteSecret) }
    })
  }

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
      this._set('asked')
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

  _end(state) {
    this._set(state)
    clearTimeout(this._timer)
    const left = Math.max(0, this.expires - Date.now())
    this._timer = setTimeout(() => this.close().catch(logged('device link')), left)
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

class LinkRequest extends EventEmitter {
  constructor(blind, swarm, link, { platform, reachFor = REACH_FOR }) {
    super()
    this.blind = blind
    this.swarm = swarm
    this.invite = inviteOf(link)
    if (!this.invite) throw new Error('That isn’t a device link')
    this.reachFor = reachFor
    this.box = crypto.encryptionKeyPair()
    this.device = crypto.keyPair()
    const kind = platformOf(platform)
    this.fields = { name: typeOf(kind), platform: kind }
    this.code = ''
    this.state = 'asking'
    this.slow = false
    this._slow = null
    this.other = null
    this.identity = null
    this.pairingSecret = null
    this.candidate = null
    this.channel = null
    this._send = null
    this._intro = null
    this._reach = null
    this._onconnection = (socket) => this._connected(socket)
    const { expires } = BlindPairing.decodeInvite(this.invite)
    this.expires = expires || 0
    this._timer = null
  }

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
    if (this.expires && this.expires <= Date.now()) {
      this._set('expired')
      return
    }
    this.swarm.listen().catch(logged('device link'))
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
      return
    }
    if (this.ended || this._intro) return
    if (answer?.kind === 'two') return this._end('two')
    if (answer?.kind !== 'intro' || !isHex(answer.peer, 32) || !isHex(answer.secret, 32)) return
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
