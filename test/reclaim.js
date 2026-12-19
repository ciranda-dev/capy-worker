const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const Corestore = require('corestore')
const { Reclaim, sizeOf, SLACK, TRIES } = require('../workers/lib/reclaim')

const MARKER = b4a.from('CAPY-RECLAIM-MARKER-5e')
const BLOCK = 64 * 1024

function block() {
  const data = hcrypto.randomBytes(BLOCK)
  data.set(MARKER, 1024)
  return data
}

async function markers(dir) {
  let found = 0
  for (const name of await fs.promises.readdir(dir)) {
    const file = path.join(dir, name)
    const stat = await fs.promises.lstat(file)
    if (stat.isDirectory()) found += await markers(file)
    else if (b4a.indexOf(await fs.promises.readFile(file), MARKER) !== -1) found++
  }
  return found
}

async function storeIn(t) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  t.teardown(() => store.close(), { order: 1 })
  await store.ready()
  return { dir, store }
}

const roomy = () => Promise.resolve({ bavail: 1e12, bsize: 1 })

test('should give the disk back after a clear and a purge, bytes and all (5d, 5e)', async (t) => {
  const { dir, store } = await storeIn(t)
  const freed = []
  const reclaim = new Reclaim(store, { dir, wait: 0, statfs: roomy, onfreed: (r) => freed.push(r) })
  const file = store.get({ name: 'file' })
  const kept = store.get({ name: 'kept' })
  await file.ready()
  await kept.ready()
  for (let i = 0; i < 4; i++) await kept.append(hcrypto.randomBytes(BLOCK))
  for (let i = 0; i < 128; i++) await file.append(block())
  await reclaim.run()
  t.ok(await markers(dir), 'the bytes are on the disk')
  const written = await sizeOf(dir)

  await file.clear(0, file.length)
  t.ok(await markers(dir), 'a clear leaves them there')
  t.ok((await sizeOf(dir)) >= written, 'and gives nothing back')
  reclaim.soon(128 * BLOCK)
  await new Promise((resolve) => setTimeout(resolve, 50))
  await reclaim.running
  t.is(await markers(dir), 0, 'the compaction takes them off the disk')
  t.ok((await sizeOf(dir)) < written - 4 * 1024 * 1024, 'and the space comes back')
  t.ok(freed.at(-1).freed > 4 * 1024 * 1024, 'measured')
  t.ok(freed.at(-1).complete)
  t.is(reclaim.owed, 0)
  t.is(await kept.get(3, { wait: false }).then((one) => one.byteLength), BLOCK, 'the rest stays')

  const other = store.get({ name: 'purged' })
  await other.ready()
  for (let i = 0; i < 64; i++) await other.append(block())
  await reclaim.run()
  t.ok(await markers(dir))
  await store.purge({ discoveryKey: other.discoveryKey }, { force: true })
  t.ok(await markers(dir), 'a purge leaves them there too')
  await reclaim.run()
  t.is(await markers(dir), 0, 'until the compaction')
  await reclaim.close()
})

test('should rewrite the live data when deleted bytes share its files (5d, 5e)', async (t) => {
  const { dir, store } = await storeIn(t)
  const reclaim = new Reclaim(store, { dir, wait: 0, statfs: roomy, slack: 0 })
  const file = store.get({ name: 'file' })
  const live = store.get({ name: 'live' })
  await file.ready()
  await live.ready()
  for (let i = 0; i < 64; i++) {
    await file.append(block())
    await live.append(hcrypto.randomBytes(BLOCK))
  }
  await reclaim.run()
  await file.clear(0, file.length)
  reclaim.owed = 64 * BLOCK
  const result = await reclaim.run()
  t.is(await markers(dir), 0, 'no file keeps a deleted block')
  t.ok(result.complete)
  t.is((await live.get(63, { wait: false })).byteLength, BLOCK, 'the live data is all there')
  await reclaim.close()
})

test('should wait for room on the disk before the full pass, and keep what is left (5d)', async (t) => {
  const { dir, store } = await storeIn(t)
  const file = path.join(await t.tmp(), 'reclaim', 'left.json')
  const full = () => Promise.resolve({ bavail: 0, bsize: 4096 })
  const results = []
  const reclaim = new Reclaim(store, {
    dir,
    file,
    wait: 0,
    statfs: full,
    slack: 0,
    onfreed: (one) => results.push(one)
  })
  reclaim.soon(10 * 1024 * 1024)
  t.is(reclaim.owed, 10 * 1024 * 1024)
  await new Promise((resolve) => setTimeout(resolve, 50))
  await reclaim.running
  await reclaim.keeping
  t.absent(results[0].complete, 'no room for a copy: not all of it')
  t.alike(JSON.parse(await fs.promises.readFile(file, 'utf8')), {
    v: 1,
    owed: 10 * 1024 * 1024,
    full: false
  })
  await reclaim.close()
  reclaim.soon(5)
  t.is(reclaim.owed, 10 * 1024 * 1024)

  const again = new Reclaim(store, { dir, file, wait: 0, statfs: roomy, slack: 0 })
  await again.ready()
  t.is(again.owed, 10 * 1024 * 1024)
  await new Promise((resolve) => setTimeout(resolve, 50))
  await again.running
  await again.keeping
  t.is(again.owed, 0)
  await t.exception(fs.promises.stat(file), /ENOENT/, 'nothing left to free')
  await again.close()

  const blind = new Reclaim(store, {
    dir,
    wait: 0,
    retry: 60 * 1000,
    statfs: () => Promise.reject(new Error('no statfs'))
  })
  const gone = store.get({ name: 'gone' })
  const stays = store.get({ name: 'stays' })
  await gone.ready()
  await stays.ready()
  for (let i = 0; i < 16; i++) {
    await gone.append(block())
    await stays.append(hcrypto.randomBytes(BLOCK))
  }
  await blind.run()
  await gone.clear(0, gone.length)
  blind.soon(0, { full: true })
  t.ok(blind.full)
  await new Promise((resolve) => setTimeout(resolve, 50))
  await blind.running
  t.ok(blind.full, 'still owed')
  t.ok(await markers(dir), 'its garbage waits')
  await blind.close()
})

