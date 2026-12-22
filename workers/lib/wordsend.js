const { EventEmitter } = require('events')
const { performance } = require('perf_hooks')
const Protomux = require('protomux')
const IdentityKey = require('keet-identity-key')
const crypto = require('hypercore-crypto')
const c = require('compact-encoding')
const b4a = require('b4a')
const logged = require('./logged')

const PROTOCOL = 'capy/words'
const [NS_CHANNEL, NS_MAC] = crypto.namespace('capy/words', 2)
const SEND_FOR = 10 * 60 * 1000
const REACH_FOR = 60 * 1000
const KEPT_FOR = 60 * 1000
const OPEN_EVERY = 3000
const MAX_PROOF = 4096
const MAX_MESSAGE = 4 * MAX_PROOF
const SEND_ENDED = ['sent', 'declined', 'expired', 'cancelled', 'failed']
const OFFER_ENDED = ['taken', 'declined', 'expired', 'cancelled', 'failed']
const REFUSALS = ['declined', 'expired', 'cancelled', 'failed']

const hex = (buffer) => b4a.toString(buffer, 'hex')
const isHex = (text, bytes) =>
  typeof text === 'string' && text.length === bytes * 2 && /^[0-9a-f]+$/.test(text)
const proofOf = (text) =>
  typeof text === 'string' && text.length <= MAX_PROOF * 2 && isHex(text, text.length / 2)
    ? b4a.from(text, 'hex')
    : null

// one id per connection, so no peer sees one id for the identity across connections
function channelIdOf(pairingSecret, handshakeHash) {
  return crypto.hash([NS_CHANNEL, pairingSecret, handshakeHash])
}

// each side's own key is in its mac, so a peer can't pass by echoing the other's hello back
function macOf(pairingSecret, handshakeHash, publicKey) {
  return crypto.hash([NS_MAC, pairingSecret, handshakeHash, publicKey])
}

function hello(secret, socket) {
  return { t: 'hello', mac: hex(macOf(secret, socket.handshakeHash, socket.publicKey)) }
}

function knows(m, secret, socket) {
  if (m.t !== 'hello' || !isHex(m.mac, 32)) return false
  const mac = macOf(secret, socket.handshakeHash, socket.remotePublicKey)
  return b4a.equals(b4a.from(m.mac, 'hex'), mac)
}

function deviceOf(proof, data) {
  try {
    return IdentityKey.verify(proof, data === null ? null : b4a.from(data))?.devicePublicKey || null
  } catch {
    return null
  }
}

// compares device keys only: the caller checks the identity and its revocations (signedIn)
function sameDevice(proof, data, lineage) {
  const signer = deviceOf(proof, data)
  const device = deviceOf(lineage, null)
  return signer !== null && device !== null && b4a.equals(signer, device)
}

function later(fn) {
  setTimeout(fn, 1000).unref?.()
}

function channelOn(socket, id, { onopen, onmessage, onclose }) {
  let message = null
  let channel = null
  const send = (m) => {
    if (message && !channel.closed) message.send(b4a.from(JSON.stringify(m)))
  }
  channel = Protomux.from(socket).createChannel({
    protocol: PROTOCOL,
    id,
    onopen: () => onopen(send),
    onclose
  })
  if (!channel) return null
  message = channel.addMessage({
    encoding: c.raw,
    onmessage: (raw) => {
      if (raw.byteLength > MAX_MESSAGE) return
      let m = null
      // a JSON.parse error quotes what it read, which can be the words
      try {
        m = JSON.parse(b4a.toString(raw))
      } catch {
        return
      }
      if (!m || typeof m !== 'object') return
      Promise.resolve()
        .then(() => onmessage(m))
        .catch(logged('words'))
    }
  })
  channel.open()
  return { channel, send, known: false, pending: null }
}

