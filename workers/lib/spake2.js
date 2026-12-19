const sodium = require('sodium-universal')
const b4a = require('b4a')

const M = b4a.from('d048032c6ea0b6d697ddc2e86bda85a33adac920f1bf18e1b0c6d166a5cecdaf', 'hex')
const N = b4a.from('d3bfb518f44f3430f29d0c92af503865a1ed3281dc69b35dd868ba85f886c4ab', 'hex')
const COFACTOR = 8
const POINT = 32
const SCALAR = 32
const IDENTITY = b4a.from('01'.padEnd(64, '0'), 'hex')

const ARGON2 = { opslimit: 3, memlimit: 16 * 1024 * 1024, outputBytes: 64 }
const SECRET_LENGTH = 6
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'
// wire constants: renaming them would break every existing link
const CONTEXT = 'pear-watch/link/v1'
const IDS = { A: 'pear-watch/watch', B: 'pear-watch/words-device' }

class Spake2Error extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function sha256(...parts) {
  const state = b4a.alloc(sodium.crypto_hash_sha256_STATEBYTES)
  const out = b4a.alloc(32)
  sodium.crypto_hash_sha256_init(state)
  for (const part of parts) sodium.crypto_hash_sha256_update(state, part)
  sodium.crypto_hash_sha256_final(state, out)
  return out
}

const BLOCK = 64

function hmac(key, ...parts) {
  const k = b4a.alloc(BLOCK)
  if (key.byteLength > BLOCK) k.set(sha256(key))
  else k.set(key)
  const inner = b4a.alloc(BLOCK)
  const outer = b4a.alloc(BLOCK)
  for (let i = 0; i < BLOCK; i++) {
    inner[i] = k[i] ^ 0x36
    outer[i] = k[i] ^ 0x5c
  }
  const out = sha256(outer, sha256(inner, ...parts))
  sodium.sodium_memzero(k)
  sodium.sodium_memzero(inner)
  sodium.sodium_memzero(outer)
  return out
}

function hkdfExtract(salt, ikm) {
  return hmac(salt && salt.byteLength > 0 ? salt : b4a.alloc(32), ikm)
}

function hkdfExpand(prk, info, length) {
  if (length > 255 * 32) throw new Spake2Error('BAD_ARGUMENT', 'HKDF can’t give that many bytes')
  const out = b4a.alloc(length)
  let block = b4a.alloc(0)
  for (let i = 1, at = 0; at < length; i++, at += 32) {
    block = hmac(prk, block, info, b4a.from([i]))
    out.set(block.subarray(0, Math.min(32, length - at)), at)
  }
  return out
}

function hkdf(ikm, salt, info, length) {
  const prk = hkdfExtract(salt, ikm)
  const out = hkdfExpand(prk, info, length)
  sodium.sodium_memzero(prk)
  return out
}

function isValidPoint(p) {
  return (
    b4a.isBuffer(p) &&
    p.byteLength === POINT &&
    !b4a.equals(p, IDENTITY) &&
    sodium.crypto_core_ed25519_is_valid_point(p)
  )
}

function mul(scalar, point) {
  const out = b4a.alloc(POINT)
  try {
    sodium.crypto_scalarmult_ed25519_noclamp(out, scalar, point)
  } catch {
    throw new Spake2Error('INVALID_POINT', 'The multiplication was refused')
  }
  return out
}

function mulBase(scalar) {
  const out = b4a.alloc(POINT)
  sodium.crypto_scalarmult_ed25519_base_noclamp(out, scalar)
  return out
}

function add(p, q) {
  const out = b4a.alloc(POINT)
  sodium.crypto_core_ed25519_add(out, p, q)
  return out
}

function sub(p, q) {
  const out = b4a.alloc(POINT)
  sodium.crypto_core_ed25519_sub(out, p, q)
  return out
}

function clearCofactor(p) {
  let out = p
  for (let h = 1; h < COFACTOR; h *= 2) out = add(out, out)
  return out
}

function isScalar(s) {
  if (!b4a.isBuffer(s) || s.byteLength !== SCALAR || sodium.sodium_is_zero(s, SCALAR)) return false
  const wide = b4a.alloc(64)
  wide.set(s)
  const reduced = b4a.alloc(SCALAR)
  sodium.crypto_core_ed25519_scalar_reduce(reduced, wide)
  return b4a.equals(reduced, s)
}

