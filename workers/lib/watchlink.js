const { EventEmitter } = require('events')
const Noise = require('noise-handshake')
const Cipher = require('noise-handshake/cipher')
const curve = require('noise-curve-ed')
const sodium = require('sodium-universal')
const crypto = require('hypercore-crypto')
const c = require('compact-encoding')
const b4a = require('b4a')
const logged = require('./logged')
const { MailboxError } = require('./watchchannel')
const {
  Spake2,
  normalizeSecret,
  normalizeNameplate,
  passwordScalar,
  aadOf,
  noisePsk,
  CONTEXT
} = require('./spake2')
const { deviceCode, typeOf, platformOf } = require('./devices')
const { cleanName } = require('./limits')
const { isMessageId } = require('./shred')

const LINK_FOR = 10 * 60 * 1000
const REACH_FOR = 60 * 1000
const WAITS = ['connecting', 'accepting']
const ENDED = ['added', 'declined', 'wrong', 'nocode', 'expired', 'cancelled', 'failed']
const VERSION = 1
const TYPE = { open: 0, hello: 1, asked: 2, welcome: 3, writers: 4, added: 5, refuse: 6, keys: 7 }
const PATTERN = 'XXpsk0'
const MAX_MESSAGE = 16 * 1024
const TAG = 16
const PART = MAX_MESSAGE - TAG - 16
const MAX_MESSAGES = 32
const WRITERS_PARTS = 3
const WELCOME_PARTS = MAX_MESSAGES - 4 - 3 - WRITERS_PARTS - 1
const MAX_ROOMS = 128
const MAX_WRITERS = 1024
const MAX_PREKEYS = 128
const MAX_PROOF = 4096
const MAX_TEXT = 256
const HISTORY_PARTS = 128
// one part a batch, as the watch counts parts against what it takes: 100 keys of the longest id fit
const HISTORY_BATCH = 100
const NO_WATCH = 'No watch is waiting to be added'
const EXPIRED = 'This code has expired'
const STATUS = { added: 0, gone: 1, refused: 2 }
const NO_HEAD = { key: null, length: 0 }

function struct(fields) {
  return {
    preencode(state, m) {
      for (const [name, enc] of fields) enc.preencode(state, m[name])
    },
    encode(state, m) {
      for (const [name, enc] of fields) enc.encode(state, m[name])
    },
    decode(state) {
      const m = {}
      for (const [name, enc] of fields) m[name] = enc.decode(state)
      return m
    }
  }
}

const hello = struct([
  ['platform', c.string],
  ['device', c.fixed32],
  ['writer', c.fixed32]
])
const asked = struct([
  ['name', c.string],
  ['platform', c.string],
  ['code', c.string]
])
const member = struct([
  ['identity', c.fixed32],
  ['name', c.string]
])
const writer = struct([
  ['key', c.fixed32],
  ['member', c.uint]
])
const prekey = struct([
  ['writer', c.uint],
  ['prekey', c.fixed32],
  ['at', c.uint]
])
const room = struct([
  ['id', c.string],
  ['name', c.string],
  ['key', c.fixed32],
  ['encryptionKey', c.fixed32],
  ['topic', c.fixed32],
  ['flags', c.uint],
  ['members', c.array(member)],
  ['writers', c.array(writer)],
  ['prekeys', c.array(prekey)]
])
const rooms = c.array(room)
const welcome = struct([
  ['identity', c.fixed32],
  ['lineage', c.buffer],
  ['account', c.fixed32],
  ['encryptionKey', c.fixed32],
  ['since', c.uint],
  ['rooms', rooms]
])
const joins = c.array(
  struct([
    ['room', c.uint],
    ['key', c.fixed32],
    ['proof', c.buffer]
  ])
)
const head = struct([
  ['key', c.optionalBuffer],
  ['length', c.uint]
])
const statusList = c.array(c.uint)
const headList = c.array(head)
const added = {
  preencode(state, m) {
    statusList.preencode(state, m.statuses)
    headList.preencode(state, m.heads)
  },
  encode(state, m) {
    statusList.encode(state, m.statuses)
    headList.encode(state, m.heads)
  },
  decode(state) {
    const m = { statuses: statusList.decode(state), heads: [] }
    // a device on capy-worker 1.3.0 or older sends no heads
    if (state.start < state.end) m.heads = headList.decode(state)
    return m
  }
}
const asking = struct([
  ['room', c.uint],
  ['before', c.string]
])
const history = struct([
  ['parts', c.uint],
  ['rooms', c.array(asking)]
])
const writers = {
  preencode(state, m) {
    joins.preencode(state, m.joins)
    if (m.history) history.preencode(state, m.history)
  },
  encode(state, m) {
    joins.encode(state, m.joins)
    if (m.history) history.encode(state, m.history)
  },
  decode(state) {
    const m = { joins: joins.decode(state), history: null }
    // a watch from before the link gave history asks for none
    if (state.start < state.end) m.history = history.decode(state)
    return m
  }
}
const given = struct([
  ['id', c.string],
  ['secret', c.fixed32],
  ['author', c.fixed32],
  ['writer', c.fixed32]
])
const keys = struct([
  ['room', c.uint],
  ['before', c.string],
  ['last', c.bool],
  ['keys', c.array(given)]
])
const refuse = struct([['why', c.string]])
const FLAGS = { muted: 1 }

