const test = require('brittle')
const Corestore = require('corestore')
const PearRuntime = require('pear-runtime')
const idEnc = require('hypercore-id-encoding')
const fs = require('fs')
const path = require('path')
const { platform, arch } = require('which-runtime')
const { Updates, retire } = require('../workers/lib/updates')

const NAME = 'Capy.AppImage'
const HOST = `${platform}-${arch}`
const PREFIX = `/by-arch/${HOST}/app/${NAME}`

let Updater = null
let Hyperdrive = null
async function classes(t) {
  if (Updater) return
  const store = new Corestore(await t.tmp())
  const pear = new PearRuntime({
    dir: await t.tmp(),
    store,
    swarm: {},
    name: NAME,
    upgrade: upgrade(Buffer.alloc(32, 1)),
    updates: false
  })
  Updater = pear.updater.constructor
  Hyperdrive = pear.updater.drive.constructor
  await pear.updater.ready()
  await store.close()
}

const upgrade = (key) => 'pear://' + idEnc.normalize(key)
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const BLOCKS = 40
const SIZE = 64 * 1024 * BLOCKS

async function release(drive, version) {
  await drive.put('/package.json', Buffer.from(JSON.stringify({ version })))
  await drive.put(PREFIX, Buffer.alloc(SIZE, Number(version.split('.').pop())))
}

function connect(a, b, { after = Infinity } = {}) {
  const s1 = a.replicate(true)
  const s2 = b.replicate(false)
  let passed = 0
  s1.on('data', (data) => {
    passed += data.byteLength
    if (passed <= after && !s2.destroyed) s2.write(data)
  })
  s2.on('data', (data) => {
    if (!s1.destroyed) s1.write(data)
  })
  s1.on('error', () => {})
  s2.on('error', () => {})
  return () => (s1.destroy(), s2.destroy())
}

async function scene(t) {
  await classes(t)
  const seedStore = new Corestore(await t.tmp())
  const seed = new Hyperdrive(seedStore)
  await seed.ready()
  await release(seed, '1.0.8')
  const dir = await t.tmp()
  const store = new Corestore(path.join(dir, 'corestore'))
  const earlier = new Hyperdrive(store.session(), seed.key)
  await earlier.ready()
  const off = connect(seedStore, store)
  await earlier.update({ wait: true })
  await earlier.download('/').done()
  t.is(JSON.parse(await earlier.get('/package.json')).version, '1.0.8')
  off()
  await earlier.close()
  await release(seed, '1.0.9')
  const app = path.join(dir, 'Applications', NAME)
  fs.mkdirSync(path.dirname(app), { recursive: true })
  fs.writeFileSync(app, 'the app that runs, 1.0.7')
  const opts = { dir, store, name: NAME, version: '1.0.7', app, upgrade: upgrade(seed.key) }
  t.teardown(async () => {
    await seedStore.close()
    await store.close()
  })
  return { seed, seedStore, store, opts, dir, app }
}

test('the updater alone: a version this store held is offered before the newest, then the newest', async (t) => {
  const { seedStore, store, opts } = await scene(t)
  const updater = new Updater({ ...opts, delay: 0 })
  updater.on('error', () => {})
  const offered = []
  updater.on('updated', () => offered.push(updater.nextVersion))
  for (let i = 0; i < 100 && !offered.length; i++) await tick(20)
  t.alike(offered, ['1.0.8'], 'no peer yet, and 1.0.8 is offered: a restart that is no newest')
  connect(seedStore, store)
  for (let i = 0; i < 200 && offered.length < 2; i++) await tick(20)
  t.alike(offered, ['1.0.8', '1.0.9'], 'then the newest, as a second update')
  updater.updates = false
  await retire(updater)
})

test('with Updates: nothing until the drive is at its peers’ newest, then only the newest', async (t) => {
  const { seedStore, store, opts, dir, app } = await scene(t)
  const offers = []
  const pearOpts = { ...opts, delay: 0, skipUpdate: () => updates.skip() }
  const updater = new Updater(pearOpts)
  updater.on('error', () => {})
  const updated = []
  updater.on('updated', () => updated.push(updater.nextVersion))
  const updates = new Updates({
    pear: { opts: pearOpts, updater },
    platform: 'linux',
    host: HOST,
    dir,
    app,
    name: NAME,
    version: '1.0.7',
    env: { APPIMAGE: app },
    onoffer: (version) => offers.push(version)
  })
  updates.watch(updater)
  await tick(1000)
  t.alike(updated, [], 'no peer: the updater has not looked at the drive at all')
  t.alike(offers, [])
  t.is(updates.status().latest, null, 'and nothing says "Up to date"')
  connect(seedStore, store)
  for (let i = 0; i < 200 && !offers.length; i++) await tick(20)
  t.alike(offers, ['1.0.9'], 'the newest, straight away')
  t.alike(updated, ['1.0.9'], '1.0.8 was never downloaded')
  t.is(updates.status().latest.version, '1.0.9')
  t.is(updates.status().state, 'ready')
  const staged = path.join(updater.next, PREFIX)
  t.is(fs.statSync(staged).size, SIZE, 'the newest staged, whole')
  await tick(200)
  t.alike(offers, ['1.0.9'], 'offered once')
  updates.close()
  updater.updates = false
  await retire(updater)
})

test('with Updates: a newer version that lands while one downloads takes its place', async (t) => {
  const { seed, seedStore, store, opts, dir, app } = await scene(t)
  const offers = []
  const replaced = []
  const pearOpts = { ...opts, delay: 0, skipUpdate: () => updates.skip() }
  const pear = { opts: pearOpts, updater: new Updater(pearOpts) }
  const updates = new Updates({
    pear,
    platform: 'linux',
    host: HOST,
    dir,
    app,
    name: NAME,
    version: '1.0.7',
    env: { APPIMAGE: app },
    onoffer: (version) => offers.push(version),
    onreplace: () => replaced.push(updates.latest.version),
    onwatch: (u) => u.on('error', () => {})
  })
  updates.watch(pear.updater)
  const first = pear.updater
  const off = connect(seedStore, store, { after: 600 * 1024 })
  await new Promise((resolve) => first.once('updating', resolve))
  for (let i = 0; i < 100 && updates.status().next !== '1.0.9'; i++) await tick(20)
  t.is(updates.status().next, '1.0.9', 'downloading 1.0.9, as read where it downloads')
  await tick(300)
  off()
  const at109 = seed.version
  await release(seed, '1.0.10')
  const old = seed.checkout(at109)
  await old.clear(PREFIX)
  await old.close()
  connect(seedStore, store)
  for (let i = 0; i < 300 && !offers.length; i++) await tick(20)
  t.alike(replaced, ['1.0.10'], 'the download of 1.0.9 gave way to 1.0.10')
  t.not(pear.updater, first, 'a new updater on the same store')
  t.is(first.updates, false)
  t.alike(offers, ['1.0.10'], 'only the newest is offered: one restart')
  t.is(pear.updater.nextVersion, '1.0.10')
  updates.close()
  pear.updater.updates = false
  await retire(pear.updater)
})
