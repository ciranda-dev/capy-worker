const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const Corestore = require('corestore')
const Hyperblobs = require('hyperblobs')
const busy = require('../workers/lib/busy')
const { Uploads } = require('../workers/lib/files')

async function openBlobs(t) {
  const store = new Corestore(await t.tmp())
  const blobs = new Hyperblobs(store.get({ name: 'blobs' }))
  await blobs.ready()
  t.teardown(() => store.close())
  return blobs
}

test('busy: holds count once each, by kind, and say each change', async (t) => {
  const said = []
  const stop = busy.watch((now) => said.push(now))
  t.is(busy.count(), 0)
  const a = busy.hold('upload')
  const b = busy.hold('clip')
  const c = busy.hold()
  t.is(busy.count(), 3)
  t.alike(busy.kinds(), ['clip', 'upload'])
  a()
  a() // twice counts once
  t.is(busy.count(), 2)
  b()
  c()
  t.is(busy.count(), 0)
  t.alike(said.at(-1), { count: 0, kinds: [] })
  t.is(said.length, 6)
  stop()
  busy.hold('x')()
  t.is(said.length, 6, 'no longer told')

  // during: held while the promise runs, let go whether it resolves or rejects
  let release = null
  const running = busy.during('files', new Promise((resolve) => (release = resolve)))
  t.is(busy.count(), 1)
  release('done')
  t.is(await running, 'done')
  t.is(busy.count(), 0)
  await t.exception(busy.during('files', Promise.reject(new Error('no'))), /no/)
  t.is(busy.count(), 0)
})

test('busy: an upload holds until it ends or is given up; a read off disk while it reads', async (t) => {
  const blobs = await openBlobs(t)
  const uploads = new Uploads(blobs)
  const one = uploads.start({ name: 'a.txt', type: 'text/plain', size: 3 })
  const two = uploads.start({ name: 'b.txt', type: 'text/plain', size: 3 })
  t.is(busy.count(), 2, 'two pasted files on their way')
  await uploads.write(one, b4a.from('abc'))
  await uploads.end(one)
  t.is(busy.count(), 1, 'one ended')
  uploads.abort(two)
  t.is(busy.count(), 0, 'one given up')
  const short = uploads.start({ name: 'c.txt', type: 'text/plain', size: 3 })
  await t.exception(uploads.end(short), /ended before/)
  t.is(busy.count(), 0, 'one that ended short')

  const file = path.join(await t.tmp(), 'f.txt')
  await fs.promises.writeFile(file, 'hello')
  const counts = []
  const stop = busy.watch(({ count }) => counts.push(count))
  const ref = await uploads.fromPath(file)
  stop()
  t.is(ref.size, 5)
  t.alike(counts, [1, 0], 'held while it read')
  await t.exception(uploads.fromPath(path.join(file, 'missing')))
  t.is(busy.count(), 0, 'and let go when it failed')
})
