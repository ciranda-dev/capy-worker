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

// Linking an Apple Watch to the account (docs/LINKING.md), on the device that keeps
// the words. The same rules as adding any device (link.js): the 24 words never leave this device,
// the code works once and for 10 minutes, nothing of the account moves before the person presses
// Accept here, and the watch is then a device of the account like any other, by its type and the
// code from its writer key ("Watch · i1hp55"), removed from any device with its lineage revoked.
// What changes: a watch can't speak UDP (no blind-pairing, no direct Noise connection), so it
// dials this device through its relay, and the link goes through a mailbox that carries opaque
// bytes on one channel of that connection (watchchannel.js): the watch shows its four digits and
// six characters ("4821 · QK7M3X"), the person types them here (watch-link-start), and the two
// run, through the mailbox:
//  1. SPAKE2 (spake2.js) from the six characters, so a copy of the mailbox gives nobody anything
//     to test guesses against: each guess is one live try, and a wrong one burns the mailbox for
//     both (this device checks the watch's confirmation before it sends its own, RFC 9382's order);
//  2. Noise XXpsk0 over Ed25519 (the curve Hyperswarm's connections use), its PSK from SPAKE2's
//     key, this device the initiator. The watch's static key is its own device key, the one the
//     words attest at Accept, so the handshake proves the watch holds it. The watch says what it is
//     in its handshake message (its platform, that key and its writer in the account): the
//     person sees "Add this device?" with "Watch · i1hp55" ('asking');
//  3. Accept sends, inside Noise, the identity, the proof the words made for the watch's key
//     (identity.bootstrapFor: a lineage of its own, which a removal revokes), the account's key
//     and encryption key, the time it came in and the rooms snapshot: what a light client needs
//     of each open room that may push (never a secure room). Never the pairing secret: the watch
//     can't ask the account's devices for anything over the DHT, and doesn't need to;
//  4. the watch answers with a writer of its own for each room (Autobase light writers, signed by
//     its lineage), which this device adds to each room as any device's writer is added; the
//     person's other devices take them as they take every signed join (Room's add-writer). The
//     watch never claims them (@capy/claim-writer): a device of the room's owner that claims
//     becomes an indexer (devices.applyClaim), and a light writer can't ack, so the room's
//     indexing would stop (test/watch-link-account.js measures it).
// The wire format, every byte, is in capy-watch's docs/LINK-WIRE.md (in its history at 886f9cd;
// its HTTP mailbox, and the mailbox's end states, are now watchchannel.js). Nothing of a link is
// kept on disk: what it leaves is the watch's entry in the account and its writers in the rooms.
// Each mailbox is one try: a wrong code burns it, and a link that ends for any reason is started
// again from the watch.

const LINK_FOR = 10 * 60 * 1000 // ms a link works (the watch's code lasts as long)
const REACH_FOR = 60 * 1000 // ms a wait for the watch lasts before the view says it is slow
const WAITS = ['connecting', 'accepting'] // the waits for the watch: its answers, its writers
const ENDED = ['added', 'declined', 'wrong', 'nocode', 'expired', 'cancelled', 'failed']
const VERSION = 1
const TYPE = { open: 0, hello: 1, asked: 2, welcome: 3, writers: 4, added: 5, refuse: 6 }
const PATTERN = 'XXpsk0'
const MAX_MESSAGE = 16 * 1024 // bytes of a mailbox message's body (watchchannel.js MAX_BODY)
const TAG = 16 // a Noise transport message's MAC
const PART = MAX_MESSAGE - TAG - 16 // bytes of a frame's part: room for its header
// A link's budget of 32 messages, both sides together, which the watch keeps to too
// (watchchannel.js caps each side's): SPAKE2's 4 and Noise's 3, then the welcome's parts, the
// watch's writers (WRITERS_PARTS at most) and the answer to them
const MAX_MESSAGES = 32
const WRITERS_PARTS = 3
const WELCOME_PARTS = MAX_MESSAGES - 4 - 3 - WRITERS_PARTS - 1
const MAX_ROOMS = 128 // what capy-watch-gateway registers for one watch's pushes
const MAX_WRITERS = 1024 // a room's writers the snapshot names, the watch's kit's bound
const MAX_PREKEYS = 128 // a room's prekeys, keybox.MAX_COPIES
const MAX_PROOF = 4096 // bytes of a proof the watch signs
const MAX_TEXT = 256 // characters of a platform, a name or an id the watch reads
// What the window says when the watch link can't start (it words them itself)
const NO_WATCH = 'No watch is waiting to be added'
const EXPIRED = 'This code has expired'
// Added: the watch's writer is in the room; gone: the room isn't open here any more; refused: what
// the watch sent for it isn't its own join for that room's writer
const STATUS = { added: 0, gone: 1, refused: 2 }

