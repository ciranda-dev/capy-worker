const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const Corestore = require('corestore')
const { Reclaim, sizeOf } = require('@ciranda/tombstone')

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

test('should give the disk back after a clear and a purge, bytes and all (5d, 5e)', async (t) => {
  const { dir, store } = await storeIn(t)
  const freed = []
  const reclaim = new Reclaim(store, { dir, wait: 0, margin: 0, onfreed: (r) => freed.push(r) })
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
  const reclaim = new Reclaim(store, { dir, wait: 0, margin: 0, slack: 0 })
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

test('should wait for a snapshot that still sees what was deleted, and ask again', async (t) => {
  const { dir, store } = await storeIn(t)
  const results = []
  const reclaim = new Reclaim(store, {
    dir,
    wait: 0,
    retry: 20,
    margin: 0,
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
