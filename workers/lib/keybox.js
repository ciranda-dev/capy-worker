const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const c = require('compact-encoding')
const fs = require('fs')
const Dispatch = require('../../spec/dispatch')
const { signable } = require('./identity')
const { signedIn, revokedIn } = require('./lineage')
const { WholeFile, editKeyOf } = require('./shred')
const { record, replaces, isMessageId, FUTURE } = require('./checks')

// The key box: a sealed message can be read while its author is offline.
//
// each message is sealed with a secret of its own that never goes in the room's log
// (shred.js), so a delete is real: every honest device drops the secret and the box left in
// every log is noise. Until 9.8 that secret went only between members online at the same time.
// Now, after Signal's prekeys, every device of every member publishes a prekey for each room
// (an X25519 key for sealed boxes, signed by its identity, the newest one kept per writer in
// the room's view), and the device that sends a message wraps its secret to each other device's
// newest prekey — its own identity's other devices too — with a sealed box (hypercore-crypto's
// `encrypt`, libsodium's crypto_box_seal). The wrapped copies go in a Hypercore of the sender's
// own, its keys core, outside the Autobase log and encrypted with the room's key, and the blind
// peers keep it as they keep the room. A device that comes back takes its copy from
// whoever has the block, the author, any member or a blind peer, opens it with its prekey's
// private half, which never leaves it, and keeps the secret as 9.2 does. Presence stays the fast
// path.
//
// A delete still shreds: every honest device drops the secret and clears the block of copies it
// holds. A blind peer can't be told to drop it (only its trusted peers can, and Capy's clients
// aren't), but every copy in it is wrapped to a prekey whose private half its device destroys
// once nobody wraps to it any more (LIFETIME) and every message of its window is open there or
// deleted (or at the latest HOLD after that). Someone who joins later gets nothing old: no
// prekey of theirs existed when the message was sent. Secure rooms have no key box.

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const ROTATE = DAY // a new prekey a day
const LIFETIME = 30 * DAY // senders wrap to a prekey for this long after it was made
const HOLD = 30 * DAY // then its private half waits at most this long for what it may still open
const SKEW = DAY // a message dated this close to a prekey's window may have been wrapped to it
const MAX_COPIES = 128 // devices one message is wrapped to
const MAX_LOCAL = 64 // prekeys a device keeps for a room (one a day, for LIFETIME + HOLD)
const MAX_WAITING = 1024 // messages whose copy is being looked for at once
const SEALED = 32 + 48 // a secret in a sealed box: an ephemeral key and a tag (crypto_box_SEALBYTES)
const VERSION = 1
const HEX = /^[0-9a-f]{64}$/

const sealedBox = c.fixed(SEALED)
const copyEncoding = {
  preencode(state, m) {
    c.fixed32.preencode(state, m.prekey)
    sealedBox.preencode(state, m.box)
  },
  encode(state, m) {
    c.fixed32.encode(state, m.prekey)
    sealedBox.encode(state, m.box)
  },
  decode(state) {
    return { prekey: c.fixed32.decode(state), box: sealedBox.decode(state) }
  }
}
const copies = c.array(copyEncoding)

// A block of a keys core: the message it's for and its secret wrapped to each device,
// { id, copies: [{ prekey, box }] }
const blockEncoding = {
  preencode(state, m) {
    c.uint.preencode(state, VERSION)
    c.string.preencode(state, m.id)
    copies.preencode(state, m.copies)
  },
  encode(state, m) {
    c.uint.encode(state, VERSION)
    c.string.encode(state, m.id)
    copies.encode(state, m.copies)
  },
  decode(state) {
    if (c.uint.decode(state) !== VERSION) throw new Error('Not a block of copies')
    return { id: c.string.decode(state), copies: copies.decode(state) }
  }
}

function encodeBlock(block) {
  return c.encode(blockEncoding, block)
}

// A block as some member wrote it, or null for anything that isn't one (a modified app can put
// anything in its keys core). Its id is a message's, or an edit's secret's (shred.js
// editKeyId): an edit's secret is wrapped as a message's is
function decodeBlock(buffer) {
  let block = null
  try {
    block = c.decode(blockEncoding, buffer)
  } catch {
    return null
  }
  if (!isMessageId(block.id) && !editKeyOf(block.id)) return null
  if (block.copies.length > MAX_COPIES) return null
  return block
}

// A secret sealed to a prekey, or null for a key no box can be sealed to (libsodium refuses a
// low-order point)
function wrap(secret, prekey) {
  try {
    return crypto.encrypt(secret, prekey)
  } catch {
    return null
  }
}