test('should run the full pass for a delete of unknown size, and read what a quit left (5e)', async (t) => {
  const { dir, store } = await storeIn(t)
  const file = path.join(await t.tmp(), 'left.json')
  const reclaim = new Reclaim(store, { dir, file, wait: 10000, statfs: roomy })
  reclaim.soon(0, { full: true })
  reclaim.soon(-1)
  await reclaim.keeping
  t.alike(JSON.parse(await fs.promises.readFile(file, 'utf8')), { v: 1, owed: 0, full: true })
  await reclaim.close()
  t.ok(await fs.promises.stat(file))

  const next = new Reclaim(store, { dir, file, wait: 0, statfs: roomy })
  await next.ready()
  t.ok(next.full)
  const result = await next.run()
  t.ok(result.complete)
  t.absent(next.full)
  await next.close()
  t.is(await next.run(), null, 'closed: nothing runs')

  await fs.promises.writeFile(file, 'not json')
  const broken = new Reclaim(store, { dir, file, wait: 0 })
  await broken.ready()
  t.is(broken.timer, null)
  await fs.promises.writeFile(file, JSON.stringify({ v: 1, owed: 0, full: false }))
  await broken.ready()
  t.is(broken.timer, null)
  await broken.close()
  const told = []
  const failing = new Reclaim(
    { storage: { compact: () => Promise.reject(new Error('no compaction')) } },
    { dir, wait: 0, onfreed: (one) => told.push(one), log: () => {} }
  )
  failing.soon(5)
  await new Promise((resolve) => setTimeout(resolve, 50))
  t.alike(told, [{ freed: 0, complete: false, size: null, failed: true }])
  t.is(failing.owed, 5)
  await failing.close()

  const none = new Reclaim(store, { dir })
  await none.ready()
  none.full = true
  const [one, two] = [none.run(), none.run()]
  t.is(one, two, 'one run for both')
  t.ok((await one).complete, 'this disk had room')
  t.is(await sizeOf(path.join(dir, 'nothing-here')), 0)
  t.is(SLACK, 0, 'the maintainer’s rule: nothing deleted stays')
  await none.close()
})

test('should wait for a snapshot that still sees what was deleted, and ask again', async (t) => {
  const { dir, store } = await storeIn(t)
  const results = []
  const reclaim = new Reclaim(store, {
    dir,
    wait: 0,
    retry: 20,
    statfs: roomy,
    onfreed: (one) => results.push(one)
  })
  const file = store.get({ name: 'file' })
  const kept = store.get({ name: 'kept' })
  await file.ready()
  await kept.ready()
  for (let i = 0; i < 64; i++) {
    await file.append(block())
    await kept.append(hcrypto.randomBytes(BLOCK))
  }
  await reclaim.run()
  const snapshot = kept.snapshot()
  await snapshot.ready()
  await file.clear(0, file.length)
  reclaim.owed = 64 * BLOCK
  const pinned = await reclaim.run()
  t.absent(pinned.complete, 'what a snapshot sees stays')
  t.ok(await markers(dir), 'its bytes too')
  t.ok(reclaim.owed > 60 * BLOCK, 'owed still')
  t.is(reclaim.tries, 1, 'asked again later')

  await snapshot.close()
  while (reclaim.owed > 0) await new Promise((resolve) => setTimeout(resolve, 10))
  t.ok(reclaim.last.complete)
  t.is(reclaim.tries, 0)
  t.is(await markers(dir), 0, 'and now it is gone')
  await reclaim.close()
})

test('should ask again only so often, then leave it to a start, which takes it whole', async (t) => {
  const { dir, store } = await storeIn(t)
  const file = path.join(await t.tmp(), 'left.json')
  const reclaim = new Reclaim(store, { dir, file, wait: 0, retry: 1, statfs: roomy })
  reclaim.soon(5 * 1024 * 1024)
  while (reclaim.tries < TRIES) await new Promise((resolve) => setTimeout(resolve, 20))
  while (reclaim.again) await new Promise((resolve) => setTimeout(resolve, 20))
  await reclaim.running
  t.is(reclaim.tries, TRIES, 'asked again ' + TRIES + ' times')
  t.absent(reclaim.again, 'and no more')
  await reclaim.keeping
  t.is(JSON.parse(await fs.promises.readFile(file, 'utf8')).owed, 5 * 1024 * 1024, 'still owed')
  await reclaim.close()

  const start = new Reclaim(store, { dir, file, wait: 0, statfs: roomy })
  await start.ready()
  await new Promise((resolve) => setTimeout(resolve, 50))
  await start.running
  await start.keeping
  t.ok(start.last.complete)
  t.is(start.owed, 0)
  await t.exception(fs.promises.stat(file), /ENOENT/, 'nothing owed any more')
  await start.close()

  const quiet = new Reclaim(
    { storage: { compact: () => Promise.resolve(), db: { getProperty: () => Promise.resolve() } } },
    { dir, wait: 0 }
  )
  t.ok((await quiet.run()).complete)
  await quiet.close()
})