function randomScalar() {
  const x = b4a.alloc(SCALAR)
  sodium.crypto_core_ed25519_scalar_random(x)
  return x
}

function normalizeSecret(secret) {
  if (typeof secret !== 'string') throw new Spake2Error('BAD_SECRET', 'The code must be text')
  const text = secret.toLowerCase().replace(/[\s-]/g, '').replace(/o/g, '0').replace(/[il]/g, '1')
  if (text.length !== SECRET_LENGTH || ![...text].every((ch) => ALPHABET.includes(ch))) {
    throw new Spake2Error('BAD_SECRET', 'The code is six letters and digits')
  }
  return text
}

function normalizeNameplate(nameplate) {
  const text = typeof nameplate === 'string' ? nameplate.replace(/\s/g, '') : ''
  if (!/^[0-9]{4}$/.test(text)) throw new Spake2Error('BAD_NAMEPLATE', 'The number is four digits')
  return text
}

function saltOf(nameplate) {
  return sha256(b4a.from(CONTEXT + '/salt\n' + normalizeNameplate(nameplate))).subarray(0, 16)
}

function aadOf(nameplate) {
  return b4a.from(CONTEXT + ' nameplate ' + normalizeNameplate(nameplate))
}

async function passwordScalar(secret, nameplate, params = ARGON2) {
  const password = b4a.from(normalizeSecret(secret))
  const salt = saltOf(nameplate)
  const stretched = b4a.alloc(params.outputBytes)
  try {
    await sodium.crypto_pwhash_async(
      stretched,
      password,
      salt,
      params.opslimit,
      params.memlimit,
      sodium.crypto_pwhash_ALG_ARGON2ID13
    )
  } finally {
    sodium.sodium_memzero(password)
  }
  return reduce(stretched)
}

function passwordScalarSync(secret, nameplate, params = ARGON2) {
  const password = b4a.from(normalizeSecret(secret))
  const stretched = b4a.alloc(params.outputBytes)
  sodium.crypto_pwhash(
    stretched,
    password,
    saltOf(nameplate),
    params.opslimit,
    params.memlimit,
    sodium.crypto_pwhash_ALG_ARGON2ID13
  )
  sodium.sodium_memzero(password)
  return reduce(stretched)
}

// a zero w would make every share x·P alone, so it is refused
function reduce(stretched) {
  const w = b4a.alloc(SCALAR)
  sodium.crypto_core_ed25519_scalar_reduce(w, stretched)
  sodium.sodium_memzero(stretched)
  if (sodium.sodium_is_zero(w, SCALAR)) throw new Spake2Error('BAD_SECRET', 'w is zero')
  return w
}

function sides(role) {
  if (role === 'A') return { mine: M, theirs: N }
  if (role === 'B') return { mine: N, theirs: M }
  throw new Spake2Error('BAD_ARGUMENT', 'role must be A or B')
}

function share(role, w, x) {
  const { mine } = sides(role)
  if (!isScalar(w) || !isScalar(x)) throw new Spake2Error('INVALID_SCALAR', 'Not a scalar')
  return add(mulBase(x), mul(w, mine))
}

function sharedElement(role, w, x, peerShare) {
  const { theirs } = sides(role)
  if (!isValidPoint(peerShare)) throw new Spake2Error('INVALID_POINT', 'Not a valid share')
  const t = sub(peerShare, mul(w, theirs))
  if (b4a.equals(t, IDENTITY)) throw new Spake2Error('INVALID_POINT', 'The share cancels out')
  return mul(x, clearCofactor(t))
}

function len8(n) {
  const out = b4a.alloc(8)
  new DataView(out.buffer, out.byteOffset, 8).setBigUint64(0, BigInt(n), true)
  return out
}

function bigEndian(scalar) {
  return b4a.from(scalar).reverse()
}

function transcript({ idA, idB, pA, pB, K, w }) {
  const parts = []
  for (const part of [idA, idB, pA, pB, K, w].map(toBuffer)) parts.push(len8(part.byteLength), part)
  return b4a.concat(parts)
}

