const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const tombstone = require('@ciranda/tombstone')
const {
  KeyStore,
  newSecret,
  isSecret,
  mediaKeyOf,
  seal,
  open,
  keyEntryOf,
  isMessageId
} = require('../workers/lib/shred')

const AAD = 'capy/box\nroom\n000000000000001-0a0b0c0d'

test('should open a box only with its secret, unchanged, for its message', (t) => {
  const secret = newSecret()
  t.ok(isSecret(secret))
  t.absent(isSecret(b4a.alloc(16)))
  t.absent(isSecret('x'.repeat(32)))
  const content = { text: 'the budget is 42', files: [{ name: 'a.png' }] }
  const box = seal(content, secret, AAD)
  t.absent(b4a.includes(box, b4a.from('budget')), 'the text is not in the box')
  t.alike(open(box, secret, AAD), content)
  t.is(open(box, newSecret(), AAD), null, 'another secret opens nothing')
  t.is(open(box, secret, AAD + 'x'), null, 'nor the same box for another message')
  const changed = b4a.from(box)
  changed[20] ^= 1
  t.is(open(changed, secret, AAD), null, 'nor a box that was changed')
  t.is(open(box.subarray(0, 20), secret, AAD), null, 'nor a cut one')
  t.is(open('box', secret, AAD), null)
  t.is(open(box, 'secret', AAD), null)
  t.is(open(seal('not json?', secret, AAD), secret, AAD), 'not json?', 'any JSON value')
  t.not(b4a.toString(seal(content, secret, AAD)), b4a.toString(box), 'a fresh iv each time')
  const raw = tombstone.seal(
    b4a.from('not json'),
    tombstone.keyOf(secret, 'capy/message-text'),
    AAD
  )
  t.is(open(raw, secret, AAD), null, 'nor a box that holds no JSON')
  t.is(mediaKeyOf(secret).byteLength, 32)
  t.unlike(mediaKeyOf(secret), secret, 'the files key is not the secret')
})

test('should read keys and ids from the network only in their shape', (t) => {
  const key = 'ab'.repeat(32)
  t.alike(keyEntryOf({ id: '000000000000001-0a0b0c0d', key }), {
    id: '000000000000001-0a0b0c0d',
    secret: b4a.from(key, 'hex')
  })
  for (const entry of [
    null,
    {},
    { id: 1, key },
    { id: 'A/B', key },
    { id: 'x'.repeat(65), key },
    { id: 'abc', key: key.toUpperCase() },
    { id: 'abc', key: key.slice(1) },
    { id: 'abc', key: 7 }
  ]) {
    t.is(keyEntryOf(entry), null)
  }
  t.ok(isMessageId('000000000000001-0a0b0c0d'))
  t.absent(isMessageId(''))
  t.absent(isMessageId(null))
})

test('should keep secrets in a file of its own, and forget them for good', async (t) => {
  const dir = await t.tmp()
  const file = path.join(dir, 'keys', 'room.json')
  const store = new KeyStore(file)
  await store.load()
  t.alike(store.ids(), [], 'none yet')
  const [one, two] = [newSecret(), newSecret()]
  t.ok(await store.set('one', one))
  t.absent(await store.set('one', two), 'the first one stays')
  t.absent(await store.set('bad', b4a.alloc(3)))
  await Promise.all([store.set('two', two), store.set('three', newSecret())])
  t.alike(store.get('one'), one)
  t.is(store.get('none'), null)
  t.is((fs.statSync(file).mode & 0o777).toString(8), '600', 'only this user reads it')
  t.ok(fs.readFileSync(file, 'utf8').includes(b4a.toString(one, 'hex')))

  const held = store.get('one')
  await store.drop(['one'])
  t.absent(store.has('one'))
  t.absent(store.isShredded('one'), 'dropped, not yet shredded for good')
  await store.drop(['one', 'two'], { done: true })
  t.ok(store.isShredded('two'))
  t.absent(await store.set('two', two), 'never again once shredded')
  const saved = fs.readFileSync(file, 'utf8')
  t.absent(saved.includes(b4a.toString(one, 'hex')), 'gone from the file')
  t.absent(saved.includes(b4a.toString(two, 'hex')))
  t.absent(fs.existsSync(file + '.tmp'), 'no older copy left beside it')
  t.ok(b4a.equals(held, b4a.alloc(32)), 'and wiped in memory')

  const again = new KeyStore(file)
  await again.load()
  t.alike(again.ids(), ['three'], 'what comes back after a restart')
  t.ok(again.isShredded('one') && again.isShredded('two'))
  await again.close()

  fs.writeFileSync(file, '{broken')
  const broken = new KeyStore(file)
  await broken.load()
  t.alike(broken.ids(), [])
  fs.writeFileSync(
    file,
    JSON.stringify({
      keys: { ok: 'cd'.repeat(32), bad: 'x', '../x': 'cd'.repeat(32) },
      shredded: [1, 'gone', '../y']
    })
  )
  const odd = new KeyStore(file)
  await odd.load()
  t.alike(odd.ids(), ['ok'])
  t.ok(odd.isShredded('gone'))
  t.absent(odd.isShredded('../y'), 'only ids as Room makes them')
  fs.writeFileSync(file, JSON.stringify({ shredded: 'nope' }))
  const none = new KeyStore(file)
  await none.load()
  t.alike(none.ids(), [])
})

test('should keep a secure room’s secrets in memory only', async (t) => {
  const store = new KeyStore()
  await store.load()
  t.ok(await store.set('one', newSecret()))
  await store.drop(['one'], { done: true })
  t.ok(store.isShredded('one'))
  await store.close()
})

test('should say when a secret could not be written, and keep going', async (t) => {
  const dir = await t.tmp()
  const blocker = path.join(dir, 'a-file')
  fs.writeFileSync(blocker, 'not a folder')
  const store = new KeyStore(path.join(blocker, 'keys.json'))
  await t.exception(store.set('one', newSecret()))
  await t.exception(store.set('two', newSecret()), 'every write fails the same way')
  await store.close()
})
