// Big files: their cores in a store of their own, put only on connections that carry big
// files (not through a blind relay, not to a blind peer), downloaded on demand, paused, resumed
// from what came and cancelled, and the disk's free space checked first
const test = require('brittle')
const b4a = require('b4a')
const path = require('path')
const Corestore = require('corestore')
const Hyperblobs = require('hyperblobs')
const crypto = require('hypercore-crypto')
const idEnc = require('hypercore-id-encoding')
const {
  BigFiles,
  Transfer,
  carries,
  share,
  SPARE,
  OVERHEAD,
  NO_SPACE
} = require('../workers/lib/bigfiles')
const fs = require('fs')
const {
  Uploads,
  filesMessage,
  filesView,
  hashOf,
  bigBox,
  boxOf,
  MAX_FILE,
  MAX_BIG_FILE,
  SEND_FILE
} = require('../workers/lib/files')
const { createSwarms } = require('./helpers')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, what = 'it', ms = 20000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await sleep(20)
  }
}

const ROOM = 'ab'.repeat(32) // the room the big files are in (its base key, as hex)

// A device: the app's store and the big files' one, on a swarm, as main.js wires them; every
// connection is to a member of ROOM, as its presence would say, unless `member` says otherwise
async function device(
  t,
  swarm,
  { route = { relayed: false }, dir = null, member = () => true } = {}
) {
  dir = dir || (await t.tmp())
  const store = new Corestore(path.join(dir, 'app'))
  const bigStore = new Corestore(path.join(dir, 'big'))
  const big = new BigFiles(bigStore, { relayed: () => route.relayed })
  const onconnection = (connection) => {
    connection.on('error', () => {})
    if (store.closing) return
    store.replicate(connection)
    if (member(connection)) big.admit(ROOM, connection)
  }
  for (const connection of swarm.connections) onconnection(connection) // a restart
  swarm.on('connection', onconnection)
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    swarm.removeListener('connection', onconnection)
    await big.close()
    await bigStore.close()
    await store.close()
  }
  t.teardown(close)
  await big.ready()
  return { store, bigStore, big, route, dir, close }
}

async function connect(a, b) {
  const topic = crypto.randomBytes(32)
  await a.join(topic, { client: true, server: true }).flushed()
  await b.join(topic, { client: true, server: true }).flushed()
  await until(() => a.connections.size > 0 && b.connections.size > 0, 'a connection')
}

// A file of `blocks` Hyperblobs blocks in a new big core of `person`
async function bigFile(person, blocks = 40) {
  const encryption = crypto.randomBytes(32)
  const core = await person.big.create(
    'media/' + b4a.toString(crypto.randomBytes(8), 'hex'),
    encryption,
    ROOM
  )
  const blobs = new Hyperblobs(core)
  const data = crypto.randomBytes(blobs.blockSize * blocks - 100)
  const id = await blobs.put(data)
  return { core, blobs, data, encryption, blob: { key: idEnc.normalize(core.key), ...id } }
}

test('should carry big files only on an open, direct connection that is not to a blind peer', (t) => {
  const peer = crypto.randomBytes(32)
  const route = { relayed: () => false, blind: () => false }
  t.ok(carries({ remotePublicKey: peer }, route), 'direct')
  t.absent(carries(null, route))
  t.absent(carries({ destroyed: true }, route), 'closed')
  t.absent(carries({ destroying: true }, route), 'closing')
  t.absent(carries({ remotePublicKey: peer }, { ...route, relayed: () => true }), 'through a relay')
  const blind = (key) => b4a.equals(key, peer)
  t.absent(carries({ remotePublicKey: peer }, { ...route, blind }), 'to a blind peer')
  t.ok(carries({}, { ...route, blind }), 'no key yet: not a blind peer')
})

