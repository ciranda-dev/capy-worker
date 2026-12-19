// SPAKE2 (RFC 9382, edwards25519) as the words device runs it to link an Apple Watch.
// Checked against the RFCs' own cases where they have them (HMAC, HKDF, the key
// schedule), and byte for byte against capy-watch's cross-implementation vectors, which the
// gateway's reference made and the watch's Swift kit replays too (test/fixtures/spake2.json)
const test = require('brittle')
const b4a = require('b4a')
const vectors = require('./fixtures/spake2.json')
const rfc = require('./fixtures/rfc-vectors.json')
const spake2 = require('../workers/lib/spake2')

const {
  Spake2,
  M,
  N,
  IDS,
  ARGON2,
  ALPHABET,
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
} = spake2

const hex = (buffer) => b4a.toString(buffer, 'hex')
const bytes = (text) => b4a.from(text, 'hex')

test('should give RFC 4231’s HMAC-SHA256 and RFC 5869’s HKDF-SHA256', (t) => {
  for (const one of rfc.rfc4231) {
    t.is(hex(hmac(bytes(one.key), bytes(one.data))), one.mac, 'RFC 4231 case ' + one.case)
  }
  t.ok(
    rfc.rfc4231.some((one) => one.key.length > 128),
    'a key longer than the block is hashed first'
  )
  for (const one of rfc.rfc5869) {
    const salt = one.salt ? bytes(one.salt) : null
    const prk = hkdfExtract(salt, bytes(one.IKM))
    t.is(hex(prk), one.PRK)
    t.is(hex(hkdfExpand(prk, bytes(one.info), one.L)), one.OKM)
    t.is(hex(hkdf(bytes(one.IKM), salt, bytes(one.info), one.L)), one.OKM)
  }
  t.is(hex(hkdfExtract(b4a.alloc(0), b4a.from('k'))), hex(hkdfExtract(null, b4a.from('k'))))
  t.exception(() => hkdfExpand(b4a.alloc(32), b4a.alloc(0), 255 * 32 + 1), /that many bytes/)
  t.is(
    hex(sha256(b4a.from('abc'))),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  )
})

test('should keep RFC 9382’s key schedule, whatever the group', (t) => {
  for (const one of rfc.rfc9382P256) {
    const keys = keySchedule(bytes(one.TT), '')
    t.is(hex(keys.hash), one.Ke + one.Ka)
    t.is(hex(keys.Ke), one.Ke)
    t.is(hex(keys.Ka), one.Ka)
    t.is(hex(keys.KcA), one.KcA)
    t.is(hex(keys.KcB), one.KcB)
    t.is(hex(keys.confA), one['A conf'])
    t.is(hex(keys.confB), one['B conf'])
    // the transcript's layout: each part after its length, 8 bytes little endian
    const tt = transcript({
      idA: one.A,
      idB: one.B,
      pA: bytes(one.pA),
      pB: bytes(one.pB),
      K: bytes(one.K),
      w: bytes(one.w)
    })
    t.is(hex(tt), one.TT)
  }
})

test('should use the protocol’s constants', (t) => {
  t.is(hex(M), vectors.constants.M)
  t.is(hex(N), vectors.constants.N)
  t.ok(isValidPoint(M) && isValidPoint(N))
  t.is(IDS.A, vectors.constants.idA)
  t.is(IDS.B, vectors.constants.idB)
  t.is(spake2.CONTEXT, vectors.constants.context)
  t.is(spake2.COFACTOR, vectors.constants.cofactor)
  t.is(ARGON2.opslimit, vectors.constants.argon2id.opslimit)
  t.is(ARGON2.memlimit, vectors.constants.argon2id.memlimitBytes)
  t.is(ARGON2.outputBytes, vectors.constants.argon2id.outputBytes)
  t.is(ALPHABET, '0123456789abcdefghjkmnpqrstvwxyz', 'Crockford’s base32, in lower case')
  t.exception(() => share('C', b4a.alloc(32, 1), b4a.alloc(32, 1)), /role must be A or B/)
})