function payloadOf(type, body = b4a.alloc(0)) {
  return b4a.concat([c.encode(c.uint, VERSION), c.encode(c.uint, type), body])
}

function readPayload(payload) {
  const state = { start: 0, end: payload.byteLength, buffer: payload }
  if (c.uint.decode(state) !== VERSION) throw new WatchError('Not a watch link of this version')
  const type = c.uint.decode(state)
  return { type, body: payload.subarray(state.start) }
}

function partsOf(type, body) {
  const count = Math.max(1, Math.ceil(body.byteLength / PART))
  const parts = []
  for (let index = 0; index < count; index++) {
    const head = [VERSION, type, index, count].map((n) => c.encode(c.uint, n))
    parts.push(b4a.concat([...head, body.subarray(index * PART, (index + 1) * PART)]))
  }
  return parts
}

class Gather {
  constructor() {
    this.type = null
    this.count = 0
    this.parts = []
  }

  add(plain) {
    const state = { start: 0, end: plain.byteLength, buffer: plain }
    if (c.uint.decode(state) !== VERSION) throw new WatchError('Not a watch link of this version')
    const type = c.uint.decode(state)
    const index = c.uint.decode(state)
    const count = c.uint.decode(state)
    const first = this.parts.length === 0
    if (count < 1 || count > MAX_MESSAGES || index !== this.parts.length) {
      throw new WatchError('A part out of order')
    }
    if (!first && (type !== this.type || count !== this.count)) {
      throw new WatchError('A part of another message')
    }
    this.type = type
    this.count = count
    this.parts.push(plain.subarray(state.start))
    if (this.parts.length < count) return null
    const message = { type, body: b4a.concat(this.parts) }
    this.parts = []
    return message
  }
}

class WatchError extends Error {}

function decode(enc, body) {
  try {
    return c.decode(enc, body)
  } catch {
    throw new WatchError('The watch sent what this device can’t read')
  }
}

function codeOf({ nameplate, secret } = {}) {
  let code = null
  try {
    code = { nameplate: normalizeNameplate(nameplate) }
  } catch {
    throw new Error('Type the four digits your watch shows')
  }
  try {
    code.secret = normalizeSecret(secret)
  } catch {
    throw new Error('Type the six letters and digits your watch shows')
  }
  return code
}

function prologueOf(nameplate) {
  return b4a.from(CONTEXT + ' noise ' + nameplate)
}

function handshakeOf(initiator, keyPair, psk, nameplate) {
  const hs = new Noise(PATTERN, initiator, keyPair, { curve, psk })
  hs.initialise(prologueOf(nameplate))
  return hs
}

function transportOf(hs) {
  const tx = b4a.from(hs.tx)
  const rx = b4a.from(hs.rx)
  sodium.sodium_memzero(hs.tx)
  sodium.sodium_memzero(hs.rx)
  return { tx, rx, send: new Cipher(tx), receive: new Cipher(rx) }
}