test('should download a big file on demand over a direct connection, and serve it from then on', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await device(t, swarmA)
  const b = await device(t, swarmB)
  const file = await bigFile(a)
  t.ok(a.big.has(file.core.discoveryKey))
  await connect(swarmA, swarmB)

  const core = await b.big.get(file.blob.key, file.encryption, ROOM)
  const changes = []
  const transfer = new Transfer(core, file.blob, { onchange: (s) => changes.push(s), every: 0 })
  await transfer.ready()
  t.alike(transfer.status(), {
    state: 'idle',
    bytes: 0,
    size: file.data.byteLength,
    sources: 0,
    speed: null,
    left: null
  })
  await sleep(300)
  t.is(await core.count(0, file.blob.blockLength), 0, 'nothing downloads by itself')
  transfer.resume()
  transfer.resume() // once
  await until(() => transfer.state === 'done', 'the download')
  t.is(transfer.status().bytes, file.data.byteLength)
  t.ok(
    changes.some((s) => s.state === 'downloading'),
    'it says it downloads'
  )
  t.is(changes[changes.length - 1].state, 'done')
  const read = await new Hyperblobs(core.session()).get(file.blob, { wait: false })
  t.alike(read, file.data, 'the bytes, decrypted with the message key')
  t.absent(await a.store.storage.hasCore(file.core.discoveryKey), "never in the app's store")
  t.absent(await b.store.storage.hasCore(file.core.discoveryKey), "nor in the other's")
  transfer.resume() // done: nothing to do
  transfer.pause() // not running: nothing to do
  await transfer.close()
  await transfer.close()
})

test('should neither ask for nor serve a big file on a relayed connection, until it goes direct', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await device(t, swarmA, { route: { relayed: true } })
  const b = await device(t, swarmB, { route: { relayed: true } })
  const file = await bigFile(a)
  await connect(swarmA, swarmB)
  const core = await b.big.get(file.blob.key, file.encryption, ROOM)
  const transfer = new Transfer(core, file.blob, { every: 0 })
  await transfer.ready()
  transfer.resume()
  await sleep(1500)
  t.is(core.peers.length, 0, 'no peer on the big core')
  t.is(await core.count(0, file.blob.blockLength), 0, 'nothing came over the relay')
  t.is(transfer.status().sources, 0, 'waiting for a direct connection')

  // Only the asking side goes direct: the one that has it still serves nothing over a relay
  b.route.relayed = false
  b.big.reroute()
  await sleep(1500)
  t.is(await core.count(0, file.blob.blockLength), 0, 'a relayed side never serves it')

  // The stream went direct on both sides (a relay connection closed): it comes
  a.route.relayed = false
  a.big.reroute()
  await until(() => transfer.state === 'done', 'the download once direct')
  t.pass('it came once the connection was direct')
})

test('should pause, resume from what came (after a restart too) and cancel a big file', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await device(t, swarmA)
  const dirB = await t.tmp()
  let b = await device(t, swarmB, { dir: dirB })
  const file = await bigFile(a, 60)
  const half = file.blob.blockOffset + 30

  // A transfer that waits: nobody has it yet
  const early = new Transfer(await b.big.get(file.blob.key, file.encryption, ROOM), file.blob, {
    every: 0
  })
  await early.ready()
  early.resume()
  t.is(early.status().state, 'downloading')
  t.is(early.status().sources, 0)
  early.pause()
  t.is(early.status().state, 'paused')
  await early.close()

  await connect(swarmA, swarmB)
  // Half of it came (as a pause would leave it), then the app restarts
  const first = await b.big.get(file.blob.key, file.encryption, ROOM)
  await first.download({ start: file.blob.blockOffset, end: half }).done()
  await first.close()
  await b.close()
  b = await device(t, swarmB, { dir: dirB })
  t.ok(b.big.has(file.core.discoveryKey), 'served again after a restart')

  const core = await b.big.get(file.blob.key, file.encryption, ROOM)
  const transfer = new Transfer(core, file.blob, { every: 50 })
  await transfer.ready()
  const { state, bytes } = transfer.status()
  t.is(state, 'paused', 'what came is still here')
  t.ok(bytes > 0 && bytes < file.data.byteLength)
  let downloaded = 0
  core.on('download', (index) => {
    if (index < half) downloaded++
  })
  transfer.resume()
  await until(() => transfer.state === 'done', 'the rest')
  t.is(downloaded, 0, 'only what was missing came')

  await transfer.cancel()
  t.is(transfer.status().state, 'idle')
  t.is(await core.count(0, core.length), 0, 'what came is cleared')
  t.is(transfer.status().bytes, 0)
  // Cancel while it runs
  transfer.resume()
  await transfer.cancel()
  t.is(transfer.state, 'idle')
  await transfer.close()
})