class WordsSend extends EventEmitter {
  constructor(
    swarm,
    {
      secret,
      to,
      from,
      label,
      offer,
      check,
      words,
      sendFor = SEND_FOR,
      reachFor = REACH_FOR,
      keptFor = KEPT_FOR,
      openEvery = OPEN_EVERY
    }
  ) {
    super()
    this.swarm = swarm
    this.secret = secret
    this.to = to
    this.from = from
    this.label = label
    this.offer = offer
    this.check = check
    this.words = words
    this.keptFor = keptFor
    this.nonce = crypto.randomBytes(32)
    this.expires = Date.now() + sendFor
    this._deadline = performance.now() + sendFor
    this.state = 'waiting'
    this.slow = false
    this._chosen = null
    this._checking = false
    this._kept = null
    this._channels = new Map()
    this._timer = setTimeout(() => this._stop('expired'), sendFor)
    this._slow = setTimeout(() => {
      if (this.state !== 'waiting') return
      this.slow = true
      this._emit()
    }, reachFor)
    this._onconnection = (socket) => this._open(socket)
    this.swarm.on('connection', this._onconnection)
    for (const socket of this.swarm.connections) this._open(socket)
    // the other device pairs this channel only once its account is open, refusing an open before
    this._again = setInterval(() => {
      if (this.state !== 'waiting' && this.state !== 'asked') return
      for (const socket of this.swarm.connections) this._open(socket)
    }, openEvery)
  }

  view() {
    const { state, expires, slow, label } = this
    return { state, device: hex(this.to), ...label, expires, slow }
  }

  get ended() {
    return SEND_ENDED.includes(this.state)
  }

  _emit() {
    this.emit('state', this.view())
  }

  _set(state) {
    if (this.state === state) return
    this.state = state
    if (state !== 'waiting') this.slow = false
    this._emit()
  }

  _open(socket) {
    if (this.ended || this._channels.get(socket)?.channel.closed === false) return
    const opened = channelOn(socket, channelIdOf(this.secret, socket.handshakeHash), {
      onopen: (send) => send(hello(this.secret, socket)),
      onmessage: (m) => this._onmessage(m, socket, opened),
      onclose: () => {
        if (this._channels.get(socket) === opened) this._channels.delete(socket)
        if (this._chosen !== opened || this.state !== 'sending') return
        this._kept = setTimeout(() => this._end('failed'), this.keptFor)
      }
    })
    if (opened) this._channels.set(socket, opened)
  }

  _refuse(opened, why) {
    opened.send({ t: 'refuse', nonce: hex(this.nonce), why })
  }

  async _onmessage(m, socket, opened) {
    if (this.ended) return
    if (!opened.known) {
      if (!knows(m, this.secret, socket)) return opened.channel.close()
      opened.known = true
      opened.send({
        t: 'offer',
        nonce: hex(this.nonce),
        to: hex(this.to),
        from: hex(this.from),
        left: Math.max(0, Math.round(this._deadline - performance.now())),
        proof: hex(this.offer(socket.handshakeHash, this.nonce))
      })
      return
    }
    if (m.nonce !== hex(this.nonce)) return
    const open = this.state === 'waiting' || this.state === 'asked'
    if (m.t === 'seen' && this.state === 'waiting') return this._set('asked')
    if (m.t === 'refuse' && open) return this._end(m.why === 'declined' ? 'declined' : 'failed')
    if (m.t === 'ready' && open && !this._checking) return await this._ready(m, socket, opened)
    if (m.t === 'refuse' && this.state === 'sending' && this._chosen === opened) {
      return this._end('failed')
    }
    if (m.t === 'kept' && this.state === 'sending' && this._chosen === opened) this._end('sent')
  }