function welcomeOf(header, all) {
  const budget = WELCOME_PARTS * PART
  const sent = []
  let size = lengthOf(welcome, { ...header, rooms: [] }) - 1
  for (const one of all) {
    if (sent.length === MAX_ROOMS) break
    const more = lengthOf(room, one)
    const count = lengthOf(c.uint, sent.length + 1)
    if (size + more + count > budget) break
    size += more
    sent.push(one)
  }
  return { body: c.encode(welcome, { ...header, rooms: sent }), sent }
}

function lengthOf(enc, m) {
  const state = c.state()
  enc.preencode(state, m)
  return state.end
}

function watchSlow(link) {
  clearTimeout(link._slow)
  link._slow = null
  link.slow = false
  if (!WAITS.includes(link.state)) return
  link._slow = setTimeout(() => {
    link._slow = null
    link.slow = true
    link.emit('state', link.view())
  }, link.reachFor)
}

class WatchLink extends EventEmitter {
  constructor(
    mailbox,
    {
      nameplate,
      secret,
      identity,
      label,
      admit,
      kept = null,
      rooms,
      addWriters,
      history = null,
      keyPair = crypto.keyPair(),
      linkFor = LINK_FOR,
      reachFor = REACH_FOR
    }
  ) {
    super()
    this.mailbox = mailbox
    this.nameplate = nameplate
    this._secret = secret
    this.identity = identity
    this.label = label
    this.admit = admit
    this.kept = kept
    this.rooms = rooms
    this.addWriters = addWriters
    this.history = history
    this.reachFor = reachFor
    this.expires = Date.now() + linkFor
    this.state = 'connecting'
    this.reason = null
    this.slow = false
    this.watch = null
    this.sent = null
    this.left = 0
    this.added = null
    this._slow = null
    this._keyPair = keyPair
    this._timer = setTimeout(() => this._stop('expired'), linkFor)
    this._queue = Promise.resolve()
    this._after = 0
    this._claimed = false
    this._confirmed = false
    this._spake = null
    this._confirm = null
    this._hs = null
    this._transport = null
    this._lineage = null
    this._keptAccount = null
    this._gather = new Gather()
    this._phase = 'pake'
    this._giving = false
  }

  view() {
    const { state, expires, slow } = this
    const view = { state, expires, slow }
    if (this.kept) view.again = true
    if (this.watch) {
      view.name = this.watch.name
      view.platform = this.watch.platform
      view.code = this.watch.code
    }
    if (this.sent) {
      view.rooms = this.sent.length
      view.left = this.left
    }
    if (this.added !== null) view.added = this.added
    if (this.reason) view.reason = this.reason
    return view
  }

  get ended() {
    return ENDED.includes(this.state)
  }

  _set(state) {
    this.state = state
    watchSlow(this)
    this.emit('state', this.view())
  }

  start() {
    watchSlow(this)
    this._run().catch((err) => this._fail(err))
  }

  async _run() {
    await this.mailbox.claim(this.nameplate)
    this._claimed = true
    const w = await passwordScalar(this._secret, this.nameplate)
    this._secret = null
    this._spake = new Spake2('B', w, { aad: aadOf(this.nameplate) })
    sodium.sodium_memzero(w)
    await this._post('pake', this._spake.start())
    while (!this.ended) {
      const { messages } = await this.mailbox.poll(this._after)
      for (const message of messages) {
        if (this.ended) return
        this._after = message.n
        await this._take(message)
      }
    }
  }

  _post(kind, body) {
    const run = this._queue.then(() => this.mailbox.post(kind, body))
    this._queue = run.catch(noop)
    return run
  }

  // seal and queue all parts at once so the transport's nonces follow the mailbox's order
  _send(type, body) {
    const sealed = partsOf(type, body).map((part) => this._transport.send.encrypt(part))
    return Promise.all(sealed.map((one) => this._post('noise', one)))
  }

