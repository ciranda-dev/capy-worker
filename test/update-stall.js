const test = require('brittle')
const Corestore = require('corestore')
const PearRuntime = require('pear-runtime')
const idEnc = require('hypercore-id-encoding')
const path = require('path')
const { platform, arch } = require('which-runtime')
const { stuckStreams } = require('../workers/lib/stall')
const { retire } = require('../workers/lib/updates')

// For real: pear-runtime-updater downloading an update from a peer whose connection goes
// half-open (it stops forwarding, it never closes) hangs for good, at its last percent: the
// mirror waits for blocks with no timeout. What the watchdog's steps do gets it going again:
// the connection that was asked for blocks dropped and a new one made (what Hyperswarm does
// once it's gone), and a new updater on the same store after the old one is stopped by its own
// sessions, which keeps the store (and the rooms in it) open

const NAME = 'Capy.AppImage'
const PREFIX = `/by-arch/${platform}-${arch}/app/${NAME}`
const SIZE = 64 * 1024 * 40 // 40 blocks

// The classes the worker uses, as it reaches them: pear-runtime's updater and its drive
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

async function seeder(t) {
  await classes(t)
  const store = new Corestore(await t.tmp())
  const drive = new Hyperdrive(store)
  await drive.ready()
  await drive.put('/package.json', Buffer.from(JSON.stringify({ version: '1.0.8' })))
  const ws = drive.createWriteStream(PREFIX)
  for (let i = 0; i < 40; i++) ws.write(Buffer.alloc(64 * 1024, i))
  ws.end()
  await new Promise((resolve, reject) => ws.on('close', resolve).on('error', reject))
  t.teardown(() => store.close())
  return { store, drive }
}

// A connection whose seeder → client direction stops after `after` bytes: half-open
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
  return { s1, s2, destroy: () => (s1.destroy(), s2.destroy()) }
}

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function quiet(updater, ms) {
  let last = -1
  let same = 0
  updater.on('updating-progress', (s) => {
    if (s.download.bytes === last) same++
    last = s.download.bytes
  })
  await tick(ms)
  return { last, same }
}

test('a half-open peer stalls the download; dropping it and connecting again finishes it', async (t) => {
  const seed = await seeder(t)
  const dir = await t.tmp()
  const store = new Corestore(path.join(dir, 'corestore'))
  t.teardown(() => store.close())
  const room = store.get({ name: 'a-room' })
  await room.ready()
  const opts = {
    dir,
    store,
    name: NAME,
    version: '1.0.7',
    app: path.join(dir, 'app', NAME),
    upgrade: upgrade(seed.drive.key),
    delay: 0
  }
  const updater = new Updater(opts)
  updater.on('error', () => {})
  let updated = false
  updater.on('updated', () => (updated = true))
  const first = connect(seed.store, store, { after: 600 * 1024 }) // about a quarter of it
  await new Promise((resolve) => updater.once('updating', resolve))
  const { last } = await quiet(updater, 1500)
  t.absent(updated, 'stalled: no update after the connection went half-open')
  t.ok(last >= 0 && last < SIZE, 'stuck partway: ' + last + ' of ' + SIZE + ' bytes')
  t.absent(first.s2.destroyed, 'the connection still looks open')

  // Step 1: the connection that was asked for blocks and served none is found and dropped
  const blobs = await updater.drive.getBlobs()
  const stuck = stuckStreams([updater.drive.core, blobs.core])
  t.is(stuck.length, 1, 'one stuck connection')
  for (const s of stuck) s.destroy()
  await tick(50)
  t.ok(first.s2.destroyed, 'it was this connection')
  first.destroy()
  // ...and Hyperswarm connects again to the peer still on the topic: here, by hand
  connect(seed.store, store)
  for (let i = 0; i < 100 && !updated; i++) await tick(50)
  t.ok(updated, 'the download finished')
  t.is(updater.nextVersion, '1.0.8')
  t.absent(room.closed, 'the rooms are untouched')
  await updater.close() // the shared store goes with it: the updater's own close
})

test('a hung updater stopped by its sessions; a new one on the same store goes on', async (t) => {
  const seed = await seeder(t)
  const dir = await t.tmp()
  const store = new Corestore(path.join(dir, 'corestore'))
  t.teardown(() => store.close())
  const room = store.get({ name: 'a-room' })
  await room.ready()
  const opts = {
    dir,
    store,
    name: NAME,
    version: '1.0.7',
    app: path.join(dir, 'app', NAME),
    upgrade: upgrade(seed.drive.key),
    delay: 0
  }
  const old = new Updater(opts)
  old.on('error', () => {})
  const first = connect(seed.store, store, { after: 600 * 1024 })
  await new Promise((resolve) => old.once('updating', resolve))
  await tick(1000)
  t.absent(old.updated)
  const hung = old._updating
  // Stopped: no check of its own, and its own sessions closed. The read it hangs on is a session
  // hyperblobs' read stream made, which nothing outside reaches: it waits on, harmless
  old.updates = false
  await retire(old)
  let ended = false
  hung.then(() => (ended = true))
  await tick(300)
  t.absent(ended, 'the hung read waits on (its own session)')
  t.ok(old.drive.blobs.core.closed, 'its drive sessions are closed')
  t.absent(store.closed, 'the store is still open')
  t.absent(room.closed, 'and so are the rooms')
  // A new updater on the same store: the blocks here stay, the rest comes over a new connection
  const fresh = new Updater(opts)
  fresh.on('error', () => {})
  let updated = false
  fresh.on('updated', () => (updated = true))
  first.destroy()
  connect(seed.store, store)
  for (let i = 0; i < 100 && !updated; i++) await tick(50)
  t.ok(updated, 'the new updater finished it')
  t.is(fresh.nextVersion, '1.0.8')
  // The old check gets the blocks it waited for too, and ends: what it wrote is the same file
  for (let i = 0; i < 100 && !ended; i++) await tick(50)
  t.ok(ended, 'the old check ended once its blocks came')
  const staged = path.join(fresh.next, PREFIX)
  const bytes = await require('fs').promises.readFile(staged)
  t.is(bytes.byteLength, SIZE, 'the staged file is whole')
  t.is(bytes[SIZE - 1], 39, 'with the last block right')
  await fresh.close()
})

test("an updater's own close closes the store it was given (why Updates never calls it)", async (t) => {
  const seed = await seeder(t)
  const dir = await t.tmp()
  const store = new Corestore(path.join(dir, 'corestore'))
  const room = store.get({ name: 'a-room' })
  await room.ready()
  const updater = new Updater({
    dir,
    store,
    name: NAME,
    version: '1.0.7',
    upgrade: upgrade(seed.drive.key),
    updates: false
  })
  await updater.ready()
  await updater.close()
  t.ok(store.closed, 'the store is closed')
  t.ok(room.closed, 'and the rooms in it')
})