// Encodings (compact-encoding) ------------------------------------------------------------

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
const added = c.array(c.uint)
const refuse = struct([['why', c.string]])
const FLAGS = { muted: 1 } // a room's flags: muted on the account's list (no watch topic, push.js)

// A handshake message's payload: uint version | uint type | the type's body
function payloadOf(type, body = b4a.alloc(0)) {
  return b4a.concat([c.encode(c.uint, VERSION), c.encode(c.uint, type), body])
}

function readPayload(payload) {
  const state = { start: 0, end: payload.byteLength, buffer: payload }
  if (c.uint.decode(state) !== VERSION) throw new WatchError('Not a watch link of this version')
  const type = c.uint.decode(state)
  return { type, body: payload.subarray(state.start) }
}

// A message after the handshake, in parts of PART bytes at most, each a Noise transport message's
// plaintext: uint version | uint type | uint index | uint count | the part
function partsOf(type, body) {
  const count = Math.max(1, Math.ceil(body.byteLength / PART))
  const parts = []
  for (let index = 0; index < count; index++) {
    const head = [VERSION, type, index, count].map((n) => c.encode(c.uint, n))
    parts.push(b4a.concat([...head, body.subarray(index * PART, (index + 1) * PART)]))
  }
  return parts
}

// The parts of one message after another, in order: { type, body } once the last is in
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

// What the window types: the four digits and the six characters, read as typed (spake2.js), or a
// sentence the window says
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

// The handshake's prologue: the protocol and the mailbox
function prologueOf(nameplate) {
  return b4a.from(CONTEXT + ' noise ' + nameplate)
}

// One side of the handshake (this device initiates), with the PSK SPAKE2's key gives
function handshakeOf(initiator, keyPair, psk, nameplate) {
  const hs = new Noise(PATTERN, initiator, keyPair, { curve, psk })
  hs.initialise(prologueOf(nameplate))
  return hs
}

// The transport once the handshake is complete: { tx, rx }, each its own copy of the key, the
// handshake's zeroed
function transportOf(hs) {
  const tx = b4a.from(hs.tx)
  const rx = b4a.from(hs.rx)
  sodium.sodium_memzero(hs.tx)
  sodium.sodium_memzero(hs.rx)
  return { tx, rx, send: new Cipher(tx), receive: new Cipher(rx) }
}

