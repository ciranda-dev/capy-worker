const test = require('brittle')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const Corestore = require('corestore')
const Session = require('../workers/lib/session')
const { Sealer } = require('../workers/lib/seal')
const { WordsFile, PLAIN, SEALED, shred } = require('../workers/lib/words')
const { run, wordsHash } = require('../workers/lib/erase')
const { generateWords } = require('../workers/lib/identity')
const { createSwarms, waitFor } = require('./helpers')

// The phone's lock module as the worker sees it (capy-mobile's CapySeal: AES-GCM under a key kept
// in the keychain): `key` is this install's, `fail` makes it answer 'failed' or 'unavailable'
function keychain() {
  const state = { key: crypto.randomBytes(32), fail: null, asked: 0 }
  const answer = (request) => {
    state.asked++
    if (state.fail) return { ok: false, reason: state.fail }
    if (request.op === 'seal') {
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', state.key, iv)
      const body = Buffer.concat([cipher.update(request.text, 'utf8'), cipher.final()])
      return { ok: true, sealed: Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64') }
    }
    try {
      const data = Buffer.from(request.sealed, 'base64')
      const decipher = crypto.createDecipheriv('aes-256-gcm', state.key, data.subarray(0, 12))
      decipher.setAuthTag(data.subarray(data.length - 16))
      const text = Buffer.concat([
        decipher.update(data.subarray(12, data.length - 16)),
        decipher.final()
      ])
      return { ok: true, text: text.toString('utf8') }
    } catch {
      return { ok: false, reason: 'failed' }
    }
  }
  const sealer = new Sealer((request) => {
    const reply = answer(request)
    setImmediate(() => sealer.answer({ type: 'sealed', ref: request.ref, ...reply }))
  })
  state.sealer = sealer
  return state
}

const WORDS = generateWords().join(' ')
const has = (file) => fs.existsSync(file)
const textOf = (file) => fs.readFileSync(file, 'utf8')

test('should keep the words sealed on a device that seals them, and never plain (1.0.15)', async (t) => {
  const dir = await t.tmp()
  const keys = keychain()
  const words = new WordsFile(dir, { sealer: keys.sealer, seal: true })
  t.is(await words.read(), null, 'nothing here yet')
  t.is(await words.hash(), null)
  t.is(words.locked, false)

  await words.write(WORDS)
  t.absent(has(path.join(dir, PLAIN)), 'no plain file')
  const sealed = textOf(path.join(dir, SEALED))
  for (const word of WORDS.split(' ')) t.absent(sealed.includes(word), 'no word in the file')
  t.is(JSON.parse(sealed).hash, wordsHash(WORDS), 'the hash outside the seal, for an erase')
  t.is(fs.statSync(path.join(dir, SEALED)).mode & 0o777, 0o600, 'this user only')
  t.is(words.sealed, true)
  t.is(await words.read(), WORDS)
  t.is(await words.hash(), wordsHash(WORDS))

  // The keychain fails: nothing is written, plain least of all, and the words there stay
  keys.fail = 'failed'
  await t.exception(words.write('other words'), /couldn’t seal your words/)
  t.absent(has(path.join(dir, PLAIN)))
  keys.fail = null
  t.is(await words.read(), WORDS)

  // A build with no keychain at all ('unavailable'): the plain file, as before, and the seal goes
  keys.fail = 'unavailable'
  await words.write(WORDS)
  t.is(textOf(path.join(dir, PLAIN)), WORDS)
  t.is(fs.statSync(path.join(dir, PLAIN)).mode & 0o777, 0o600)
  t.absent(has(path.join(dir, SEALED)))
  t.is(words.sealed, false)
  keys.fail = null

  await words.remove()
  t.absent(has(path.join(dir, PLAIN)))
  t.absent(has(path.join(dir, SEALED)))
  await t.execution(words.remove(), 'twice: nothing to remove')
})

test('should move an earlier version’s plain file into the seal and off the disk (1.0.15)', async (t) => {
  const dir = await t.tmp()
  fs.writeFileSync(path.join(dir, PLAIN), WORDS, { mode: 0o600 })
  // A second name for the same bytes on disk shows they were overwritten before the file went
  const witness = path.join(dir, 'witness')
  fs.linkSync(path.join(dir, PLAIN), witness)
  const keys = keychain()

  // The keychain can't take them yet: they stay where they are, as they are, and still open
  keys.fail = 'failed'
  const words = new WordsFile(dir, { sealer: keys.sealer, seal: true })
  t.is(await words.read(), WORDS)
  t.is(textOf(path.join(dir, PLAIN)), WORDS, 'kept until they can be sealed')
  t.absent(has(path.join(dir, SEALED)))

  // The next start: sealed, then the plain file is zeroed and removed
  keys.fail = null
  t.is(await words.read(), WORDS)
  t.absent(has(path.join(dir, PLAIN)), 'the plain file is gone')
  t.ok(has(path.join(dir, SEALED)))
  t.is(textOf(witness), '\0'.repeat(WORDS.length), 'its bytes were overwritten first')
  t.is(words.sealed, true)
  t.is(await new WordsFile(dir, { sealer: keys.sealer, seal: true }).read(), WORDS)

  // A plain file next to a sealed one (an older app ran meanwhile) is the newest: it's sealed
  const newer = generateWords().join(' ')
  fs.writeFileSync(path.join(dir, PLAIN), newer)
  t.is(await words.read(), newer)
  t.absent(has(path.join(dir, PLAIN)))
  t.is(await words.read(), newer)
})

test('should say the words are locked when this device can’t open their seal (1.0.15)', async (t) => {
  const dir = await t.tmp()
  const keys = keychain()
  await new WordsFile(dir, { sealer: keys.sealer, seal: true }).write(WORDS)

  // Another install's keychain (reset, restored to another phone): it opens nothing
  keys.key = crypto.randomBytes(32)
  const words = new WordsFile(dir, { sealer: keys.sealer, seal: true })
  t.is(await words.read(), null)
  t.is(words.locked, true)
  t.is(await words.hash(), wordsHash(WORDS), 'still known for an erase')

  // No sealer at all
  const none = new WordsFile(dir)
  t.is(await none.read(), null)
  t.is(none.locked, true)

  // A seal that opens to other words than the file says
  const file = path.join(dir, SEALED)
  const other = new WordsFile(dir, { sealer: keys.sealer, seal: true })
  await other.write(WORDS)
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(textOf(file)), hash: wordsHash('x') }))
  t.is(await other.read(), null)
  t.is(other.locked, true)

  // New words typed (Recovery) take the place of what didn't open
  await other.write(WORDS)
  t.is(other.locked, false)
  t.is(await other.read(), WORDS)
  await other.remove()
  t.is(other.locked, false)
})