  async _take({ kind, body }) {
    if (kind !== (this._phase === 'pake' || this._phase === 'confirm' ? this._phase : 'noise')) {
      throw new WatchError('The watch’s messages came out of order')
    }
    if (this._phase === 'pake') {
      this._confirm = this._spake.finish(body)
      this._phase = 'confirm'
      return
    }
    if (this._phase === 'confirm') {
      const Ke = this._spake.verify(body)
      if (!Ke) {
        await this._post('burn')
        return this._end('wrong')
      }
      this._confirmed = true
      await this._post('confirm', this._confirm)
      const psk = noisePsk(Ke)
      sodium.sodium_memzero(Ke)
      this._hs = handshakeOf(true, this._keyPair, psk, this.nameplate)
      const first = this._hs.send(payloadOf(TYPE.open))
      sodium.sodium_memzero(psk)
      await this._post('noise', first)
      this._phase = 'hello'
      return
    }
    if (this._phase === 'hello') {
      const said = this._hello(this._recv(() => this._hs.recv(body)))
      const label = c.encode(asked, this.label)
      const last = this._hs.send(payloadOf(TYPE.asked, label))
      this._transport = transportOf(this._hs)
      this._hs = null
      this._phase = 'transport'
      this.watch = said
      await this._post('noise', last)
      if (!this.kept) return this._set('asking')
      // the key it proved in Noise is checked against the account before anything is said or sent
      this._keptAccount = await this._account(() => this.kept(said))
      this._set('accepting')
      this._welcome().catch((err) => this._fail(err))
      return
    }
    const plain = this._recv(() => this._transport.receive.decrypt(body))
    const message = this._gather.add(plain)
    if (!message) return
    if (message.type === TYPE.refuse) return this._end('cancelled')
    if (message.type !== TYPE.writers || this.state !== 'accepting') return
    if (this.sent === null) throw new WatchError('The watch’s writers came before its rooms')
    await this._writers(message.body)
  }

  _recv(fn) {
    try {
      return fn()
    } catch {
      throw new WatchError('The watch’s message didn’t open')
    }
  }

  _hello(payload) {
    const { type, body } = readPayload(payload)
    if (type !== TYPE.hello) throw new WatchError('The watch didn’t say what it is')
    const said = decode(hello, body)
    const platform = platformOf(cleanName(said.platform.slice(0, MAX_TEXT)))
    if (typeOf(platform) !== 'Watch') throw new WatchError('That isn’t a watch')
    if (!b4a.equals(said.device, this._hs.rs)) throw new WatchError('Not the watch’s own key')
    return {
      platform,
      device: said.device,
      writer: said.writer,
      name: typeOf(platform),
      code: deviceCode(said.writer)
    }
  }

  accept() {
    if (this.state !== 'asking') throw new Error(NO_WATCH)
    if (Date.now() >= this.expires) {
      this._stop('expired')
      throw new Error(EXPIRED)
    }
    this._set('accepting')
    this._welcome().catch((err) => this._fail(err))
  }

  async _welcome() {
    const { device, writer, platform } = this.watch
    const account =
      this._keptAccount ?? (await this._account(() => this.admit({ device, writer, platform })))
    this._lineage = account.lineage
    const all = await this._account(() => this.rooms())
    if (this.ended) return
    const header = {
      identity: this.identity,
      lineage: account.lineage,
      account: account.key,
      encryptionKey: account.encryptionKey,
      since: account.at
    }
    const { body, sent } = welcomeOf(header, all)
    this.sent = sent
    this.left = all.length - sent.length
    await this._send(TYPE.welcome, body)
    if (this.ended) return
    this.emit('state', this.view())
  }

  async _writers(body) {
    this._set('adding')
    const { joins: list, history } = decode(writers, body)
    for (const one of list) {
      if (one.proof.byteLength > MAX_PROOF) throw new WatchError('A proof too big')
    }
    if (list.length > this.sent.length) throw new WatchError('More writers than rooms')
    const watch = { lineage: this._lineage, writer: this.watch.writer, again: !!this.kept }
    const { statuses, heads } = await this._account(() => this.addWriters(list, this.sent, watch))
    if (this.ended) return
    this.added = statuses.filter((status) => status === STATUS.added).length
    await this._send(TYPE.added, c.encode(added, { statuses, heads }))
    if (this.ended) return
    // the watch is added already: a history cut short is asked again at its next link
    this._giving = true
    await this._history(history, list, statuses).catch((err) => {
      if (!(err instanceof MailboxError)) logged('watch link history')(err)
    })
    this._giving = false
    if (this.ended) return
    await this._post('done')
    this._end('added')
  }