test('should report progress at most every so often', async (t) => {
  const events = []
  const fake = {
    peers: [{ remoteContiguousLength: 10 }, { remoteContiguousLength: 3 }],
    on() {},
    off() {},
    ready: () => Promise.resolve(),
    count: () => Promise.resolve(0),
    download: () => ({ done: () => new Promise(() => {}), destroy() {} }),
    close: () => Promise.resolve()
  }
  const blob = { blockOffset: 0, blockLength: 10, byteOffset: 0, byteLength: 1000 }
  const transfer = new Transfer(fake, blob, { onchange: (s) => events.push(s), every: 100 })
  await transfer.ready()
  transfer.resume()
  t.is(transfer.status().sources, 1, 'one peer has all of it')
  transfer._ondownload(20) // not this file's block
  transfer._ondownload(1)
  transfer._ondownload(2)
  t.is(events.length, 1, 'the progress waits')
  await sleep(150)
  t.is(events.length, 2, 'then goes out once')
  t.is(events[1].bytes, 200)
  await sleep(120)
  transfer._ondownload(3)
  t.is(events.length, 3, 'right away once enough time went by')
  transfer._ondownload(4)
  await transfer.close()
  await sleep(150)
  t.is(events.length, 3, 'nothing once closed')
  await transfer.close()
})

test('should refuse a big file that will not fit on the disk', async (t) => {
  const GB = 1024 * 1024 * 1024
  const big = (free, opts = {}) =>
    new BigFiles(null, {
      dir: '/data',
      statfs: () => Promise.resolve({ bavail: free, bsize: 1 }),
      ...opts
    })
  // In the store, its core's tree comes with it (1/OVERHEAD of its bytes)
  const tree = Math.ceil(GB / OVERHEAD)
  await big(GB + tree + SPARE).fits(GB)
  await t.exception(big(GB + tree + SPARE - 1).fits(GB), new RegExp(NO_SPACE))
  await big(GB + SPARE).fits(GB, '/elsewhere') // a file saved elsewhere is its bytes alone
  await t.exception(big(GB + SPARE - 1).fits(GB, '/elsewhere'), new RegExp(NO_SPACE))
  let asked = null
  const somewhere = big(0, {
    statfs: (dir) => {
      asked = dir
      return Promise.resolve({ bavail: 1, bsize: 1 })
    }
  })
  await t.exception(somewhere.fits(1, '/elsewhere'))
  t.is(asked, '/elsewhere', 'the disk of the file to save')
  // No cap of its own: 4 TB fits a disk that has room for it, and not one that hasn't
  const TB = 1e12
  await big(4 * TB + Math.ceil((4 * TB) / OVERHEAD) + SPARE).fits(4 * TB)
  await t.exception(big(4 * TB).fits(4 * TB), new RegExp(NO_SPACE))
  const plain = new BigFiles(null)
  await plain.fits(10 * GB) // no directory: it can't tell
  t.ok(carries({}, plain), 'by default every open connection is direct, and none a blind peer')
  await big(0, {
    statfs: () => Promise.reject(new Error('no statfs here'))
  }).fits(GB)
  // The real one, on this disk
  await new BigFiles(null, { dir: await t.tmp() }).fits(1)
  t.pass()
})

test('should say what a big file has come of it exactly, whatever its size (1.0.15)', (t) => {
  // bytes × part ÷ whole, rounded down, against BigInt's exact answer
  const exact = (bytes, part, whole) => Number((BigInt(bytes) * BigInt(part)) / BigInt(whole))
  const BLOCK = 65536 // Hyperblobs' blocks
  for (const bytes of [10e9, 25e9 + 7, 1e12, 4e12 + 12345, 6e12 + 1]) {
    const whole = Math.ceil(bytes / BLOCK)
    for (const part of [0, 1, Math.floor(whole / 3), whole - 1]) {
      t.is(share(bytes, part, whole), exact(bytes, part, whole), `${part} of ${whole} blocks`)
    }
  }
  t.is(share(10, 0, 3), 0)
  t.is(share(10, 2, 3), 6)
  const late = { blockLength: 3, byteLength: 10 }
  const transfer = new Transfer({ peers: [] }, { blockOffset: 0, ...late })
  transfer.blocks = 2
  t.is(transfer.status().bytes, 6, 'what a transfer says it has')
})

