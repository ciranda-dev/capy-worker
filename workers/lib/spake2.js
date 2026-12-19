const sodium = require('sodium-universal')
const b4a = require('b4a')

// SPAKE2 (RFC 9382) over edwards25519 with SHA-256, HKDF and HMAC, the ciphersuite of the RFC's
// Table 1: how the device that keeps the words and an Apple Watch agree on a key from the short
// code the watch shows (docs/LINKING.md; watchlink.js runs it through the link's
// mailbox, watchchannel.js). The same protocol as the reference capy-watch's gateway had (its
// gateway/lib/spake2.js, in its history at 886f9cd), which made the vectors test/spake2.js
// replays byte for byte (test/fixtures/spake2.json), written again here from sodium-universal's
// public functions alone (sodium-native in Bare and Node): the Ed25519 group operations, SHA-256
// and argon2id. libsodium has HMAC-SHA256 and HKDF-SHA256, but sodium-native 5.2.0 binds neither,
// so both are written below from RFC 2104 and RFC 5869 over its SHA-256 (test/spake2.js checks
// them against the RFCs' own cases).
//
// The roles: the watch is A (it shows the code and goes first, with M), this device is B
// (with N). The password is the code's six characters, stretched by argon2id with a salt bound to
// the nameplate, then reduced mod the group's order: w (RFC 9382).
//
// The six characters are Crockford's base32 (0-9, A-Z without I, L, O and U), not z32: z32's `1`,
// `i` and `o` are easy to take for one another on a watch's screen. What is typed is read in any
// case, without spaces or dashes, O as 0 and I or L as 1, and the password is the six characters
// in lower case. Every code both alphabets have stretches to the bytes it did with z32, so the
// gateway's vectors (z32 codes that are Crockford codes too) still hold.

// RFC 9382 section 6, for edwards25519 (compressed points, RFC 8032)
const M = b4a.from('d048032c6ea0b6d697ddc2e86bda85a33adac920f1bf18e1b0c6d166a5cecdaf', 'hex')
const N = b4a.from('d3bfb518f44f3430f29d0c92af503865a1ed3281dc69b35dd868ba85f886c4ab', 'hex')
const COFACTOR = 8
const POINT = 32 // sodium.crypto_core_ed25519_BYTES
const SCALAR = 32 // sodium.crypto_core_ed25519_SCALARBYTES
const IDENTITY = b4a.from('01'.padEnd(64, '0'), 'hex') // the group's neutral element

// The protocol's constants: the watch's kit and the gateway's vectors use exactly these
const ARGON2 = { opslimit: 3, memlimit: 16 * 1024 * 1024, outputBytes: 64 }
const SECRET_LENGTH = 6 // characters: 30 bits
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz' // Crockford's, in lower case
// Wire constants from when capy-watch was pear-watch: renaming them would break every link
const CONTEXT = 'pear-watch/link/v1'
const IDS = { A: 'pear-watch/watch', B: 'pear-watch/words-device' }

class Spake2Error extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

// SHA-256, HMAC (RFC 2104) and HKDF (RFC 5869) -------------------------------------------------

function sha256(...parts) {
  const state = b4a.alloc(sodium.crypto_hash_sha256_STATEBYTES)
  const out = b4a.alloc(32)
  sodium.crypto_hash_sha256_init(state)
  for (const part of parts) sodium.crypto_hash_sha256_update(state, part)
  sodium.crypto_hash_sha256_final(state, out)
  return out
}

const BLOCK = 64 // SHA-256's block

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

// Salt null or empty: HashLen zeros (RFC 5869)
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

// The group ---------------------------------------------------------------------------------

// 32 bytes, a canonical encoding of a point on the curve in the prime-order subgroup, not of small
// order (libsodium's check), and not the identity
function isValidPoint(p) {
  return (
    b4a.isBuffer(p) &&
    p.byteLength === POINT &&
    !b4a.equals(p, IDENTITY) &&
    sodium.crypto_core_ed25519_is_valid_point(p)
  )
}

// libsodium refuses a point off the main subgroup, a zero scalar and an identity result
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
  sodium.crypto_scalarmult_ed25519_base_noclamp(out, scalar) // a scalar isScalar took: never 0
  return out
}

// sodium-native's add and sub don't say when a point is no point (they return nothing either
// way), so every point handed to them is a constant, a result of the above, or checked first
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

// h·P by doublings (h = 8): the cofactor RFC 9382 3.3 clears in K = h·x·(pB − w·N)
function clearCofactor(p) {
  let out = p
  for (let h = 1; h < COFACTOR; h *= 2) out = add(out, out)
  return out
}

// A canonical, non-zero scalar (s < L: reducing it changes nothing)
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
  sodium.crypto_core_ed25519_scalar_random(x) // uniform in [1, L)
  return x
}

// The code ----------------------------------------------------------------------------------