test('should read a code as typed: Crockford’s base32, in any case', (t) => {
  t.is(normalizeSecret('QK7M3X'), 'qk7m3x')
  t.is(normalizeSecret(' qk-7m 3x '), 'qk7m3x', 'spaces and dashes left out')
  t.is(normalizeSecret('OoIiLl'), '001111', 'O is 0, I and L are 1')
  t.is(normalizeSecret('0Z9VWY'), '0z9vwy')
  t.exception(() => normalizeSecret('QK7M3U'), /six letters and digits/, 'no U')
  t.exception(() => normalizeSecret('QK7M3'), /six letters and digits/)
  t.exception(() => normalizeSecret('QK7M3XX'), /six letters and digits/)
  t.exception(() => normalizeSecret('QK7M3!'), /six letters and digits/)
  t.exception(() => normalizeSecret(42), /must be text/)
  t.is(normalizeNameplate('4821'), '4821')
  t.is(normalizeNameplate(' 48 21 '), '4821')
  t.exception(() => normalizeNameplate('482'), /four digits/)
  t.exception(() => normalizeNameplate('48a1'), /four digits/)
  t.exception(() => normalizeNameplate(4821), /four digits/)
  for (const one of vectors.cases.filter((c) => c.password)) {
    t.is(
      normalizeSecret(one.password.secret),
      one.password.normalized,
      'the vectors’ codes read the same'
    )
    t.is(hex(saltOf(one.password.nameplate)), one.password.salt)
    t.is(b4a.toString(aadOf(one.password.nameplate)), one.aad)
  }
})

test('should stretch the code as the vectors do, on libsodium’s thread and at once', async (t) => {
  for (const one of vectors.cases.filter((c) => c.password)) {
    const { secret, nameplate } = one.password
    t.is(hex(passwordScalarSync(secret, nameplate)), one.w)
    t.is(hex(await passwordScalar(secret, nameplate)), one.w)
  }
  await t.exception(passwordScalar('QK7M3X', '4821', { ...ARGON2, opslimit: 0 }), /opslimit/)
  t.exception(() => reduce(b4a.alloc(64)), /w is zero/)
})

test('should make every value of the vectors’ four runs, on both sides', (t) => {
  for (const one of vectors.cases) {
    const w = bytes(one.w)
    const x = bytes(one.x)
    const y = bytes(one.y)
    t.is(hex(bigEndian(w)), one.wBigEndian)
    t.is(hex(mul(w, M)), one.wM, one.name + ': w·M')
    t.is(hex(mul(w, N)), one.wN)
    const pA = share('A', w, x)
    const pB = share('B', w, y)
    t.is(hex(pA), one.pA)
    t.is(hex(pB), one.pB)
    t.is(hex(sharedElement('A', w, x, pB)), one.K, 'A’s K')
    t.is(hex(sharedElement('B', w, y, pA)), one.K, 'B’s K')
    t.is(hex(clearCofactor(bytes(one.bSide.T))), one.bSide.hT)
    const tt = transcript({ idA: one.idA, idB: one.idB, pA, pB, K: bytes(one.K), w: bigEndian(w) })
    t.is(hex(tt), one.TT)
    const keys = keySchedule(tt, one.aad)
    t.is(hex(keys.hash), one.hashTT)
    t.is(hex(keys.Ke), one.Ke)
    t.is(hex(keys.Ka), one.Ka)
    t.is(hex(keys.KcA), one.KcA)
    t.is(hex(keys.KcB), one.KcB)
    t.is(hex(keys.confA), one.confA)
    t.is(hex(keys.confB), one.confB)
    t.is(hex(noisePsk(keys.Ke)), one.noisePsk)

    // The same through a run of each side, as watchlink.js uses it
    const opts = { idA: one.idA, idB: one.idB, aad: one.aad }
    const a = new Spake2('A', w, { ...opts, x })
    const b = new Spake2('B', w, { ...opts, x: y })
    t.is(hex(a.start()), one.pA)
    t.is(hex(b.start()), one.pB)
    const confA = a.finish(pB)
    const confB = b.finish(pA)
    t.is(hex(confA), one.confA)
    t.is(hex(confB), one.confB)
    t.is(hex(b.verify(confA)), one.Ke, 'B checks cA first')
    t.is(hex(a.verify(confB)), one.Ke, 'then A checks cB')
    t.is(a.state, 'confirmed')
    t.ok(b4a.equals(a.w, b4a.alloc(32)) && b4a.equals(a.x, b4a.alloc(32)), 'nothing secret is left')
    t.is(a.keys, null)
  }
})