test('should purge a big core and serve it no more', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const a = await device(t, swarm)
  const file = await bigFile(a)
  await file.blobs.close()
  await a.big.purge(file.blob.key)
  t.absent(a.big.has(file.core.discoveryKey))
  t.absent(await a.bigStore.storage.hasCore(file.core.discoveryKey), 'off the disk')
  await a.big.purge(file.blob.key) // gone already
  // A store that closed: nothing more is opened or served
  await a.big.close()
  await a.big.close()
  a.big.admit(ROOM, { once() {} })
  t.is(a.big.members.size, 0)
  const asked = []
  a.big.reclaim = { soon: (bytes) => asked.push(bytes) }
  await a.big.purge(file.blob.key) // closed: nothing is purged, nor its space asked back
  t.alike(asked, [])
})

test('should not track a socket twice, and drop it once it closes', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await device(t, swarmA)
  await device(t, swarmB)
  await connect(swarmA, swarmB)
  const [socket] = [...swarmA.connections]
  a.big.admit(ROOM, socket)
  t.is(a.big.members.get(ROOM).size, 1)
  socket.destroy()
  await until(() => a.big.members.get(ROOM).size === 0, 'the socket to go')
  t.pass()
})

test("should tell a direct connection that isn't a member's nothing of a big file", async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await device(t, swarmA, { member: () => false }) // B isn't in A's room
  const b = await device(t, swarmB)
  const file = await bigFile(a)
  await connect(swarmA, swarmB)
  const core = await b.big.get(file.blob.key, file.encryption, ROOM)
  const transfer = new Transfer(core, file.blob, { every: 0 })
  await transfer.ready()
  transfer.resume()
  await sleep(1500)
  t.is(file.core.peers.length, 0, "the sender opened no channel for it: B doesn't learn it")
  t.is(await core.count(0, file.blob.blockLength), 0, 'and gets none of it')
  // Another room's member is no member of this one
  const [socket] = [...swarmA.connections]
  a.big.admit('cd'.repeat(32), socket)
  await sleep(1000)
  t.is(await core.count(0, file.blob.blockLength), 0, "another room's member gets none of it")
  // Once B's device proves it's in the room, it comes
  a.big.admit(ROOM, socket)
  await until(() => transfer.state === 'done', 'the download once a member')
  await transfer.close()
})

test('should purge the big files of a room left, and serve them by their room after a restart', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  let a = await device(t, swarm, { dir })
  const kept = await bigFile(a)
  const other = 'cd'.repeat(32)
  const encryption = crypto.randomBytes(32)
  const gone = await a.big.create('media/other-room', encryption, other)
  await kept.blobs.close()
  await gone.close()
  await a.close()
  a = await device(t, swarm, { dir })
  t.ok(a.big.has(kept.core.discoveryKey), 'served again, with its room')
  a.big.reroute() // a room with no member connected: nothing to put anywhere
  t.is([...a.big.cores.values()].find((entry) => entry.core.key.equals(gone.key)).room, other)
  t.is(await a.big.purgeRoom(other), 1, 'the room left: its big file goes')
  t.absent(a.big.has(gone.discoveryKey))
  t.absent(await a.bigStore.storage.hasCore(gone.discoveryKey), 'off the disk')
  t.ok(a.big.has(kept.core.discoveryKey), "the other room's stays")
  t.is(await a.big.purgeRoom(other), 0)
  // A core that names no room (from before) is served to nobody
  const bare = a.bigStore.get({ name: 'no-room' })
  await bare.ready()
  await bare.close()
  await a.close()
  a = await device(t, swarm, { dir })
  const entry = [...a.big.cores.values()].find((e) => e.core.key.equals(bare.key))
  t.is(entry.room, '', 'no room')
})

