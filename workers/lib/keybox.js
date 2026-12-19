const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const c = require('compact-encoding')
const fs = require('fs')
const Dispatch = require('../../spec/dispatch')
const { signable } = require('./identity')
const { signedIn, revokedIn } = require('./lineage')
const { WholeFile } = require('@ciranda/tombstone')
const { editKeyOf } = require('./shred')
const { record, replaces, isMessageId, FUTURE } = require('./checks')

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const ROTATE = DAY
const LIFETIME = 30 * DAY
const HOLD = 30 * DAY
const SKEW = DAY
const MAX_COPIES = 128
const MAX_LOCAL = 64
const MAX_WAITING = 1024
const SEALED = 32 + 48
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

// libsodium refuses a low-order point, so sealing to such a key yields null
function wrap(secret, prekey) {
  try {
    return crypto.encrypt(secret, prekey)
  } catch {
    return null
  }
}

function unwrap(box, pair) {
  return crypto.decrypt(box, pair)
}

class PreKeys {
  constructor(file = null) {
    this.file = file
    this.list = []
    this._saver = new WholeFile(file, () => this._data())
  }

  async load() {
    if (!this.file) return
    let saved = null
    try {
      saved = JSON.parse(await fs.promises.readFile(this.file, 'utf8'))
    } catch {
      return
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

  async rotate(now) {
    const newest = this.newest
    if (newest && now - newest.at < ROTATE) return null
    const pair = { ...crypto.encryptionKeyPair(), at: now }
    this.list.push(pair)
    await this.destroy(this.list.slice(0, Math.max(0, this.list.length - MAX_LOCAL)))
    return pair
  }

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

class KeyBox {
  constructor(room, prekeys) {
    this.room = room
    this.prekeys = prekeys
    this.core = room.store.get({ name: 'key-box', encryption: room.base.encryptionKey })
    this.cores = new Map()
    this.waiting = new Set()
    this.now = () => Date.now()
    this.closed = false
    this._ticking = Promise.resolve()
    this._timer = null
    this._ontick = () => this.tick().catch(noop)
  }

  async open({ publish = true } = {}) {
    await this.prekeys.load()
    await this.core.ready()
    await this.prekeys.rotate(this.now())
    if (publish) await this.publish()
  }

  start() {
    this.room.base.on('writable', this._ontick)
    this._timer = setInterval(this._ontick, HOUR)
    this._timer.unref()
    return this.tick()
  }

  tick() {
    const run = this._ticking.then(async () => {
      if (this.closed) return
      await this.prekeys.rotate(this.now())
      await this.publish()
      await this.room.messageKeys.settled()
      await this.expire()
    })
    this._ticking = run.catch(noop)
    return run
  }

  async publish() {
    const room = this.room
    const pair = this.prekeys.newest
    if (!room.base.writable || room.base.lost > 0) return false
    const writer = room.base.local.key
    const current = await room.base.view.get('@capy/prekeys', { writer })
    if (current && b4a.equals(current.prekey, pair.publicKey)) return false
    const fields = { writer, prekey: pair.publicKey, core: this.core.key, at: pair.at }
    const data = { ...fields, key: room.identity.key }
    data.proof = room.identity.sign(signable.prekey(room.hex, data))
    try {
      await room.base.append(Dispatch.encode('@capy/set-prekey', data))
    } catch {
      return false
    }
    return true
  }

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

  async targets(now, { only = null, self = false, max = MAX_COPIES } = {}) {
    const room = this.room
    const banned = await room.people.getBanned()
    const me = room.base.local.key
    const found = []
    for await (const prekey of room.base.view.find('@capy/prekeys', {})) {
      if ((!self && b4a.equals(prekey.writer, me)) || banned.has(hex(prekey.key))) continue
      if (prekey.at > now + FUTURE || now - prekey.at >= LIFETIME) continue
      if (!(await isWriter(room.base, prekey.writer))) continue
      const signed = signable.prekey(room.hex, prekey)
      if (await revokedIn(room.base.view, prekey.proof, signed, prekey.key)) continue
      if (only && !(await only(prekey))) continue
      found.push(prekey)
    }
    const mine = (prekey) => (b4a.equals(prekey.key, room.identity.key) ? 1 : 0)
    found.sort((a, b) => mine(b) - mine(a) || b.at - a.at)
    return found.slice(0, max)
  }

  seek(messages) {
    for (const message of messages) {
      if (this.closed || this.waiting.size >= MAX_WAITING) return
      if (this.waiting.has(message.id) || !isPlace(message.info.wrapped)) continue
      if (message.info.from === hex(this.room.base.local.key)) continue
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

  async clear(message) {
    const none = { blocks: 0, bytes: 0 }
    const place = message.info.wrapped
    if (!isPlace(place)) return none
    const writer = b4a.from(message.info.from, 'hex')
    const prekey = await this.room.base.view.get('@capy/prekeys', { writer })
    if (!prekey) return none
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

async function isWriter(base, key) {
  try {
    const info = await base.system.get(key)
    return info !== null && !info.isRemoved
  } catch {
    return false
  }
}

function isPlace(place) {
  return Number.isSafeInteger(place) && place >= 0
}

function timeOf(id) {
  return Number(id.slice(0, 15))
}

function hex(key) {
  return b4a.toString(key, 'hex')
}

function noop() {}

async function applyPreKey(data, context, roomKey) {
  if (!record.prekey(data) || !b4a.equals(data.writer, context.from)) return
  if (!(await signedIn(context.view, data.proof, signable.prekey(roomKey, data), data.key))) return
  if (await context.view.findOne('@capy/room-settings', {})) return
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