  // newest first, a batch of each room in turn, in as many parts as the watch takes
  async _history(asked, list, statuses) {
    if (asked === null || this.history === null) return
    const added = new Set()
    list.forEach((one, i) => {
      if (statuses[i] === STATUS.added) added.add(one.room)
    })
    const rooms = []
    for (const { room, before } of asked.rooms) {
      if (!added.delete(room) || (before !== '' && !isMessageId(before))) continue
      rooms.push({ room, before })
    }
    let parts = Math.min(asked.parts, HISTORY_PARTS)
    while (rooms.length > 0 && parts > 0) {
      const { room, before } = rooms.shift()
      let batch = null
      try {
        batch = await this.history(this.sent[room], before, HISTORY_BATCH)
      } catch (err) {
        logged('watch link history of ' + this.sent[room].id)(err)
      }
      if (this.ended) return
      if (batch === null) continue
      await this._send(TYPE.keys, c.encode(keys, { room, ...batch }))
      parts--
      if (!batch.last) rooms.push({ room, before: batch.before })
    }
  }

  async _account(fn) {
    try {
      return await fn()
    } catch (err) {
      err.reason = 'account'
      throw err
    }
  }

  decline() {
    this._stop('declined')
  }

  cancel() {
    this._stop('cancelled')
  }

  _stop(state) {
    if (this.ended) return
    // its statuses went: the watch is added, and keeps what came of its history
    if (this._giving) return this._end('added')
    try {
      if (this._transport !== null) this._refuse(state)
      else if (this._claimed && state === 'cancelled') this._post('burn').catch(noop)
    } catch (err) {
      logged('watch link')(err)
    }
    this._end(state)
  }

  _refuse(why) {
    const sent = this._send(TYPE.refuse, c.encode(refuse, { why }))
    const run = this._queue.then(() => sent).then(() => this.mailbox.post('done'))
    this._queue = run.catch(logged('watch link'))
  }

  _fail(err) {
    if (this.ended) return
    if (err instanceof MailboxError) return this._gone(err)
    logged('watch link')(err)
    const reason = err.reason === 'account' ? 'account' : 'watch'
    try {
      if (this._transport !== null) this._refuse('failed')
      else this._post('burn').catch(noop)
    } catch (err) {
      logged('watch link')(err)
    }
    this._end('failed', reason)
  }

  _gone(err) {
    if (err.status === 404) return this._end('nocode')
    if (err.state === 'burnt') return this._end(this._confirmed ? 'cancelled' : 'wrong')
    this._end('failed', err.state === 'done' ? 'watch' : 'network')
  }

  _end(state, reason = null) {
    if (this.ended) return
    this.reason = reason
    clearTimeout(this._timer)
    this._spake?.destroy()
    this._secret = null
    this._set(state)
    this._queue = this._queue
      .then(() => {
        this._wipe()
        return this.mailbox.close()
      })
      .catch(logged('watch link'))
  }

  _wipe() {
    if (this._transport) {
      sodium.sodium_memzero(this._transport.tx)
      sodium.sodium_memzero(this._transport.rx)
    }
    this._lineage = null
  }

  async close() {
    clearTimeout(this._timer)
    clearTimeout(this._slow)
    this.cancel()
    await this._queue
  }
}

function noop() {}

module.exports = {
  WatchLink,
  WatchError,
  Gather,
  codeOf,
  payloadOf,
  readPayload,
  partsOf,
  prologueOf,
  handshakeOf,
  transportOf,
  welcomeOf,
  lengthOf,
  encodings: {
    hello,
    asked,
    member,
    writer,
    prekey,
    room,
    rooms,
    welcome,
    joins,
    head,
    added,
    refuse,
    writers,
    history,
    given,
    keys
  },
  TYPE,
  STATUS,
  NO_HEAD,
  FLAGS,
  VERSION,
  PATTERN,
  PART,
  MAX_MESSAGE,
  MAX_MESSAGES,
  WELCOME_PARTS,
  WRITERS_PARTS,
  MAX_ROOMS,
  MAX_WRITERS,
  MAX_PREKEYS,
  MAX_TEXT,
  HISTORY_PARTS,
  HISTORY_BATCH,
  LINK_FOR,
  REACH_FOR,
  NO_WATCH,
  EXPIRED
}