test('should take a file over 10 MB only alone in its message, of any size, by its path', async (t) => {
  const blob = (size) => ({
    key: idEnc.normalize(b4a.alloc(32, 2)),
    blockOffset: 0,
    blockLength: 1,
    byteOffset: 0,
    byteLength: size
  })
  const big = { name: 'a.iso', type: 'application/x-iso9660-image', size: MAX_FILE + 1 }
  const hash = 'ab'.repeat(32)
  const message = filesMessage({ files: [{ ...big, blob: blob(big.size), hash }] })
  t.is(message.files[0].hash, hash, 'its SHA-256 goes with it')
  t.is(hashOf(message.files[0]), hash)
  t.is(hashOf({ hash: 'nope' }), null)
  t.is(hashOf(null), null)
  const small = { name: 'b.txt', type: 'text/plain', size: 10, blob: blob(10) }
  t.exception(
    () => filesMessage({ files: [{ ...big, blob: blob(big.size) }, small] }),
    /of its own/
  )
  // No cap of its own, only a size a number counts exactly (MAX_BIG_FILE)
  t.is(MAX_BIG_FILE, Number.MAX_SAFE_INTEGER)
  const huge = { ...big, size: 20e12, blob: blob(20e12), hash } // 20 TB, over 1.0.14's 10 GB
  t.is(filesMessage({ files: [huge] }).files[0].size, 20e12, 'a big file of any size')
  t.exception(
    () => filesMessage({ files: [{ ...big, size: 2 ** 53, blob: blob(2 ** 53) }] }),
    /Each file needs/
  )
  // Over 10 MB is a big file, so 12 MB goes alone too; 10 MB goes with others
  t.is(SEND_FILE, 10e6, '10 MB, as the app says sizes (25 MB from 1.0.10 to 1.0.14)')
  const twelve = { name: 'c.mov', type: 'video/quicktime', size: 12e6, blob: blob(12e6) }
  t.exception(() => filesMessage({ files: [twelve, small] }), /over 10 MB goes in a message/)
  const ten = { ...twelve, size: SEND_FILE, blob: blob(SEND_FILE) }
  t.is(filesMessage({ files: [ten, small] }).files.length, 2, 'up to 10 MB, with others')
  t.exception(() => filesMessage({ files: [{ ...small, hash: 'xyz' }] }), /SHA-256/)
  t.absent(filesMessage({ files: [small] }).files[0].hash, 'an ordinary file has none')

  // Sealed: an app before 1.0.8 reads a line in `text` and no `files`; this one, the file
  const file = { name: 'a.iso', size: 2.5e9 } // sizes are said in GB of 10^9 bytes
  const alone = bigBox('', file)
  t.is(alone.text, '📎 a.iso, 2.5 GB: a big file, which Capy 1.0.8 or later downloads')
  t.absent(alone.files)
  t.alike(boxOf(alone), { text: '', files: [file] })
  const captioned = bigBox('look', { name: 'b', size: 200e6 })
  t.is(captioned.text.split('\n\n')[1].slice(0, 13), '📎 b, 200 MB:')
  t.is(bigBox('', { name: 'c', size: 1.5e12 }).text.slice(0, 13), '📎 c, 1.5 TB:', 'and in TB')
  t.alike(boxOf({ text: 'plain' }), { text: 'plain' }, 'any other box as it is')

  // What the view sees: the first file only, its size (any a number counts), no preview
  t.alike(filesView([{ ...big, preview: 'data:image/png;base64,AA==' }, small], { big: true }), [
    { name: 'a.iso', type: 'application/x-iso9660-image', size: MAX_FILE + 1, big: true }
  ])
  t.is(filesView([{ name: 'x', size: 20e12 }], { big: true })[0].size, 20e12, 'over 10 GB too')
  t.alike(filesView([{ name: 'x', size: 2 ** 53 }], { big: true })[0].size, 0)
  t.is(filesView([big])[0].size, 0, 'not a big message: over 100 MiB reads as nothing')
  // An older app's ordinary file of up to 25 MB (1.0.10 to 1.0.14), or 100 MiB, still shows
  t.is(filesView([{ name: 'old', size: 25e6 }])[0].size, 25e6, 'one of 1.0.14')
  t.is(filesView([{ name: 'old', size: MAX_FILE }])[0].size, MAX_FILE, 'one of 1.0.7')

  // By its path: a sparse file over 10 MB is refused for an ordinary message before a byte is
  // read, and read for a big one whatever its size (11 GB, over 1.0.14's cap)
  const dir = await t.tmp()
  const over = path.join(dir, 'over.bin')
  fs.writeFileSync(over, '')
  fs.truncateSync(over, SEND_FILE + 1)
  const store = new Corestore(path.join(dir, 'store'))
  t.teardown(() => store.close())
  const blobs = new Hyperblobs(store.get({ name: 'files' }))
  await t.exception(new Uploads(blobs).fromPath(over), /at most 10 MB/)
  fs.truncateSync(over, 11e9)
  // ...and one that's read is cancelled by its id, and nothing else is
  const uploads = new Uploads(blobs, { big: true })
  t.absent(uploads.cancel('none'))
  const reading = uploads.fromPath(over, { id: 'r' })
  await until(() => uploads.reading.has('r'), 'the read')
  t.ok(uploads.cancel('r'))
  await t.exception(reading, /cancelled/)
  t.absent(uploads.reading.has('r'))
  const again = uploads.fromPath(over, { id: 'q' })
  await until(() => uploads.reading.has('q'), 'the read')
  uploads.close() // the room closes: every read stops
  await t.exception(again, /cancelled/)
  await blobs.close()
})

