const Protomux = require('protomux')
const crypto = require('hypercore-crypto')
const c = require('compact-encoding')
const b4a = require('b4a')
const { normalizeNameplate } = require('./spake2')

const PROTOCOL = 'capy/watch-link'
const [NS_TOPIC] = crypto.namespace('capy/watch-link', 1)
const REACH_FOR = 60 * 1000
const LOOK_EVERY = 3000
const MAX_BODY = 16 * 1024
const MAX_MESSAGES = 32
const claims = new WeakMap()

const encoding = {
  preencode(state, m) {
    c.string.preencode(state, m.kind)
    c.buffer.preencode(state, m.body)
  },
  encode(state, m) {
    c.string.encode(state, m.kind)
    c.buffer.encode(state, m.body)
  },
  decode(state) {
    return { kind: c.string.decode(state), body: c.buffer.decode(state) }
  }
}

class MailboxError extends Error {
  constructor(status, code, { state = null } = {}) {
    super(code)
    this.status = status
    this.code = code
    this.state = state
  }
}

function topicOf(nameplate) {
  return crypto.hash([NS_TOPIC, b4a.from(normalizeNameplate(nameplate))])
}

class LinkChannel {
  constructor(
    swarm,
    { reachFor = REACH_FOR, lookEvery = LOOK_EVERY, maxMessages = MAX_MESSAGES } = {}
  ) {
    this.swarm = swarm
    this.reachFor = reachFor
    this.lookEvery = lookEvery
    this.maxMessages = maxMessages
    this.topic = null
    this.channel = null
    this.ended = null
    this.received = []
    this.sent = 0
    this._message = null
    this._opened = null
    this._waiting = null
    this._reach = null
    this._looking = null
    this._onconnection = null
    this._discovery = null
  }

  async claim(nameplate) {
    this._start(nameplate, { server: true, client: false }, (socket) => {
      Protomux.from(socket).pair({ protocol: PROTOCOL, id: this.topic }, () => this._open(socket))
    })
    if (!claims.has(this.swarm)) claims.set(this.swarm, new Map())
    claims.get(this.swarm).set(b4a.toString(this.topic, 'hex'), this)
    this._reach = setTimeout(() => {
      this._opened.reject(new MailboxError(404, 'no-mailbox'))
    }, this.reachFor)
    await this._opened.promise
    return {}
  }

  async dial(nameplate) {
    const discovery = this._start(nameplate, { server: false, client: true }, (socket) => {
      this._open(socket)
    })
    this._looking = setInterval(() => discovery.refresh().catch(noop), this.lookEvery)
    await this._opened.promise
    return {}
  }

  _start(nameplate, opts, onconnection) {
    this.topic = topicOf(nameplate)
    this._opened = deferred()
    this._opened.promise.then(
      () => this._stopWaiting(),
      () => this._stopWaiting()
    )
    this._onconnection = onconnection
    this.swarm.on('connection', onconnection)
    for (const socket of this.swarm.connections) onconnection(socket)
    this._discovery = this.swarm.join(this.topic, opts)
    return this._discovery
  }

  _stopWaiting() {
    clearTimeout(this._reach)
    clearInterval(this._looking)
  }

  _open(socket) {
    if (this.channel || this.ended) return
    const channel = Protomux.from(socket).createChannel({
      protocol: PROTOCOL,
      id: this.topic,
      onopen: () => {
        if (this.channel || this.ended) return channel.close()
        this.channel = channel
        this._message = message
        this._opened.resolve()
      },
      onclose: () => {
        if (this.channel === channel) this._gone('closed')
      }
    })
    if (!channel) return
    const message = channel.addMessage({
      encoding,
      onmessage: (m) => {
        if (this.channel === channel) this._onmessage(m)
      }
    })
    channel.open()
  }

  _onmessage({ kind, body }) {
    if (this.ended) return
    if (body.byteLength > MAX_BODY || this.received.length === this.maxMessages) {
      return this._gone('closed')
    }
    if (kind === 'burn' || kind === 'done') return this._gone(kind === 'burn' ? 'burnt' : 'done')
    this.received.push({ n: this.received.length + 1, kind, body })
    this._wake()
  }

  _gone(why) {
    if (this.ended) return
    this.ended = why
    this.channel?.close()
    this._opened?.reject(this._error())
    this._wake()
  }

  _wake() {
    const waiting = this._waiting
    this._waiting = null
    if (waiting) waiting.resolve()
  }

  post(kind, body = b4a.alloc(0)) {
    const last = kind === 'burn' || kind === 'done'
    if (this.ended && last) return Promise.resolve({ n: this.sent })
    if (this.ended || !this.channel) return Promise.reject(this._error())
    this._message.send({ kind, body })
    this.sent++
    if (last) {
      this.ended = kind === 'burn' ? 'burnt' : 'done'
      this.channel.close()
    }
    return Promise.resolve({ n: this.sent })
  }

  async poll(after) {
    for (;;) {
      const messages = this.received.slice(after)
      if (messages.length > 0) return { messages }
      if (this.ended) throw this._error()
      this._waiting = this._waiting || deferred()
      await this._waiting.promise
    }
  }

  _error() {
    return new MailboxError(410, 'gone', { state: this.ended || 'closed' })
  }

  async close() {
    this._stopWaiting()
    if (this._onconnection) this.swarm.removeListener('connection', this._onconnection)
    if (!this.ended) this._gone('closed')
    if (!this._discovery) return
    const claimed = claims.get(this.swarm)
    const key = b4a.toString(this.topic, 'hex')
    if (claimed?.get(key) === this) {
      claimed.delete(key)
      for (const socket of this.swarm.connections) {
        Protomux.from(socket).unpair({ protocol: PROTOCOL, id: this.topic })
      }
    }
    // destroy only this discovery: swarm.leave(topic) would end a newer link's announce
    await this._discovery.destroy()
  }
}

function deferred() {
  let resolve = null
  let reject = null
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  promise.catch(noop)
  return { promise, resolve, reject }
}

function noop() {}

module.exports = {
  LinkChannel,
  MailboxError,
  topicOf,
  PROTOCOL,
  REACH_FOR,
  LOOK_EVERY,
  MAX_MESSAGES
}
