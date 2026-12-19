// What used to take the worker down: Bare stops it on any uncaught exception or unhandled
// rejection, so each of these is a path where an error, a peer's message or a closing race
// got out. Each test fails the run (an uncaught error) if the path ever escapes again
const test = require('brittle')
const b4a = require('b4a')
const EventEmitter = require('events')
const Corestore = require('corestore')
const Hyperblobs = require('hyperblobs')
const Account = require('../workers/lib/account')
const Mirror = require('../workers/lib/blind')
const createIPCHandler = require('../workers/lib/ipc')
const logged = require('../workers/lib/logged')
const { Uploads } = require('../workers/lib/files')
const { createSwarms, newIdentity } = require('./helpers')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// What goes to console.error while `fn` runs
async function stderrOf(fn) {
  const said = []
  const error = console.error
  console.error = (...args) => said.push(args.join(' '))
  try {
    await fn()
  } finally {
    console.error = error
  }
  return said
}

async function openAccount(t, swarm, identity) {
  const store = new Corestore(await t.tmp())
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const account = new Account(store.namespace('account'), swarm, { identity })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return account
}

async function until(check, ms = 10000) {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out')
    await sleep(20)
  }
}

test('logged says what failed and never throws', (t) => {
  const said = []
  const log = (...args) => said.push(args)
  logged('room refresh', log)(new Error('Hyperdb is closed'))
  logged('odd', log)(null)
  logged('odder', log)('a string')
  t.alike(said, [
    ['room refresh:', 'Hyperdb is closed'],
    ['odd:', 'null'],
    ['odder:', 'a string']
  ])
})

// A member (any app on the room's topic that proves an identity) says an open room was
// erased: the account read the secure room's time of a room that has none, inside presence's
// message handler, and the TypeError went through Protomux's safety-catch, uncaught
test('an erase said in an open room is nothing, and nobody goes down', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openAccount(t, swarmA, await newIdentity())
  const b = await openAccount(t, swarmB, await newIdentity())
  const roomA = await a.roomList.addRoom('Design', { at: 1 })
  const roomB = await b.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  const presence = b._live.get(roomB).presence
  await until(() => a._live.get(roomA).presence.online.size > 0)
  for (const reason of ['owner', 'ended', 'timer']) presence.messages.sendErase(reason)
  await sleep(300)
  t.ok(a.rooms.get(roomA).opened, 'the room is still there')
  t.absent(a._live.get(roomA).erasing)
  t.is(presence.peers, 1, 'and so is the connection')
})

// A refresh nobody waits for (a peer's 'online', a room's update, the erase timer) that fails,
// say as the room closes under it: said on stderr, where it was an unhandled rejection
test('a room refresh that fails is said, not thrown', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const account = await openAccount(t, swarm, await newIdentity())
  const roomId = await account.roomList.addRoom('Design', { at: 1 })
  const live = account._live.get(roomId)
  const refresh = account.refresher._refresh
  account.refresher._refresh = () => Promise.reject(new Error('Hyperdb is closed'))
  const said = await stderrOf(async () => {
    live.push() // as presence's 'online' does
    await sleep(50)
  })
  t.ok(said.includes('room refresh: Hyperdb is closed'), said.join('\n'))
  await t.exception(live.push(), /Hyperdb is closed/, 'and one that waits still hears it')
  account.refresher._refresh = refresh
  await live.push()
  t.is(live.push.running, null, 'the debounce is as it was')
})

// An error Autobase can't go on from closes the base; with no 'error' listener Autobase
// throws it (crashSoon), and a member's modified app can write a block that does it
test('an Autobase error closes the room, not the worker', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const account = await openAccount(t, swarm, await newIdentity())
  const roomId = await account.roomList.addRoom('Design', { at: 1 })
  const room = account.rooms.get(roomId)
  const said = await stderrOf(async () => {
    room.base._onError(new Error('Corrupted DAG'))
    account.base._onError(new Error('Corrupted DAG'))
    await sleep(50)
  })
  t.ok(said.includes('room base: Corrupted DAG'), said.join('\n'))
  t.ok(said.includes('account base: Corrupted DAG'))
  t.ok(room.base.closing, 'the room’s base closed')
})

