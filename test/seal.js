const { performance } = require('perf_hooks')
const test = require('brittle')
const { Sealer, TIMEOUT } = require('../workers/lib/seal')

function fakeMain(answer) {
  const asked = []
  const sealer = new Sealer((request) => {
    asked.push(request)
    const reply = answer(request)
    if (reply) setImmediate(() => sealer.answer({ type: 'sealed', ref: request.ref, ...reply }))
  })
  return { sealer, asked }
}

test('should seal and open through main, matched by ref (13.2)', async (t) => {
  const { sealer, asked } = fakeMain((request) =>
    request.op === 'seal'
      ? { ok: true, sealed: Buffer.from(request.text).toString('base64') }
      : { ok: true, text: Buffer.from(request.sealed, 'base64').toString() }
  )
  const sealed = await sealer.seal('{"v":1}')
  t.is(sealed, Buffer.from('{"v":1}').toString('base64'))
  t.is(await sealer.open(sealed), '{"v":1}')
  t.alike(asked, [
    { type: 'seal', ref: 1, op: 'seal', text: '{"v":1}' },
    { type: 'seal', ref: 2, op: 'open', sealed }
  ])
  t.is(TIMEOUT, 15000)
})

test('should take no seal for an answer when main can’t, or doesn’t answer (13.2)', async (t) => {
  const unavailable = fakeMain(() => ({ ok: false, reason: 'unavailable' }))
  t.is(await unavailable.sealer.seal('text'), null, 'no keychain: written plain')
  t.is(await unavailable.sealer.open('c2VhbGVk'), null, 'nor opened')
  const wrong = fakeMain(() => ({ ok: true }))
  t.is(await wrong.sealer.seal('text'), null, 'an answer with no seal in it')
  t.is(await wrong.sealer.open('c2VhbGVk'), null)
  t.is(await wrong.sealer.seal('x'.repeat(16 * 1024 + 1)), null)
  t.is(await wrong.sealer.open(42), null)
  t.is(wrong.asked.length, 2)

  const silent = new Sealer(() => {}, { timeout: 20 })
  const start = performance.now()
  t.is(await silent.seal('text'), null)
  t.ok(performance.now() - start >= 15, 'after the timeout')
  const broken = new Sealer(() => {
    throw new Error('pipe destroyed')
  })
  t.is(await broken.seal('text'), null)
  const closing = new Sealer(() => {})
  const waiting = closing.open('c2VhbGVk')
  closing.close()
  t.is(await waiting, null)
  closing.answer({ type: 'sealed', ref: 1, ok: true, text: 'late' })
  closing.answer(null)
  t.is(closing._waiting.size, 0)
})

test('should say why a seal didn’t happen, for the words (1.0.15)', async (t) => {
  const sealed = fakeMain((request) =>
    request.op === 'seal' ? { ok: true, sealed: 'c2VhbGVk' } : { ok: true, text: 'words' }
  )
  t.alike(await sealed.sealer.trySeal('words'), { ok: true, sealed: 'c2VhbGVk' })
  t.alike(await sealed.sealer.tryOpen('c2VhbGVk'), { ok: true, text: 'words' })
  const none = fakeMain(() => ({ ok: false, reason: 'unavailable' }))
  t.alike(await none.sealer.trySeal('words'), { ok: false, reason: 'unavailable' })
  t.alike(await none.sealer.tryOpen('c2VhbGVk'), { ok: false, reason: 'unavailable' })
  const failed = fakeMain(() => ({ ok: false, reason: 'failed' }))
  t.alike(await failed.sealer.trySeal('words'), { ok: false, reason: 'failed' })
  const odd = fakeMain((request) =>
    request.op === 'seal' ? { ok: true } : { ok: false, reason: 'odd' }
  )
  t.alike(await odd.sealer.trySeal('words'), { ok: false, reason: 'failed' })
  t.alike(await odd.sealer.tryOpen('c2VhbGVk'), { ok: false, reason: 'failed' })
  t.alike(await odd.sealer.trySeal(42), { ok: false, reason: 'invalid' })
  t.alike(await odd.sealer.tryOpen('x'.repeat(16 * 1024 + 1)), { ok: false, reason: 'invalid' })
  t.alike(await new Sealer(() => {}, { timeout: 10 }).trySeal('words'), {
    ok: false,
    reason: 'timeout'
  })
  const broken = new Sealer(() => {
    throw new Error('pipe destroyed')
  })
  t.alike(await broken.tryOpen('c2VhbGVk'), { ok: false, reason: 'closed' })
})
