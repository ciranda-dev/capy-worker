const test = require('brittle')
const Corestore = require('corestore')
const crypto = require('hypercore-crypto')
require('../workers/lib/corestore-attach')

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
  for (let i = 0; i < 20; i++) {
    const { store, discoveryKey, muxer } = await storeWithCore(t)
    const purging = store.purge([{ discoveryKey }], { force: true })
    const asked = store._attachMaybe(muxer, discoveryKey)
    await purging
    await asked
    t.absent(await store.storage.hasCore(discoveryKey), 'purged, ' + i)
  }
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