test('should keep the plain file where the host doesn’t say it seals the words (1.0.15)', async (t) => {
  const dir = path.join(await t.tmp(), 'storage')
  const keys = keychain()
  const words = new WordsFile(dir, { sealer: keys.sealer })
  t.is(words.seal, false, 'off unless the host says it seals them')
  t.is(new WordsFile(dir, { seal: true }).seal, false, 'and never without a sealer')
  await words.write(WORDS)
  t.is(textOf(path.join(dir, PLAIN)), WORDS)
  t.is(fs.statSync(path.join(dir, PLAIN)).mode & 0o777, 0o600)
  t.is(keys.asked, 0, 'nothing asked of the keychain')
  t.is(await words.read(), WORDS)
  t.is(await words.hash(), wordsHash(WORDS))
  t.is(textOf(path.join(dir, PLAIN)), WORDS, 'left as it is')
  // A sealed file still opens where there's no plain one, and loses to a plain one
  await words.remove()
  await new WordsFile(dir, { sealer: keys.sealer, seal: true }).write(WORDS)
  t.is(await words.read(), WORDS)
  t.is(words.sealed, true)
  fs.writeFileSync(path.join(dir, PLAIN), 'plain words')
  t.is(await words.read(), 'plain words')
})

test('should take a sealed file that isn’t one as no words (1.0.15)', async (t) => {
  const dir = await t.tmp()
  const words = new WordsFile(dir, { sealer: keychain().sealer, seal: true })
  const file = path.join(dir, SEALED)
  for (const text of [
    'not json',
    JSON.stringify({ v: 2, hash: wordsHash(WORDS), sealed: 'x' }),
    JSON.stringify({ v: 1, hash: 'nope', sealed: 'x' }),
    JSON.stringify({ v: 1, hash: wordsHash(WORDS), sealed: 42 }),
    'null',
    ' '.repeat(64 * 1024 + 1)
  ]) {
    fs.writeFileSync(file, text)
    t.is(await words.read(), null)
    t.is(words.locked, false)
    t.is(await words.hash(), null)
  }
  // A folder where a file should be is an error, not "no words"
  fs.rmSync(file)
  fs.mkdirSync(path.join(dir, PLAIN))
  await t.exception(words.read())
  await t.exception(shred(path.join(dir, PLAIN)))
  // An empty file goes too
  fs.rmdirSync(path.join(dir, PLAIN))
  fs.writeFileSync(path.join(dir, PLAIN), '')
  await shred(path.join(dir, PLAIN))
  t.absent(has(path.join(dir, PLAIN)))
})

test('should erase the sealed words by their hash, even when they can’t be opened (13.23)', async (t) => {
  const dir = await t.tmp()
  const store = new Corestore(path.join(dir, 'store'))
  t.teardown(() => store.close())
  const keys = keychain()
  await new WordsFile(dir, { sealer: keys.sealer, seal: true }).write(WORDS)
  keys.key = crypto.randomBytes(32)
  const words = new WordsFile(dir, { sealer: keys.sealer, seal: true })
  const plan = { identity: 'ab'.repeat(32), namespaces: [], cores: [], rooms: [] }
  await run(store, { ...plan, words: null }, { words })
  t.ok(has(path.join(dir, SEALED)), 'a plan with no words (a linked device) leaves them')
  await run(store, { ...plan, words: wordsHash('other words') }, { words })
  t.ok(has(path.join(dir, SEALED)), 'nor someone else’s')
  await run(store, { ...plan, words: wordsHash(WORDS) }, { words })
  t.absent(has(path.join(dir, SEALED)), 'gone')
})

