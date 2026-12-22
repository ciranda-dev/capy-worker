const test = require('brittle')
const Corestore = require('corestore')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
require('../workers/lib/corestore-attach')

test('should replace the methods the installed corestore has', (t) => {
  const own = require('corestore/package.json')
  t.ok(own.version.startsWith('7.'), 'corestore ' + own.version)
  t.is(Corestore.prototype._attachMaybe.name, 'attachMaybe')
  t.is(Corestore.prototype._purgeCore.name, 'purgeKept')
})

async function storeWithCore(t) {
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const core = store.get({ name: 'room' })
  await core.append('hello')
  const { discoveryKey } = core
  await core.close()
  const other = new Corestore(await t.tmp())
  t.teardown(() => other.close())
  const stream = store.replicate(true)
  stream.pipe(other.replicate(false)).pipe(stream)
  return { store, discoveryKey, muxer: stream.noiseStream.userData }
}

test('should not open a core again for a peer while it is purged', async (t) => {
  for (let i = 0; i < 10; i++) {
    const { store, discoveryKey, muxer } = await storeWithCore(t)
    const id = b4a.toString(discoveryKey, 'hex')
    const purging = store.purge([{ discoveryKey }], { force: true })
    while (!store.cores.map.get(id)?.closing) await new Promise(setImmediate)
    await store._attachMaybe(muxer, discoveryKey)
    await purging
    t.absent(await store.storage.hasCore(discoveryKey), 'purged, ' + i)
    t.is(store.cores.get(discoveryKey), null, 'and not opened again')
  }
})

test('should open a core again for a peer while it only closes', async (t) => {
  const { store, discoveryKey, muxer } = await storeWithCore(t)
  const id = b4a.toString(discoveryKey, 'hex')
  const closing = store.cores.map.get(id).close()
  await store._attachMaybe(muxer, discoveryKey)
  await closing
  t.ok(store.cores.get(discoveryKey).replicator.attached(muxer), 'served all the same')
})

test('should serve no core a purge closes while it opens, and say any other failure', async (t) => {
  const { store, discoveryKey, muxer } = await storeWithCore(t)
  const openCore = store._openCore
  store._openCore = () => ({
    opened: false,
    ready: () => Promise.resolve(),
    closing: Promise.resolve()
  })
  t.is(await store._attachMaybe(muxer, discoveryKey), undefined, 'closed meanwhile: nothing served')
  const broken = new Error('locked')
  store._openCore = () => ({ opened: false, ready: () => Promise.reject(broken) })
  await t.exception(store._attachMaybe(muxer, discoveryKey), /locked/)
  store._openCore = openCore
})

test('should take a core gone between its check and its open as not here', async (t) => {
  const { store, muxer } = await storeWithCore(t)
  const gone = crypto.randomBytes(32)
  const hasCore = store.storage.hasCore.bind(store.storage)
  store.storage.hasCore = () => Promise.resolve(true)
  t.is(await store._attachMaybe(muxer, gone), undefined)
  store.storage.hasCore = hasCore
  t.is(store.cores.get(gone), null, 'and it keeps no core for it')
})