// The six characters as typed: any case, spaces and dashes left out, O read as 0 and I or L as 1.
// The password they make: the six in lower case
function normalizeSecret(secret) {
  if (typeof secret !== 'string') throw new Spake2Error('BAD_SECRET', 'The code must be text')
  const text = secret.toLowerCase().replace(/[\s-]/g, '').replace(/o/g, '0').replace(/[il]/g, '1')
  if (text.length !== SECRET_LENGTH || ![...text].every((ch) => ALPHABET.includes(ch))) {
    throw new Spake2Error('BAD_SECRET', 'The code is six letters and digits')
  }
  return text
}

// The four digits the watch shows, as typed (spaces left out)
function normalizeNameplate(nameplate) {
  const text = typeof nameplate === 'string' ? nameplate.replace(/\s/g, '') : ''
  if (!/^[0-9]{4}$/.test(text)) throw new Spake2Error('BAD_NAMEPLATE', 'The number is four digits')
  return text
}

// argon2id's 16-byte salt, bound to the protocol and the mailbox
function saltOf(nameplate) {
  return sha256(b4a.from(CONTEXT + '/salt\n' + normalizeNameplate(nameplate))).subarray(0, 16)
}

// The AAD the confirmation keys take: the mailbox's name
function aadOf(nameplate) {
  return b4a.from(CONTEXT + ' nameplate ' + normalizeNameplate(nameplate))
}

// w = argon2id(password, salt) mod L, little endian, on libsodium's own thread (a phone's worker
// doesn't stop for it); `params` only for a test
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

// The same, at once: for the vectors (link-gen.js) and the tests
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

// 64 bytes mod L (64 bits more than L needs, RFC 9382). A zero w (probability 2^-252) would
// make every share x·P alone: it is refused
function reduce(stretched) {
  const w = b4a.alloc(SCALAR)
  sodium.crypto_core_ed25519_scalar_reduce(w, stretched)
  sodium.sodium_memzero(stretched)
  if (sodium.sodium_is_zero(w, SCALAR)) throw new Spake2Error('BAD_SECRET', 'w is zero')
  return w
}

// The protocol, as pure functions (the vectors fix x and y through these) ---------------------

function sides(role) {
  if (role === 'A') return { mine: M, theirs: N }
  if (role === 'B') return { mine: N, theirs: M }
  throw new Spake2Error('BAD_ARGUMENT', 'role must be A or B')
}

// pA = x·P + w·M (A), pB = y·P + w·N (B)
function share(role, w, x) {
  const { mine } = sides(role)
  if (!isScalar(w) || !isScalar(x)) throw new Spake2Error('INVALID_SCALAR', 'Not a scalar')
  return add(mulBase(x), mul(w, mine))
}

// K = h·x·(pB − w·N) (A), h·y·(pA − w·M) (B). Refuses a peer share that is no element of the
// prime-order group (or the identity, or of small order), one that cancels to the identity, and
// an identity K
function sharedElement(role, w, x, peerShare) {
  const { theirs } = sides(role)
  if (!isValidPoint(peerShare)) throw new Spake2Error('INVALID_POINT', 'Not a valid share')
  const t = sub(peerShare, mul(w, theirs))
  if (b4a.equals(t, IDENTITY)) throw new Spake2Error('INVALID_POINT', 'The share cancels out')
  return mul(x, clearCofactor(t)) // libsodium refuses an identity K
}

function len8(n) {
  const out = b4a.alloc(8)
  new DataView(out.buffer, out.byteOffset, 8).setBigUint64(0, BigInt(n), true)
  return out
}

// w as TT carries it: big endian, 32 bytes
function bigEndian(scalar) {
  return b4a.from(scalar).reverse()
}

// TT = len(A)‖A ‖ len(B)‖B ‖ len(pA)‖pA ‖ len(pB)‖pB ‖ len(K)‖K ‖ len(w)‖w, each length 8 bytes
// little endian (RFC 9382)
function transcript({ idA, idB, pA, pB, K, w }) {
  const parts = []
  for (const part of [idA, idB, pA, pB, K, w].map(toBuffer)) parts.push(len8(part.byteLength), part)
  return b4a.concat(parts)
}

// Ke‖Ka = Hash(TT); KcA‖KcB = HKDF(Ka, nil, "ConfirmationKeys"‖AAD, 32); cA = HMAC(KcA, TT),
// cB = HMAC(KcB, TT) (RFC 9382 section 4)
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

// The 32-byte PSK the link's Noise handshake takes (watchlink.js): HKDF-SHA256 of Ke
function noisePsk(Ke) {
  return hkdf(Ke, null, b4a.from(CONTEXT + '/noise-psk'), 32)
}

// One side of one run, single use: start, finish, verify, each once and in that order. Ke comes
// out of verify only when the peer's confirmation matches; every secret is zeroed as the run ends.
// opts: idA, idB and aad (the protocol's by default), and x, a fixed scalar for the vectors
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

  // This side's share, to post
  start() {
    if (this.state !== 'new') throw new Spake2Error('BAD_STATE', 'Already started')
    this.message = share(this.role, this.w, this.x)
    this.state = 'started'
    return this.message
  }

  // The peer's share in, this side's confirmation out. Ke stays in until verify passes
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
      this.destroy() // x and w too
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

  // The peer's confirmation: Ke when it matches, null when not. Either way the run is over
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
