const { EventEmitter } = require('events')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const c = require('compact-encoding')
const IdentityKey = require('keet-identity-key')
const SecretStream = require('@hyperswarm/secret-stream')
const { Duplex } = require('streamx')
const { LinkChannel, MailboxError } = require('../../workers/lib/watchchannel')
const {
  Spake2,
  passwordScalarSync,
  aadOf,
  noisePsk,
  ALPHABET
} = require('../../workers/lib/spake2')
const { verifyDevice, signable } = require('../../workers/lib/identity')
const watchlink = require('../../workers/lib/watchlink')

const { encodings, TYPE, Gather, payloadOf, readPayload, partsOf, handshakeOf, transportOf } =
  watchlink

function randomSecret() {
  return [...crypto.randomBytes(6)].map((byte) => ALPHABET[byte & 31].toUpperCase()).join('')
}

function channels(t, opts = {}, wristOpts = {}) {
  let rawA = null
  let rawB = null
  rawA = new Duplex({
    write(data, cb) {
      rawB.push(data)
      cb(null)
    }
  })
  rawB = new Duplex({
    write(data, cb) {
      rawA.push(data)
      cb(null)
    }
  })
  const a = new SecretStream(true, rawA)
  const b = new SecretStream(false, rawB)
  a.on('error', noop)
  b.on('error', noop)
  t.teardown(() => {
    a.destroy()
    b.destroy()
  })
  return {
    words: new LinkChannel(swarmOf(a), opts),
    wrist: new LinkChannel(swarmOf(b), wristOpts),
    sockets: [a, b]
  }
}

function swarmOf(socket) {
  const swarm = new EventEmitter()
  swarm.connections = new Set([socket])
  swarm.join = () => ({ refresh: () => Promise.resolve(), destroy: () => Promise.resolve() })
  return swarm
}

class Watch {
  constructor(
    mailbox,
    {
      platform = 'watchos',
      device = crypto.keyPair(),
      writer = crypto.randomBytes(32),
      secret = randomSecret(),
      writerFor = () => ({ key: crypto.randomBytes(32) }),
      tamper = {},
      stop = null,
      history = null
    } = {}
  ) {
    this.mailbox = mailbox
    this.platform = platform
    this.device = device
    this.writer = writer
    this.secret = secret
    this.writerFor = writerFor
    this.tamper = tamper
    this.stop = stop
    this.history = history
    this.given = []
    this.nameplate = null
    this.asked = null
    this.welcome = null
    this.writers = null
    this.statuses = null
    this.heads = null
    this.refused = null
    this.wrong = false
    this.gone = null
    this.transport = null
    this.posted = []
  }

  dial(nameplate = String(Math.floor(Math.random() * 10000)).padStart(4, '0')) {
    this.nameplate = nameplate
    const dialled = this.mailbox.dial(nameplate)
    return { nameplate, secret: this.secret, dialled }
  }

  async _post(kind, body) {
    this.posted.push({ kind, body })
    return await this.mailbox.post(kind, body)
  }

  async run() {
    try {
      return await this._run()
    } catch (err) {
      if (!(err instanceof MailboxError)) throw err
      this.gone = { status: err.status, state: err.state }
      return this
    }
  }

  async _run() {
    const tamper = this.tamper
    const w = passwordScalarSync(this.secret, this.nameplate)
    const spake = new Spake2('A', w, { aad: aadOf(this.nameplate) })
    const share = spake.start()
    await this._post('pake', tamper.share ? tamper.share(share) : share)
    if (this.stop === 'pake') return this
    let after = 0
    let hs = null
    let transport = null
    const gather = new Gather()
    for (;;) {
      const polled = await this.mailbox.poll(after)
      for (const { n, kind, body } of polled.messages) {
        after = n
        if (kind === 'pake') {
          const mine = spake.finish(body)
          await this._post('confirm', tamper.confirm ? tamper.confirm(mine) : mine)
          if (this.stop === 'confirm') return this
        } else if (kind === 'confirm') {
          const Ke = spake.verify(body)
          if (!Ke) {
            this.wrong = true
            await this._post('burn')
            return this
          }
          hs = handshakeOf(false, this.device, noisePsk(Ke), this.nameplate)
        } else if (hs) {
          const opened = readPayload(hs.recv(body))
          if (opened.type === TYPE.open) {
            const said = {
              platform: this.platform,
              device: this.device.publicKey,
              writer: this.writer
            }
            const payload = payloadOf(TYPE.hello, c.encode(encodings.hello, said))
            await this._post('noise', hs.send(tamper.hello ? tamper.hello(payload) : payload))
            if (this.stop === 'hello') return this
            continue
          }
          this.asked = c.decode(encodings.asked, opened.body)
          transport = this.transport = transportOf(hs)
          hs = null
          if (this.stop === 'asked') return this
        } else if (transport) {
          const message = gather.add(transport.receive.decrypt(body))
          if (!message) continue
          if (message.type === TYPE.refuse) {
            this.refused = c.decode(encodings.refuse, message.body).why
            await this._post('done').catch(() => {})
            return this
          }
          if (message.type === TYPE.welcome) {
            this.welcome = c.decode(encodings.welcome, message.body)
            if (this.stop === 'welcome') return this
            await this._send(transport, TYPE.writers, await this._joins())
          }
          if (message.type === TYPE.added) {
            const { statuses, heads } = c.decode(encodings.added, message.body)
            this.statuses = statuses
            this.heads = heads
            if (this.history?.rooms.length > 0) continue
            await this._post('done')
            return this
          }
          if (message.type === TYPE.keys) this.given.push(c.decode(encodings.keys, message.body))
        }
      }
    }
  }

  async _joins() {
    const { welcome } = this
    if (!verifyDevice(welcome.lineage, welcome.identity, this.device.publicKey)) {
      throw new Error('The lineage doesn’t attest this watch')
    }
    this.writers = []
    for (let room = 0; room < welcome.rooms.length; room++) {
      const one = welcome.rooms[room]
      const made = await this.writerFor(one, room)
      const data = signable.join(b4a.toString(one.topic, 'hex'), { writer: made.key })
      const proof = IdentityKey.attestData(b4a.from(data), this.device, welcome.lineage)
      this.writers.push({ ...made, room, proof })
    }
    const list = this.writers.map(({ room, key, proof }) => ({ room, key, proof }))
    const joins = this.tamper.writers ? this.tamper.writers(list) : list
    if (this.history) return c.encode(encodings.writers, { joins, history: this.history })
    return c.encode(encodings.joins, joins)
  }

  async _send(transport, type, body) {
    for (const part of partsOf(type, body)) await this._post('noise', transport.send.encrypt(part))
  }

  async send(type, body) {
    await this._send(this.transport, type, body)
  }
}

function noop() {}

module.exports = { Watch, randomSecret, channels }