  async _ready(m, socket, opened) {
    this._checking = true
    let words = null
    try {
      const proof = proofOf(m.proof)
      if (!proof || !(await this.check(socket.handshakeHash, this.nonce, proof))) {
        console.error('words: the ready was not signed by the device they were for')
        this._refuse(opened, 'failed')
        return this._end('failed')
      }
      if (this.ended) return
      this._chosen = opened
      clearTimeout(this._timer)
      // a device that keeps the channel open but never answers ends the send, not leaves it sending
      this._timer = setTimeout(() => this._stop('failed'), this.keptFor)
      this._set('sending')
      words = await this.words()
    } catch (err) {
      this._refuse(opened, 'failed')
      this._end('failed')
      throw err
    } finally {
      this._checking = false
    }
    if (this.ended) return
    if (opened.channel.closed) return this._end('failed')
    opened.send({ t: 'words', nonce: hex(this.nonce), words: words.join(' ') })
  }

  kept() {
    if (this.state === 'sending') this._end('sent')
  }

  cancel() {
    this._stop('cancelled')
  }

  _stop(state) {
    if (this.ended) return
    for (const opened of this._channels.values()) {
      if (opened.known) this._refuse(opened, state)
    }
    this._end(state)
  }

  _end(state) {
    if (this.ended) return
    this._set(state)
    clearTimeout(this._timer)
    clearTimeout(this._slow)
    clearTimeout(this._kept)
    clearInterval(this._again)
    this.swarm.removeListener('connection', this._onconnection)
    const channels = [...this._channels.values()]
    this._channels.clear()
    this._chosen = null
    later(() => {
      for (const { channel } of channels) if (!channel.closed) channel.close()
    })
  }

  close() {
    this.cancel()
  }
}

class WordsIn extends EventEmitter {
  constructor(swarm, { secret, me, checkOffer, ready, take }) {
    super()
    this.swarm = swarm
    this.secret = secret
    this.me = me
    this.checkOffer = checkOffer
    this.ready = ready
    this.take = take
    this.state = 'none'
    this.from = null
    this.expires = 0
    this._offer = null
    this._timer = null
    this._keeping = false
    this._muxes = new Map()
    this._done = new Set()
    this._closed = false
    this._onconnection = (socket) => this._pairOn(socket)
    this.swarm.on('connection', this._onconnection)
    for (const socket of this.swarm.connections) this._pairOn(socket)
  }

  view() {
    const { state, from, expires } = this
    return { state, id: this._offer ? this._offer.nonce.slice(0, 16) : null, from, expires }
  }

  _set(state) {
    this.state = state
    this.emit('state', this.view())
  }

  get _busy() {
    return this.state === 'taking' || this.state === 'taken'
  }

  _pairOn(socket) {
    const mux = Protomux.from(socket)
    if (this._muxes.has(mux)) return
    const id = channelIdOf(this.secret, socket.handshakeHash)
    this._muxes.set(mux, id)
    mux.pair({ protocol: PROTOCOL, id }, () => this._open(socket, id))
    socket.once('close', () => this._muxes.delete(mux))
  }

  _open(socket, id) {
    if (this._closed) return
    const opened = channelOn(socket, id, {
      onopen: (send) => send(hello(this.secret, socket)),
      onmessage: (m) => this._onmessage(m, socket, opened),
      onclose: () => {
        if (this._offer?.opened !== opened || this._keeping) return
        if (this.state === 'taking') this._end('failed')
      }
    })
  }

  async _onmessage(m, socket, opened) {
    if (this._closed) return
    if (!opened.known) {
      if (!knows(m, this.secret, socket)) return opened.channel.close()
      opened.known = true
      return
    }
    if (m.t === 'offer') return await this._offered(m, socket, opened)
    if (m.t === 'refuse' && opened.pending === m.nonce) return this._done.add(m.nonce)
    const current = this._offer
    if (!current || current.opened !== opened || m.nonce !== current.nonce) return
    if (m.t === 'refuse' && ['offered', 'taking'].includes(this.state) && !this._keeping) {
      return this._end(REFUSALS.includes(m.why) ? m.why : 'failed')
    }
    if (m.t === 'words' && this.state === 'taking' && !this._keeping) {
      await this._keep(m, current)
    }
  }