// A session the way main.js builds one on a phone: the whole store, the swarm, the sealed words
async function openSession(t, swarm, dir, keys) {
  const store = new Corestore(path.join(dir, 'store'))
  const words = new WordsFile(dir, { sealer: keys.sealer, seal: true })
  const session = new Session(store, swarm, words, { sealer: keys.sealer })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  return { session, store, words }
}

test('should sign in from sealed words, and offer Recovery when they don’t open (1.0.15)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const keys = keychain()
  const first = await openSession(t, swarm, dir, keys)
  t.is(first.session.wordsLocked, false)

  // A seal that fails leaves nobody signed in and the words nowhere: try again
  const shown = first.session.newWords()
  keys.fail = 'failed'
  await t.exception(first.session.create({ name: 'lia', look: 1 }), /couldn’t seal your words/)
  t.is(first.session.me, null)
  t.is(first.session.account, null)
  t.absent(has(path.join(dir, PLAIN)))
  t.absent(has(path.join(dir, SEALED)))
  keys.fail = null
  await first.session.create({ name: 'lia', look: 1 })
  const me = first.session.me
  t.is(me.name, 'lia')
  t.is(me.wordsSealed, true, 'the app says they are sealed')
  t.absent(has(path.join(dir, PLAIN)), 'no plain file for a new account')
  t.alike(await first.session.getWords(), shown, 'Recovery words open the seal')
  await first.session.openWords()
  t.is(first.session.me.key, me.key, 'signed in already: nothing to open')
  await first.session.close()
  await first.store.close()

  // The next start opens the seal
  const again = await openSession(t, swarm, dir, keys)
  t.is(again.session.me.key, me.key)
  await again.session.close()
  await again.store.close()

  // The keychain doesn't answer at a start: nobody signs in, and the session says why
  keys.fail = 'failed'
  const locked = await openSession(t, swarm, dir, keys)
  t.is(locked.session.me, null)
  t.is(locked.session.wordsLocked, true)
  t.is(locked.session.state, 'none')
  // Try again while it still can't: still nobody, said again
  const said = waitFor(locked.session, 'identity')
  await locked.session.openWords()
  t.is(await said, null)
  t.is(locked.session.wordsLocked, true)
  // Try again while a log out still erases here: it waits for the erase first
  let erased = false
  locked.session._erasing = new Promise((resolve) => setTimeout(resolve, 20)).then(() => {
    erased = true
  })
  await locked.session.openWords()
  t.ok(erased, 'after the erase')
  t.is(locked.session.me, null)
  locked.session._erasing = null
  // A link being used on this device meanwhile is left to go on
  keys.fail = null
  locked.session._linking = {}
  await locked.session.openWords()
  t.is(locked.session.me, null, 'not while it links')
  locked.session._linking = null
  // It answers now: in
  const back = waitFor(locked.session, 'identity', (value) => value !== null)
  await locked.session.openWords()
  t.is((await back).key, me.key)
  t.is(locked.session.wordsLocked, false)
  await locked.session.close()
  await locked.store.close()

  // Its keychain item is gone for good: Recovery with the 24 words seals them again
  keys.key = crypto.randomBytes(32)
  const reset = await openSession(t, swarm, dir, keys)
  t.is(reset.session.wordsLocked, true)
  await reset.session.restore(shown)
  t.is(reset.session.me.key, me.key, 'the same account, at once')
  t.is(reset.session.wordsLocked, false)
  t.alike(await reset.session.getWords(), shown)

  // A seal that fails on Recovery leaves nobody signed in either
  await reset.session.logout()
  t.absent(has(path.join(dir, SEALED)), 'a log out removes the sealed copy')
  keys.fail = 'failed'
  await t.exception(reset.session.restore(shown), /couldn’t seal your words/)
  t.is(reset.session.me, null)
  keys.fail = null

  // No keychain at all (Linux's basic_text): the plain file, and the app says so
  keys.fail = 'unavailable'
  await reset.session.restore(shown)
  t.is(reset.session.me.wordsSealed, false)
  t.ok(has(path.join(dir, PLAIN)))
  await reset.session.logout()
  keys.fail = null

  // Log out and erase removes the sealed copy
  await reset.session.restore(shown)
  t.ok(has(path.join(dir, SEALED)))
  t.is(reset.session.me.wordsSealed, true)
  await reset.session.logout({ erase: true })
  t.absent(has(path.join(dir, SEALED)), 'erased')
  t.absent(has(path.join(dir, PLAIN)))
  t.is(reset.session.wordsLocked, false)
})