test('should serve a big core once, however many ask at once', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const a = await device(t, swarm)
  const file = await bigFile(a)
  const other = await device(t, swarm)
  const [one, two] = await Promise.all([
    other.big.get(file.blob.key, file.encryption, ROOM),
    other.big.get(file.blob.key, file.encryption, ROOM)
  ])
  t.is(other.big.cores.size, 1)
  await one.close()
  await two.close()
  await other.big.close()
  const late = await other.big.create('media/late', file.encryption, ROOM) // closed: not served
  t.is(other.big.cores.size, 0)
  await late.close()
  // A restart that closes while it opens what's here
  const again = new BigFiles(other.bigStore)
  const opening = again.ready()
  await again.close()
  await opening
  t.is(again.cores.size, 0)
})

test('should say how fast a big file comes and how long is left, once the speed is steady', async (t) => {
  const have = new Set()
  const core = Object.assign(new (require('events').EventEmitter)(), {
    peers: [{ remoteContiguousLength: 100 }],
    ready: async () => {},
    count: async () => have.size,
    download: () => ({ done: () => new Promise(() => {}), destroy() {} })
  })
  const { Rate } = require('../workers/lib/rate')
  const blob = { blockOffset: 0, blockLength: 100, byteLength: 100000 }
  const transfer = new Transfer(core, blob, { every: 5 })
  transfer.rate = new Rate({ window: 400, least: 50 }) // the same math, on a shorter clock
  await transfer.ready()
  t.alike(
    [transfer.status().speed, transfer.status().left],
    [null, null],
    'nothing downloads: nothing is measured'
  )
  transfer.resume()
  for (let i = 0; i < 40; i++) {
    core.emit('download', i)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const status = transfer.status()
  t.ok(status.speed > 0, `its speed (${status.speed} B/s)`)
  t.ok(Number.isInteger(status.left) && status.left >= 1, `and the time left (${status.left} s)`)
  transfer.pause()
  t.alike([transfer.status().speed, transfer.status().left], [null, null], 'paused: nothing')
})

test('should purge a big core only for its own room, known from the disk at boot (1.0.10)', async (t) => {
  const dir = await t.tmp()
  const roomA = 'aa'.repeat(32)
  const roomB = 'bb'.repeat(32)
  let store = new Corestore(dir)
  let big = new BigFiles(store)
  await big.ready()
  const core = await big.create('media/one', null, roomA)
  const key = idEnc.normalize(core.key)
  await core.close()
  await big.close?.()
  await store.close()

  // a later start: the room isn't open, its core's room is read from the core itself
  store = new Corestore(dir)
  big = new BigFiles(store)
  t.teardown(() => store.close())
  t.absent(await big.mayPurge(key, roomB, true), 'never for another room')
  t.absent(await big.mayPurge(key, roomA, false), 'this device’s own only for its own message')
  t.ok(await big.mayPurge(key, roomA, true), 'its own room, its own message')
  const unknown = idEnc.normalize(crypto.randomBytes(32))
  t.absent(await big.mayPurge(unknown, roomA, true), 'a core this device doesn’t keep')
})
