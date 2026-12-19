const test = require('brittle')
const b4a = require('b4a')
const {
  Identity,
  WORDS,
  wordlist,
  generateWords,
  checkWords,
  verify,
  signable
} = require('../workers/lib/identity')

function isValid(words) {
  try {
    checkWords(words)
    return true
  } catch {
    return false
  }
}

test('should generate 24 recovery words from the English list', (t) => {
  const words = generateWords()
  t.is(words.length, WORDS)
  t.ok(
    words.every((word) => wordlist.includes(word)),
    'every word is a recovery word'
  )
  t.is(wordlist.length, 2048)
  t.execution(() => checkWords(words))
})

test('should say what is wrong with recovery words', (t) => {
  const words = generateWords()
  t.exception(() => checkWords(words.slice(0, 12)), /Type all 24 words/)
  t.exception(() => checkWords('one two'), /Type all 24 words/)

  const typo = [...words]
  typo[2] = 'capybara'
  typo[9] = 42
  t.exception(() => checkWords(typo), /Not a recovery word: #3, #10/)

  // Without the BIP-39 checksum, real words in another order still pass
  t.ok(isValid([...words].reverse()), 'the order is not checked')
})

test('should derive the same identity from the same words', async (t) => {
  const words = generateWords()
  const a = await Identity.from(words)
  const b = await Identity.from(words)
  const other = await Identity.from(generateWords())

  t.is(a.hex, b.hex, 'same words, same identity key')
  t.is(a.hex.length, 64)
  t.is(a.tag, a.hex.slice(0, 4))
  t.not(a.hex, other.hex)
  await t.exception(Identity.from(words.slice(1)), /Type all 24 words/)
})

test('should verify what an identity signed, and nothing else', async (t) => {
  const identity = await Identity.from(generateWords())
  const proof = identity.sign('hello')

  t.is(verify(proof, 'hello'), identity.hex, 'the signer comes out of the proof')
  t.is(verify(proof, b4a.from('hello')), identity.hex, 'buffers work too')
  t.is(verify(proof, 'hello!'), null, 'other data')
  t.is(verify(null, 'hello'), null, 'no proof')
  t.is(verify(proof, null), null, 'no data')
  t.is(verify(b4a.from('not a proof'), 'hello'), null, 'garbage')
})

test('should sign each kind of record differently', (t) => {
  t.is(signable.message('aa', 'id', 'hi'), 'capy/message\naa\nid\nhi')
  t.is(signable.profile({ name: 'lia', look: 2, status: '', at: 5 }), 'capy/profile\nlia\n2\n\n5')
  t.is(signable.receipt('aa', { until: 'm1', at: 5 }), 'capy/receipt\naa\nm1\n5')
})