  async _offered(m, socket, opened) {
    if (!isHex(m.nonce, 32) || !isHex(m.to, 32) || !isHex(m.from, 32)) return
    if (!b4a.equals(b4a.from(m.to, 'hex'), this.me) || this._busy) return
    if (this._done.has(m.nonce)) return opened.send({ t: 'refuse', nonce: m.nonce, why: 'failed' })
    const proof = proofOf(m.proof)
    const left = Number.isSafeInteger(m.left) ? Math.min(m.left, SEND_FOR) : 0
    if (!proof || left <= 0) return
    const offer = { nonce: b4a.from(m.nonce, 'hex'), to: this.me, from: b4a.from(m.from, 'hex') }
    opened.pending = m.nonce
    const from = await this.checkOffer(socket.handshakeHash, { ...offer, proof })
    opened.pending = null
    if (this._closed || this._busy || this._done.has(m.nonce)) return
    // the sender offers again on a new channel, once this device's view has caught up
    if (!from) return opened.channel.close()
    const current = this._offer
    const same = current?.nonce === m.nonce && this.state === 'offered'
    if (same && !current.opened.channel.closed) return
    if (!same) {
      if (current && this.state === 'offered') {
        current.opened.send({ t: 'refuse', nonce: current.nonce, why: 'cancelled' })
        this._done.add(current.nonce)
      }
      clearTimeout(this._timer)
      this._timer = setTimeout(() => this._end('expired'), left)
      this.expires = Date.now() + left
    }
    this._offer = { nonce: m.nonce, opened, hash: socket.handshakeHash }
    this.from = from
    opened.send({ t: 'seen', nonce: m.nonce })
    if (!same) this._set('offered')
  }

  // once kept here the words are what this device signs in with, whatever the channel does next
  async _keep(m, current) {
    const words = typeof m.words === 'string' ? m.words.split(' ') : []
    this._keeping = true
    clearTimeout(this._timer)
    try {
      await this.take(words)
    } catch (err) {
      this._keeping = false
      current.opened.send({ t: 'refuse', nonce: current.nonce, why: 'failed' })
      this._end('failed')
      throw err
    }
    this._keeping = false
    current.opened.send({ t: 'kept', nonce: current.nonce })
    this._end('taken')
    this.emit('taken', words)
  }

  accept(id = null) {
    if (this.state !== 'offered') throw new Error('No words are waiting for this device')
    const { opened, nonce, hash } = this._offer
    if (id !== null && id !== nonce.slice(0, 16)) {
      throw new Error('Another offer came in. Check who sends it and accept again.')
    }
    if (opened.channel.closed) throw new Error('The other device went away. Ask it to send again.')
    clearTimeout(this._timer)
    this._set('taking')
    opened.send({ t: 'ready', nonce, proof: hex(this.ready(hash, b4a.from(nonce, 'hex'))) })
  }

  decline() {
    if (this.state !== 'offered') return
    const { opened, nonce } = this._offer
    opened.send({ t: 'refuse', nonce, why: 'declined' })
    this._end('declined')
  }

  _end(state) {
    clearTimeout(this._timer)
    this._timer = null
    if (OFFER_ENDED.includes(this.state)) return
    const opened = this._offer?.opened
    if (this._offer) this._done.add(this._offer.nonce)
    this._offer = null
    this._set(state)
    if (opened) later(() => !opened.channel.closed && opened.channel.close())
  }

  close() {
    this._closed = true
    clearTimeout(this._timer)
    this.swarm.removeListener('connection', this._onconnection)
    for (const [mux, id] of this._muxes) mux.unpair({ protocol: PROTOCOL, id })
    this._muxes.clear()
    if (this._offer && !this._offer.opened.channel.closed) this._offer.opened.channel.close()
    this._offer = null
  }
}

module.exports = {
  WordsSend,
  WordsIn,
  channelIdOf,
  macOf,
  sameDevice,
  SEND_FOR,
  REACH_FOR,
  PROTOCOL
}