// The secret in a copy, or null when it isn't sealed to this key pair
function unwrap(box, pair) {
  return crypto.decrypt(box, pair)
}

// The private halves of this device's prekeys for one room: a file of its own next to its
// message keys (written whole, readable only by this user, never replicated), or memory only
class PreKeys {
  constructor(file = null) {
    this.file = file
    this.list = [] // { publicKey, secretKey, at }, oldest first
    this._saver = new WholeFile(file, () => this._data())
  }

  async load() {
    if (!this.file) return
    let saved = null
    try {
      saved = JSON.parse(await fs.promises.readFile(this.file, 'utf8'))
    } catch {
      return // none yet, or one that can't be read: it starts again
    }
    for (const entry of Array.isArray(saved?.prekeys) ? saved.prekeys : []) {
      const pair = pairOf(entry)
      if (pair) this.list.push(pair)
    }
    this.list.sort((a, b) => a.at - b.at)
    this.list.splice(0, this.list.length - MAX_LOCAL)
  }

  get newest() {
    return this.list.length > 0 ? this.list[this.list.length - 1] : null
  }

  get(publicKey) {
    return this.list.find((pair) => b4a.equals(pair.publicKey, publicKey)) || null
  }

  // A new prekey once the newest is a day old, or when there's none. Resolves with it once it's
  // on disk, or with null
  async rotate(now) {
    const newest = this.newest
    if (newest && now - newest.at < ROTATE) return null
    const pair = { ...crypto.encryptionKeyPair(), at: now }
    this.list.push(pair)
    // past MAX_LOCAL the oldest go (a clock that jumps): destroy saves the new one either way
    await this.destroy(this.list.slice(0, Math.max(0, this.list.length - MAX_LOCAL)))
    return pair
  }

  // Destroys these prekeys' private halves, here and in the file
  async destroy(pairs) {
    for (const pair of pairs) {
      pair.secretKey.fill(0)
      this.list.splice(this.list.indexOf(pair), 1)
    }
    await this._saver.save()
  }

  _data() {
    const prekeys = this.list.map(({ publicKey, secretKey, at }) => ({
      publicKey: b4a.toString(publicKey, 'hex'),
      secretKey: b4a.toString(secretKey, 'hex'),
      at
    }))
    return JSON.stringify({ v: 1, prekeys })
  }

  async close() {
    await this._saver.close()
  }
}

function pairOf(entry) {
  if (!entry || !HEX.test(entry.publicKey) || !HEX.test(entry.secretKey)) return null
  if (!Number.isSafeInteger(entry.at) || entry.at < 0) return null
  const publicKey = b4a.from(entry.publicKey, 'hex')
  const secretKey = b4a.from(entry.secretKey, 'hex')
  return { publicKey, secretKey, at: entry.at }
}

// A room's key box on this device: its prekeys, its keys core and the others' it reads. Made
// once the room's Autobase is ready, since its keys core is encrypted with the room's key, as the
// room's files are
class KeyBox {
  constructor(room, prekeys) {
    this.room = room
    this.prekeys = prekeys
    this.core = room.store.get({ name: 'key-box', encryption: room.base.encryptionKey })
    this.cores = new Map() // keys core key (hex) -> the others' cores, opened to read copies
    this.waiting = new Set() // ids of messages whose copy is being looked for
    this.now = () => Date.now()
    this.closed = false
    this._ticking = Promise.resolve()
    this._timer = null
    this._ontick = () => this.tick().catch(noop)
  }

  // Its keys core, and a prekey in the room before the first message this device sends (publish:
  // false leaves that to the room, once it can reach its members: Room#_open)
  async open({ publish = true } = {}) {
    await this.prekeys.load()
    await this.core.ready()
    await this.prekeys.rotate(this.now())
    if (publish) await this.publish()
  }

  // From now on: a new prekey a day, published once this device can write, and private halves
  // destroyed once they're done
  start() {
    this.room.base.on('writable', this._ontick)
    this._timer = setInterval(this._ontick, HOUR)
    this._timer.unref() // never what keeps a phone's worker from going idle
    return this.tick()
  }

  // One at a time; one that fails leaves the next one to try again
  tick() {
    const run = this._ticking.then(async () => {
      if (this.closed) return
      await this.prekeys.rotate(this.now())
      await this.publish()
      await this.room.messageKeys.settled() // which messages are locked here, before any prekey goes
      await this.expire()
    })
    this._ticking = run.catch(noop)
    return run
  }