function keySchedule(tt, aad) {
  const hash = sha256(tt)
  const Ke = b4a.from(hash.subarray(0, 16))
  const Ka = b4a.from(hash.subarray(16, 32))
  const kc = hkdf(Ka, null, b4a.concat([b4a.from('ConfirmationKeys'), toBuffer(aad)]), 32)
  const KcA = b4a.from(kc.subarray(0, 16))
  const KcB = b4a.from(kc.subarray(16, 32))
  sodium.sodium_memzero(kc)
  return { hash, Ke, Ka, KcA, KcB, confA: hmac(KcA, tt), confB: hmac(KcB, tt) }
}

function toBuffer(x) {
  return typeof x === 'string' ? b4a.from(x) : x
}

function noisePsk(Ke) {
  return hkdf(Ke, null, b4a.from(CONTEXT + '/noise-psk'), 32)
}

class Spake2 {
  constructor(role, w, { idA = IDS.A, idB = IDS.B, aad = b4a.alloc(0), x = null } = {}) {
    sides(role)
    if (!isScalar(w)) throw new Spake2Error('INVALID_SCALAR', 'Not a scalar')
    this.role = role
    this.w = b4a.from(w)
    this.idA = toBuffer(idA)
    this.idB = toBuffer(idB)
    this.aad = toBuffer(aad)
    this.x = x ? b4a.from(x) : randomScalar()
    this.message = null
    this.keys = null
    this.state = 'new'
  }

  start() {
    if (this.state !== 'new') throw new Spake2Error('BAD_STATE', 'Already started')
    this.message = share(this.role, this.w, this.x)
    this.state = 'started'
    return this.message
  }

  finish(peerShare) {
    if (this.state !== 'started') {
      throw new Spake2Error('BAD_STATE', 'Finish comes after start, once')
    }
    this.state = 'finishing'
    let K = null
    try {
      if (b4a.isBuffer(peerShare) && b4a.equals(peerShare, this.message)) {
        throw new Spake2Error('INVALID_POINT', 'The peer’s share is this side’s own')
      }
      K = sharedElement(this.role, this.w, this.x, peerShare)
    } catch (err) {
      this.destroy()
      throw err
    }
    sodium.sodium_memzero(this.x)
    const pA = this.role === 'A' ? this.message : peerShare
    const pB = this.role === 'A' ? peerShare : this.message
    const tt = transcript({ idA: this.idA, idB: this.idB, pA, pB, K, w: bigEndian(this.w) })
    this.keys = keySchedule(tt, this.aad)
    sodium.sodium_memzero(K)
    sodium.sodium_memzero(tt)
    this.state = 'finished'
    return b4a.from(this.role === 'A' ? this.keys.confA : this.keys.confB)
  }

  verify(peerConfirm) {
    if (this.state !== 'finished') {
      throw new Spake2Error('BAD_STATE', 'Verify comes after finish, once')
    }
    const expected = this.role === 'A' ? this.keys.confB : this.keys.confA
    const ok =
      b4a.isBuffer(peerConfirm) &&
      peerConfirm.byteLength === expected.byteLength &&
      sodium.sodium_memcmp(peerConfirm, expected)
    const Ke = ok ? b4a.from(this.keys.Ke) : null
    this.destroy()
    this.state = ok ? 'confirmed' : 'failed'
    return Ke
  }

  destroy() {
    if (this.keys) for (const key of Object.values(this.keys)) sodium.sodium_memzero(key)
    sodium.sodium_memzero(this.w)
    sodium.sodium_memzero(this.x)
    this.keys = null
    this.state = 'destroyed'
  }
}

module.exports = {
  Spake2,
  Spake2Error,
  M,
  N,
  IDENTITY,
  COFACTOR,
  ARGON2,
  IDS,
  CONTEXT,
  ALPHABET,
  SECRET_LENGTH,
  sha256,
  hmac,
  hkdf,
  hkdfExtract,
  hkdfExpand,
  isValidPoint,
  isScalar,
  mul,
  normalizeSecret,
  normalizeNameplate,
  saltOf,
  aadOf,
  passwordScalar,
  passwordScalarSync,
  reduce,
  share,
  sharedElement,
  clearCofactor,
  transcript,
  keySchedule,
  bigEndian,
  noisePsk
}