test('should agree on Ke with the protocol’s ids and random scalars, and on nothing with a wrong code', (t) => {
  const w = passwordScalarSync('QK7M3X', '4821')
  const aad = aadOf('4821')
  const a = new Spake2('A', w, { aad })
  const b = new Spake2('B', w, { aad })
  const pA = a.start()
  const pB = b.start()
  const cA = a.finish(pB)
  const cB = b.finish(pA)
  const Ke = b.verify(cA)
  t.is(Ke.byteLength, 16)
  t.alike(a.verify(cB), Ke)

  const wrong = vectors.wrongPassword
  const wA = passwordScalarSync(wrong.secretA, wrong.nameplate)
  const wB = passwordScalarSync(wrong.secretB, wrong.nameplate)
  t.is(hex(wA), wrong.wA)
  t.is(hex(wB), wrong.wB)
  const A = new Spake2('A', wA, { aad: aadOf(wrong.nameplate), x: bytes(wrong.x) })
  const B = new Spake2('B', wB, { aad: aadOf(wrong.nameplate), x: bytes(wrong.y) })
  t.is(hex(A.start()), wrong.pA)
  t.is(hex(B.start()), wrong.pB)
  const confA = A.finish(bytes(wrong.pB))
  t.is(hex(confA), wrong.confAFromA)
  B.finish(bytes(wrong.pA))
  t.is(B.verify(confA), null, 'B refuses A’s confirmation: the mailbox burns')
  t.is(B.state, 'failed')
  t.exception(() => B.verify(confA), /after finish, once/)
})

test('should refuse a replayed share and its confirmation', (t) => {
  const one = vectors.cases.find((c) => c.name === vectors.replay.of)
  const w = bytes(one.w)
  const b = new Spake2('B', w, {
    idA: one.idA,
    idB: one.idB,
    aad: one.aad,
    x: bytes(vectors.replay.y)
  })
  t.is(hex(b.start()), vectors.replay.pB)
  b.finish(bytes(vectors.replay.replayedPA))
  t.is(b.verify(bytes(vectors.replay.replayedConfA)), null, 'a new y: the old cA fits nothing')
  const again = new Spake2('B', w, { idA: one.idA, idB: one.idB, aad: one.aad })
  again.start()
  again.finish(bytes(vectors.replay.replayedPA))
  t.is(again.verify(b4a.alloc(31)), null, 'a confirmation of another size')
})

test('should refuse every point that is no share', (t) => {
  const w = passwordScalarSync('QK7M3X', '4821')
  for (const one of vectors.invalidPoints.cases) {
    const point = bytes(one.hex)
    t.absent(isValidPoint(point), one.name + ': ' + one.why)
    const b = new Spake2('B', w)
    b.start()
    t.exception(() => b.finish(point), /Not a valid share/)
    t.is(b.state, 'destroyed')
  }
  t.absent(isValidPoint('d048'))
  // A share that cancels w·M out leaves the identity
  t.exception(() => sharedElement('B', w, b4a.alloc(32, 1), mul(w, M)), /cancels out/)
  // libsodium refuses a multiplication of a point of small order
  t.exception(() => mul(w, bytes(vectors.invalidPoints.cases[1].hex)), /refused/)
  // A reflection: our own share back
  const b = new Spake2('B', w)
  const mine = b.start()
  t.exception(() => b.finish(mine), /this side’s own/)
})

test('should run each side once, in order, with scalars only', (t) => {
  const w = passwordScalarSync('QK7M3X', '4821')
  t.ok(isScalar(w))
  t.absent(isScalar(b4a.alloc(32)), 'zero')
  t.absent(isScalar(b4a.alloc(32, 0xff)), 'not reduced')
  t.absent(isScalar(b4a.alloc(31, 1)))
  t.absent(isScalar('w'))
  t.exception(() => new Spake2('A', b4a.alloc(32)), /Not a scalar/)
  t.exception(() => new Spake2('Z', w), /role must be A or B/)
  t.exception(() => new Spake2('A', w, { x: b4a.alloc(32) }).start(), /Not a scalar/)
  const a = new Spake2('A', w)
  t.exception(() => a.finish(M), /after start, once/)
  t.exception(() => a.verify(M), /after finish, once/)
  a.start()
  t.exception(() => a.start(), /Already started/)
  const b = new Spake2('B', w)
  a.finish(b.start())
  t.exception(() => a.finish(b.message), /after start, once/)
  a.destroy()
  t.is(a.state, 'destroyed')
  t.is(new Spake2('A', w, { idA: b4a.from('a') }).idA.byteLength, 1)
})
