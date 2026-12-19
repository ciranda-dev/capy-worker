const test = require('brittle')
const { bootFailure, MAX } = require('../workers/lib/bootfail')

test('a store another process holds is "locked", said by the store, not its echo', (t) => {
  const echo = new Error('Corestore is closed')
  const store = new Error('File descriptor could not be locked')
  t.alike(bootFailure(echo, store), {
    reason: 'locked',
    message: 'File descriptor could not be locked'
  })
  const rocks = new Error(
    'IO error: lock hold by current process, acquire time 1 acquiring thread 2'
  )
  t.is(bootFailure(echo, rocks).reason, 'locked', "RocksDB's own lock")
  const code = Object.assign(new Error('busy'), { code: 'ELOCKED' })
  t.is(bootFailure(echo, code).reason, 'locked')
})

test('a copied or restored store is "moved"', (t) => {
  const err = Object.assign(new Error('Invalid device file, was modified'), { code: 'DEVICE_FILE' })
  t.alike(bootFailure(new Error('Corestore is closed'), err), {
    reason: 'moved',
    message: 'Invalid device file, was modified'
  })
  t.is(bootFailure(new Error('Invalid device file, was moved unsafely')).reason, 'moved')
})

test('anything else "failed", its words redacted, on one line and cut short', (t) => {
  const key = 'ab'.repeat(32)
  const words = 'abandon ability able about above absent absorb abstract absurd abuse access'
  const err = new Error(
    `ENOENT: no such file, open '/Users/lia/Library/Capy/x'\n  for ${key} (${words}) 10.0.0.2`
  )
  const { reason, message } = bootFailure(err)
  t.is(reason, 'failed')
  t.absent(message.includes('lia'), 'no path')
  t.absent(message.includes(key), 'no key')
  t.absent(message.includes('abandon'), 'no words')
  t.absent(message.includes('10.0.0.2'), 'no address')
  t.absent(message.includes('\n'), 'one line')
  t.ok(message.startsWith('ENOENT'))
  t.is(bootFailure(new Error('zz '.repeat(MAX))).message.length, MAX)
})

test('an error that is not an Error still says something', (t) => {
  t.alike(bootFailure('plain text'), { reason: 'failed', message: 'plain text' })
  t.alike(bootFailure(null), { reason: 'failed', message: 'unknown error' })
  t.alike(bootFailure({ message: '' }), { reason: 'failed', message: 'unknown error' })
})