// A pasted file's stream that fails between its pieces (the room's core closing, a full disk)
// emitted 'error' with nobody listening
test('a pasted file whose stream fails rejects its next piece', async (t) => {
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const blobs = new Hyperblobs(store.get({ name: 'blobs' }))
  await blobs.ready()
  const uploads = new Uploads(blobs)
  const meta = { name: 'paste.png', type: 'image/png', size: 10 }

  const one = uploads.start(meta)
  uploads.open.get(one).ws.destroy(new Error('No space left'))
  await sleep(10)
  await t.exception(uploads.write(one, b4a.from('hello')), /No space left/)
  t.absent(uploads.open.has(one), 'given up')

  const two = uploads.start(meta)
  await uploads.write(two, b4a.from('hello'))
  uploads.open.get(two).ws.destroy(new Error('No space left'))
  await sleep(10)
  await t.exception(uploads.end(two), /No space left/, 'or its end')

  // A piece that waits for the stream to drain, and the stream fails instead
  const big = b4a.alloc(blobs.blockSize * 64, 1)
  const three = uploads.start({ ...meta, size: big.byteLength })
  const writing = uploads.write(three, big)
  uploads.open.get(three).ws.destroy(new Error('No space left'))
  await t.exception(writing, /No space left/, 'it doesn’t wait forever')
})

// A piece of a recording written as the room closes: its blob stream's 'error' had no listener
test('a recording piece whose write fails rejects, and the worker stays', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const account = await openAccount(t, swarm, await newIdentity())
  const roomId = await account.roomList.addRoom('Design', { at: 1 })
  const clipId = await account.transfers.startClip(roomId)
  const clip = account.rooms.get(roomId).clips._recording(clipId)
  clip.blobs = {
    createWriteStream() {
      const ws = new EventEmitter()
      ws.write = () => true
      ws.end = () =>
        setImmediate(() => {
          ws.emit('error', new Error('SESSION_CLOSED'))
          ws.emit('close')
        })
      return ws
    }
  }
  await t.exception(
    account.transfers.addClipChunk(roomId, clipId, b4a.from('frame')),
    /SESSION_CLOSED/
  )
})

// The pipe handler is a listener nobody awaits: what it throws outside its try is a rejection
test('the pipe handler answers what fails, and anything thrown', async (t) => {
  const written = []
  const handle = createIPCHandler({
    session: {
      requireAccount() {
        throw null
      }
    },
    pear: { ready: () => Promise.reject(new Error('The updater is closed')) },
    updates: {},
    mirror: {},
    feedback: {},
    write: (data) => written.push(data),
    exit() {},
    log() {}
  })
  await handle('pear:applyUpdate')
  await handle(JSON.stringify({ type: 'typing', roomId: 'r' }))
  t.alike(
    written.map((data) => JSON.parse(data)),
    [
      { type: 'update-failed', ok: false, reason: 'unknown', message: 'The updater is closed' },
      { type: 'error', request: 'typing', roomId: 'r', message: 'null' }
    ]
  )
})

// A change of the blind peers that failed kept rejecting every later one, and the close, which
// then skipped the rest of the shutdown
test('a blind peers change that fails doesn’t stop the next one', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const mirror = new Mirror(swarm.dht, store)
  const real = mirror._setKeys
  mirror._setKeys = () => Promise.reject(new Error('No blind peer'))
  const said = await stderrOf(async () => {
    await t.exception(mirror.setKeys([]), /No blind peer/, 'its caller hears it')
  })
  t.ok(said.includes('blind peers: No blind peer'))
  mirror._setKeys = real
  await mirror.setKeys([])
  await mirror.close()
  t.pass('the next change and the close go on')
})
