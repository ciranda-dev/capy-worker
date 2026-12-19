const c = require('compact-encoding')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { wrap, unwrap } = require('./keybox')

const VERSION = 1
const SLOTS = 3
const BOX = 32 + 48
const SECRET = 32
const MAX_BOXES = 16

const box = c.fixed(BOX)
const boxes = c.array(box)
const encoding = {
  preencode(state, m) {
    c.uint.preencode(state, VERSION)
    c.uint.preencode(state, m.index)
    boxes.preencode(state, m.boxes)
  },
  encode(state, m) {
    c.uint.encode(state, VERSION)
    c.uint.encode(state, m.index)
    boxes.encode(state, m.boxes)
  },
  decode(state) {
    if (c.uint.decode(state) !== VERSION) throw new Error('Not a watch push')
    return { index: c.uint.decode(state), boxes: boxes.decode(state) }
  }
}

function extraOf(secret, prekeys, index) {
  if (!b4a.isBuffer(secret) || secret.byteLength !== SECRET) return null
  if (!Number.isSafeInteger(index) || index < 0) return null
  const real = []
  for (const prekey of prekeys) {
    if (real.length === SLOTS) break
    const sealed = wrap(secret, prekey)
    if (sealed) real.push(sealed)
  }
  if (real.length === 0) return null
  const all = [...real]
  while (all.length < SLOTS) all.push(decoy())
  return c.encode(encoding, { index, boxes: shuffled(all) })
}

function extrasFor({ secret, targets, index }) {
  const byIdentity = new Map()
  for (const target of targets) {
    const identity = b4a.toString(target.key, 'hex')
    if (!byIdentity.has(identity)) byIdentity.set(identity, [])
    byIdentity.get(identity).push(target.prekey)
  }
  const extras = new Map()
  for (const [identity, prekeys] of byIdentity) {
    const extra = extraOf(secret, prekeys, index)
    if (extra) extras.set(identity, extra)
  }
  return extras
}

function openExtra(buffer) {
  if (!b4a.isBuffer(buffer)) return null
  let extra = null
  try {
    extra = c.decode(encoding, buffer)
  } catch {
    return null
  }
  return extra.boxes.length > MAX_BOXES ? null : extra
}

function secretIn(extra, pairs) {
  for (const sealed of extra.boxes) {
    for (const pair of pairs) {
      const secret = unwrap(sealed, pair)
      if (secret) return secret
    }
  }
  return null
}

function decoy() {
  return crypto.encrypt(crypto.randomBytes(SECRET), crypto.encryptionKeyPair().publicKey)
}

function shuffled(list) {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) {
    const j = below(i + 1)
    const swap = out[i]
    out[i] = out[j]
    out[j] = swap
  }
  return out
}

function below(n) {
  const bytes = crypto.randomBytes(4)
  return ((bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) >>> 0) % n
}

module.exports = { extraOf, extrasFor, openExtra, secretIn, VERSION, SLOTS, BOX }