  // This device's newest prekey in the room, signed by its identity, unless it's there already.
  // Resolves with whether it wrote one
  async publish() {
    const room = this.room
    const pair = this.prekeys.newest
    if (!room.base.writable || room.base.lost > 0) return false // lost.js
    const writer = room.base.local.key
    const current = await room.base.view.get('@capy/prekeys', { writer })
    if (current && b4a.equals(current.prekey, pair.publicKey)) return false
    const fields = { writer, prekey: pair.publicKey, core: this.core.key, at: pair.at }
    const data = { ...fields, key: room.identity.key }
    data.proof = room.identity.sign(signable.prekey(room.hex, data))
    try {
      await room.base.append(Dispatch.encode('@capy/set-prekey', data))
    } catch {
      return false // the room stopped letting this device write meanwhile (a removed device)
    }
    return true
  }

  // Wraps a message's secret to every other device's newest prekey and appends the copies to
  // this device's keys core. Resolves with the block's place there, or null with nobody to wrap to
  async wrap(id, secret) {
    const list = []
    for (const target of await this.targets(this.now())) {
      const box = wrap(secret, target.prekey)
      if (box) list.push({ prekey: target.prekey, box })
    }
    if (list.length === 0) return null
    const { length } = await this.core.append(encodeBlock({ id, copies: list }))
    return length - 1
  }

  // The prekeys a message sent now goes to: the newest of each device still in the room, but this
  // one's, whose identity the owner doesn't keep out, made within LIFETIME and not dated ahead.
  // This identity's other devices first, then the most recent, MAX_COPIES at most. `only` (an
  // async test of a prekey) keeps some of them before that cut: a report's.
  // `self` takes this device's own prekey too (an owner's report in a room with no admin).
  // `max` moves the cut: a watch's pushes (watchpush.js) take a few of each person woken, however
  // many people that is
  async targets(now, { only = null, self = false, max = MAX_COPIES } = {}) {
    const room = this.room
    const banned = await room.people.getBanned()
    const me = room.base.local.key
    const found = []
    for await (const prekey of room.base.view.find('@capy/prekeys', {})) {
      if ((!self && b4a.equals(prekey.writer, me)) || banned.has(hex(prekey.key))) continue
      if (prekey.at > now + FUTURE || now - prekey.at >= LIFETIME) continue
      if (!(await isWriter(room.base, prekey.writer))) continue
      // Never to a device its account removed since, whose writer Autobase may keep
      const signed = signable.prekey(room.hex, prekey)
      if (await revokedIn(room.base.view, prekey.proof, signed, prekey.key)) continue
      if (only && !(await only(prekey))) continue
      found.push(prekey)
    }
    const mine = (prekey) => (b4a.equals(prekey.key, room.identity.key) ? 1 : 0)
    found.sort((a, b) => mine(b) - mine(a) || b.at - a.at)
    return found.slice(0, max)
  }

  // Looks for this device's copy of each of these sealed messages in its author's keys core,
  // from whoever has the block: the author, any member or a blind peer. One whose block isn't
  // here waits for it in the background, until the room closes. an edit's secret is
  // looked for the same way, as { id: its key id, info: { from: the editing writer, wrapped } }
  seek(messages) {
    for (const message of messages) {
      if (this.closed || this.waiting.size >= MAX_WAITING) return
      if (this.waiting.has(message.id) || !isPlace(message.info.wrapped)) continue
      if (message.info.from === hex(this.room.base.local.key)) continue // this device wrote it
      this.waiting.add(message.id)
      const done = () => this.waiting.delete(message.id)
      this._seek(message).then(done, done)
    }
  }

  async _seek(message) {
    const room = this.room
    const writer = b4a.from(message.info.from, 'hex')
    const prekey = await room.base.view.get('@capy/prekeys', { writer })
    if (!prekey) return
    const core = await this._coreOf(prekey.core)
    const block = decodeBlock(await core.get(message.info.wrapped))
    if (!block || block.id !== message.id) return
    for (const copy of block.copies) {
      const pair = this.prekeys.get(copy.prekey)
      const secret = pair && unwrap(copy.box, pair)
      if (secret) {
        await room.messageKeys.addKeys([{ id: message.id, secret }])
        return
      }
    }
  }

  // Another device's keys core, opened with the room's key; the blind peers get it too ('key-box')
  async _coreOf(key) {
    const id = hex(key)
    let core = this.cores.get(id)
    if (!core) {
      core = this.room.store.get({ key, encryption: this.room.base.encryptionKey })
      this.cores.set(id, core)
      await core.ready()
      this.room.emit('key-box', core)
    }
    await core.ready()
    return core
  }

