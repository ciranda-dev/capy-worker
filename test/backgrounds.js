const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const { Backgrounds, cover, MAX } = require('../workers/lib/backgrounds')
const Session = require('../workers/lib/session')

// Workers/lib/backgrounds.js: your own pictures for the background in calls, on this
// device only, per identity; the encoder (workers/backgrounds.js, bare-media) is a stand-in here

async function photo(dir, name = 'photo.jpg', bytes = 'a photo') {
  const file = path.join(dir, name)
  await fs.promises.writeFile(file, bytes)
  return file
}

const encode = (file) =>
  Promise.resolve({
    picture: b4a.from('picture of ' + path.basename(file)),
    thumb: b4a.from('thumb of ' + path.basename(file))
  })

test('cover: the centre of a picture, cut to 16:9', (t) => {
  t.alike(cover(1920, 1080), { left: 0, top: 0, width: 1920, height: 1080 })
  t.alike(cover(1000, 1000), { left: 0, top: 218, width: 1000, height: 563 })
  t.alike(cover(4000, 1000), { left: 1111, top: 0, width: 1778, height: 1000 })
  t.alike(cover(1, 1000), { left: 0, top: 499, width: 1, height: 1 }, 'never 0 wide or high')
  t.alike(cover(1000, 1), { left: 499, top: 0, width: 2, height: 1 })
})

test('add, list, get and remove, oldest first, kept across a restart', async (t) => {
  const root = await t.tmp()
  const dir = path.join(root, 'id')
  let now = 1000
  const store = new Backgrounds(dir, { encode, now: () => now++ })
  t.alike(await store.list(), [], 'none yet')
  const first = await store.add(await photo(root, 'a.jpg'))
  const second = await store.add(await photo(root, 'b.png'))
  t.ok(/^[0-9a-f]{16}$/.test(first.id))
  const list = await store.list()
  t.alike(
    list.map((item) => [item.id, item.at, b4a.toString(b4a.from(item.thumb, 'base64'))]),
    [
      [first.id, 1000, 'thumb of a.jpg'],
      [second.id, 1001, 'thumb of b.png']
    ]
  )
  t.is(b4a.toString(b4a.from(await store.get(first.id), 'base64')), 'picture of a.jpg')
  const again = new Backgrounds(dir, { encode })
  t.is((await again.list()).length, 2, 'the index is on disk')
  t.ok(await again.remove(first.id))
  t.absent(fs.existsSync(path.join(dir, first.id + '.webp')), 'its file is deleted')
  t.absent(fs.existsSync(path.join(dir, first.id + '.thumb.webp')), 'and its thumbnail')
  t.is(await again.get(first.id), null)
  t.absent(await again.remove(first.id), 'a second remove changes nothing')
  t.absent(await again.remove('../index'), 'never a path')
  t.is(await again.get('not-an-id'), null)
  t.alike(
    (await new Backgrounds(dir).list()).map((item) => item.id),
    [second.id]
  )
})

test('three at most, then full', async (t) => {
  const root = await t.tmp()
  const store = new Backgrounds(path.join(root, 'id'), { encode })
  for (let i = 0; i < MAX; i++) t.ok((await store.add(await photo(root, i + '.jpg'))).id)
  t.alike(await store.add(await photo(root, 'more.jpg')), { error: 'full' })
})

test('what is not a readable picture on this computer is refused, nothing kept', async (t) => {
  const root = await t.tmp()
  const dir = path.join(root, 'id')
  const file = await photo(root)
  const store = new Backgrounds(dir, { encode })
  for (const bad of [null, 'relative/photo.jpg', 'http://example.com/a.jpg', 'file://' + file]) {
    t.alike(await store.add(bad), { error: 'unreadable' }, String(bad))
  }
  t.alike(await store.add(path.join(root, 'missing.jpg')), { error: 'unreadable' }, 'missing')
  t.alike(await store.add(root), { error: 'unreadable' }, 'a folder')
  const small = new Backgrounds(dir, { encode, maxFile: 3 })
  t.alike(await small.add(file), { error: 'unreadable' }, 'too big to read')
  t.alike(await new Backgrounds(dir).add(file), { error: 'unreadable' }, 'no encoder here')
  const throws = new Backgrounds(dir, {
    encode: () => Promise.reject(new Error('not an image'))
  })
  t.alike(await throws.add(file), { error: 'unreadable' }, 'bare-media refused it')
  for (const junk of [
    null,
    { picture: 'text', thumb: b4a.from('x') },
    { picture: b4a.from('x') }
  ]) {
    const odd = new Backgrounds(dir, { encode: () => Promise.resolve(junk) })
    t.alike(await odd.add(file), { error: 'unreadable' }, 'an encoder that gave nothing usable')
  }
  t.alike(await store.list(), [])
  t.absent(fs.existsSync(dir), 'nothing written')
})

test('an index that is broken or names files that went', async (t) => {
  const root = await t.tmp()
  const dir = path.join(root, 'id')
  await fs.promises.mkdir(dir, { recursive: true })
  await fs.promises.writeFile(path.join(dir, 'backgrounds.json'), '{"not": "a list"}')
  t.alike(await new Backgrounds(dir).list(), [], 'not a list: none')
  await fs.promises.writeFile(path.join(dir, 'backgrounds.json'), 'not json')
  t.alike(await new Backgrounds(dir).list(), [], 'not JSON: none')
  const id = 'abcdef0123456789'
  await fs.promises.writeFile(
    path.join(dir, 'backgrounds.json'),
    JSON.stringify([
      { id, at: 5, extra: 'dropped' },
      { id: '../x', at: 1 },
      { id: 'abcdef012345678a', at: 'now' },
      null
    ])
  )
  t.alike(await new Backgrounds(dir).list(), [], 'its thumbnail went: left out')
  await fs.promises.writeFile(path.join(dir, id + '.thumb.webp'), 't')
  const store = new Backgrounds(dir)
  t.alike(await store.list(), [{ id, at: 5, thumb: b4a.toString(b4a.from('t'), 'base64') }])
  t.is(await store.get(id), null, 'its picture went')
})

test('the session keeps one store per identity signed in', (t) => {
  const backgrounds = Session.prototype.backgrounds
  const self = { identity: null, backgroundsDir: '/tmp/pictures', background: encode }
  t.exception(() => backgrounds.call(self), /Log in first/)
  self.identity = { key: b4a.alloc(32, 1) }
  const store = backgrounds.call(self)
  t.ok(store instanceof Backgrounds)
  t.is(store.dir, path.join('/tmp/pictures', '01'.repeat(32)))
  t.is(store.encode, encode)
  t.is(backgrounds.call(self), store, 'the same while the same identity is in')
  self.identity = { key: b4a.alloc(32, 2) }
  t.not(backgrounds.call(self), store, 'another identity has its own')
  t.exception(() => backgrounds.call({ identity: self.identity, backgroundsDir: null }))
})