// The welcome, with as many rooms (most recent first) as fit in WELCOME_PARTS parts and
// MAX_ROOMS: { body, sent }
function welcomeOf(header, all) {
  const budget = WELCOME_PARTS * PART
  const sent = []
  let size = lengthOf(welcome, { ...header, rooms: [] }) - 1 // its rooms' count apart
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

// Bytes `m` takes in `enc`
function lengthOf(enc, m) {
  const state = c.state()
  enc.preencode(state, m)
  return state.end
}

// A side's wait for the watch, watched as link.js watches its own: a state of WAITS that lasts
// reachFor sets slow and says so once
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

// The words device's side of one link. Emits 'state' with view() at every change: connecting
// (the code is claimed, the two devices check it and open Noise), asking (the person decides),
// accepting (the account and the rooms go to the watch), adding (its writers go into the rooms),
// then added, declined, wrong (the code didn't match), nocode (no watch dialled with those
// digits), expired, cancelled (here, or on the watch) or failed (with a reason: 'network', 'watch'
// or 'account'); and once more when a wait turns slow.
// identity: the identity's key; label: this device's { name, platform, code } (never the name the
// person gave it); admit({ device, writer, platform }) resolves with the account's { key,
// encryptionKey, lineage, at } once the watch is on its list; rooms() with the snapshot, most
// recent first; addWriters(list, sent, { lineage, writer }) with a STATUS per writer of the list
class WatchLink extends EventEmitter {
  constructor(
    mailbox,
    {
      nameplate,
      secret,
      identity,
      label,
      admit,
      rooms,
      addWriters,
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
    this.rooms = rooms
    this.addWriters = addWriters
    this.reachFor = reachFor
    this.expires = Date.now() + linkFor
    this.state = 'connecting'
    this.reason = null
    this.slow = false
    this.watch = null // what the watch said it is: { platform, device, writer, name, code }
    this.sent = null // the rooms the welcome carried
    this.left = 0 // and the ones it couldn't
    this.added = null // how many of them the watch is in now
    this._slow = null
    this._keyPair = keyPair // this side's Noise static key: this link's alone
    this._timer = setTimeout(() => this._stop('expired'), linkFor)
    this._queue = Promise.resolve() // what goes to the mailbox, one after the other
    this._after = 0 // the last of the watch's messages read
    this._claimed = false
    this._confirmed = false // the watch's confirmation matched
    this._spake = null
    this._confirm = null
    this._hs = null
    this._transport = null
    this._lineage = null
    this._gather = new Gather()
    this._phase = 'pake'
  }

  // { state, expires, slow, and once the watch said what it is: name ('Watch'), platform, code;
  // once Accept sent the rooms: rooms (how many) and left (how many didn't fit); once it's in:
  // added (how many rooms it is in); reason, for failed }
  view() {
    const { state, expires, slow } = this
    const view = { state, expires, slow }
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

  // A post, in turn: a failure is the link's
  _post(kind, body) {
    const run = this._queue.then(() => this.mailbox.post(kind, body))
    this._queue = run.catch(noop)
    return run
  }

  // A message after the handshake: its parts sealed and queued at once, so nothing goes between
  // them and the transport's nonces follow the mailbox's order
  _send(type, body) {
    const sealed = partsOf(type, body).map((part) => this._transport.send.encrypt(part))
    return Promise.all(sealed.map((one) => this._post('noise', one)))
  }

  async _take({ kind, body }) {
    if (kind !== (this._phase === 'pake' || this._phase === 'confirm' ? this._phase : 'noise')) {
      throw new WatchError('The watch’s messages came out of order')
    }
    if (this._phase === 'pake') {
      this._confirm = this._spake.finish(body) // refuses a share that is none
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
      this._set('asking') // the person decides: Accept or Decline
      return
    }
    const plain = this._recv(() => this._transport.receive.decrypt(body))
    const message = this._gather.add(plain)
    if (!message) return
    if (message.type === TYPE.refuse) return this._end('cancelled') // the watch stopped
    if (message.type !== TYPE.writers || this.state !== 'accepting') return
    if (this.sent === null) throw new WatchError('The watch’s writers came before its rooms')
    await this._writers(message.body)
  }

  // What Noise opens, or the watch's fault
  _recv(fn) {
    try {
      return fn()
    } catch {
      throw new WatchError('The watch’s message didn’t open')
    }
  }

  // The watch's hello: a watch, the key its handshake proved, a writer in the account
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

  // The person's answer on this device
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
    const account = await this._account(() => this.admit({ device, writer, platform }))
    this._lineage = account.lineage
    const all = await this._account(() => this.rooms())
    if (this.ended) return // cancelled, declined or expired meanwhile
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

  // The watch's writers: each added to its room, then the watch hears which
  async _writers(body) {
    this._set('adding')
    const list = decode(joins, body)
    for (const one of list) {
      if (one.proof.byteLength > MAX_PROOF) throw new WatchError('A proof too big')
    }
    if (list.length > this.sent.length) throw new WatchError('More writers than rooms')
    const watch = { lineage: this._lineage, writer: this.watch.writer }
    const statuses = await this._account(() => this.addWriters(list, this.sent, watch))
    if (this.ended) return
    this.added = statuses.filter((status) => status === STATUS.added).length
    await this._send(TYPE.added, c.encode(added, statuses))
    if (this.ended) return // cancelled while it went: the watch heard that instead
    await this._post('done')
    this._end('added')
  }

  // What the account does for the link: a failure there is the account's, not the watch's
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

  // The link ends here: the watch hears why when Noise is up, and a mailbox this device claimed
  // and can't speak in yet is burnt when the person cancels (the watch starts again)
  _stop(state) {
    if (this.ended) return
    try {
      if (this._transport !== null) this._refuse(state)
      else if (this._claimed && state === 'cancelled') this._post('burn').catch(noop)
    } catch (err) {
      logged('watch link')(err) // the watch hears nothing more, and the link still ends
    }
    this._end(state)
  }

  // The last word to the watch, and done once it went: queued before _end closes the mailbox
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
    // the watch hears it failed (Noise up), or the mailbox burns (it isn't)
    try {
      if (this._transport !== null) this._refuse('failed')
      else this._post('burn').catch(noop)
    } catch (err) {
      logged('watch link')(err)
    }
    this._end('failed', reason)
  }

  // What ended the mailbox (watchchannel.js): no watch dialled, a burn, the watch saying done
  // before this device did, or the connection going
  _gone(err) {
    if (err.status === 404) return this._end('nocode')
    if (err.state === 'burnt') return this._end(this._confirmed ? 'cancelled' : 'wrong')
    this._end('failed', err.state === 'done' ? 'watch' : 'network')
  }

  // Once: a post that was on its way when the link ended (a cancel meanwhile) ends nothing more
  _end(state, reason = null) {
    if (this.ended) return
    this.reason = reason
    clearTimeout(this._timer)
    this._spake?.destroy()
    this._secret = null
    this._set(state)
    // what's left goes once the last word to the watch did, and the channel with it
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
  encodings: { hello, asked, member, writer, prekey, room, rooms, welcome, joins, added, refuse },
  TYPE,
  STATUS,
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
  LINK_FOR,
  REACH_FOR,
  NO_WATCH,
  EXPIRED
}