  // A deleted message's copies: the block that held them is cleared on this device, if it holds
  // it and it is that message's block of copies. The key of the core is a member's word, so a
  // block of any other core (the room's view, someone's writer) is never touched. Resolves with
  // { blocks, bytes }: how many blocks it cleared, and their bytes (for the disk to give
  // them back, reclaim.js). Also an edit's, or what an edit replaced, as seek takes them
  async clear(message) {
    const none = { blocks: 0, bytes: 0 }
    const place = message.info.wrapped
    if (!isPlace(place)) return none
    const writer = b4a.from(message.info.from, 'hex')
    const prekey = await this.room.base.view.get('@capy/prekeys', { writer })
    if (!prekey) return none
    // Whether this device has the core is asked of the store's storage, as room.space._withCore does
    const store = this.room.store
    if (!(await store.storage.hasCore(crypto.discoveryKey(prekey.core)))) return none
    const core = store.get({ key: prekey.core, encryption: this.room.base.encryptionKey })
    try {
      await core.ready()
      if (!(await core.has(place))) return none
      const data = await core.get(place, { wait: false })
      const block = decodeBlock(data)
      if (!block || block.id !== message.id) return none
      await core.clear(place, place + 1)
      return { blocks: 1, bytes: data.byteLength }
    } finally {
      await core.close()
    }
  }

  // Destroys the private halves this device is done with: a prekey past LIFETIME (nobody wraps to
  // it any more) once no message of its window is still locked here, and any once HOLD is over.
  // Resolves with how many went
  async expire() {
    const now = this.now()
    const locked = this.room.messageKeys.missingKeys().map(timeOf)
    const done = this.prekeys.list.filter((pair) => {
      if (now < pair.at + LIFETIME) return false
      if (now >= pair.at + LIFETIME + HOLD) return true
      const start = pair.at - SKEW
      const end = pair.at + LIFETIME + SKEW
      return !locked.some((at) => at >= start && at < end)
    })
    if (done.length > 0) await this.prekeys.destroy(done)
    return done.length
  }

  // Every keys core this device has open: its own and the others'
  allCores() {
    return [this.core, ...this.cores.values()]
  }

  async close() {
    this.closed = true
    clearInterval(this._timer)
    this.room.base.off('writable', this._ontick)
    await this._ticking
    for (const core of this.cores.values()) await core.close()
    await this.core.close()
    await this.prekeys.close()
  }
}

// Whether a writer is still in the room's Autobase (a ban or a removed device takes it out).
// The docs list no such call: Autobase 7's `system.get` (lib/system.js) answers it. Its system
// view can be closing while Autobase moves to a new one: then the device gets no copy, and reads
// the message the 9.2 way
async function isWriter(base, key) {
  try {
    const info = await base.system.get(key)
    return info !== null && !info.isRemoved
  } catch {
    return false
  }
}

// A sealed message's place in its author's keys core, as its signed info says it
function isPlace(place) {
  return Number.isSafeInteger(place) && place >= 0
}

// When a message was sent, from its id ('<15-digit ms>-<hex>')
function timeOf(id) {
  return Number(id.slice(0, 15))
}

function hex(key) {
  return b4a.toString(key, 'hex')
}

function noop() {}

// A prekey record, in apply (route @capy/set-prekey): its shape and sizes, from the writer it
// names (a device publishes its own only), signed by the identity it names over this room,
// never in a secure room, nor from someone the room keeps out: nobody wraps to them
// anyway (targets), and a writer a ban missed can't put a new one in. The room keeps the newest
// one per writer, always the same identity's and with the same keys core
async function applyPreKey(data, context, roomKey) {
  if (!record.prekey(data) || !b4a.equals(data.writer, context.from)) return
  // Nor from a lineage the room keeps revoked: a device its account removed (lineage.js)
  if (!(await signedIn(context.view, data.proof, signable.prekey(roomKey, data), data.key))) return
  if (await context.view.findOne('@capy/room-settings', {})) return // a secure room
  const ban = await context.view.get('@capy/bans', { target: data.key })
  if (ban && ban.banned) return
  const current = await context.view.get('@capy/prekeys', { writer: data.writer })
  if (current) {
    if (!b4a.equals(current.key, data.key) || !b4a.equals(current.core, data.core)) return
    if (!replaces(current, data)) return
  }
  await context.view.insert('@capy/prekeys', data)
}

module.exports = {
  KeyBox,
  PreKeys,
  applyPreKey,
  encodeBlock,
  decodeBlock,
  wrap,
  unwrap,
  isWriter,
  ROTATE,
  LIFETIME,
  HOLD,
  SKEW,
  MAX_COPIES,
  MAX_LOCAL,
  MAX_WAITING
}
