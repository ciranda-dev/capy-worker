// What this device wrote in a base and its own copy lost (lost.js). A system that stops
// under the app before its last writes reach the disk (a power cut, the OS going down, an emulator
// killed) leaves the base's record of this device's writer ahead of the writer's core here: then
// Autobase's append looped for ever in microtasks, and the worker never said who uses the device
// (the phone's dev identity, 2026-10-25). The tests lose a device's last blocks the two ways they
// can make it: a truncate of the room's own writer core (closed), which leaves the base's record
// ahead as the phone's was; and the store put back to a copy from before its last writes, the
// writes a disk really drops. A killed writer process shows that a plain kill never does it
const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const c = require('compact-encoding')
const Corestore = require('corestore')
const Autobase = require('autobase')
const Room = require('../workers/lib/room')
const Account = require('../workers/lib/account')
const { Base, recordedLength, writtenOf, WRITTEN } = require('../workers/lib/lost')
const { KeyStore } = require('../workers/lib/shred')
const { createSwarms, newIdentity, linkKeys } = require('./helpers')

const NOT_IN = /Waiting for a member to let this device in/
const SLOW = { timeout: 180000 } // the room's signed state and a member's answer, on a busy computer
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const noop = () => {}

async function until(fn, what = 'it', ms = 60000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await sleep(20)
  }
}

// A room on `swarm` kept in `dir`: as a restart opens it again, a new store and the same files
async function openRoom(t, swarm, dir, opts = {}) {
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  })
  const room = new Room(store, swarm, { keys: new KeyStore(dir + '-keys.json'), ...opts })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  linkKeys(t, room)
  return { room, store }
}

async function close({ room, store }) {
  await room.close()
  await store.close()
}

// The last `n` blocks of the writer core of the base kept in `store` (closed) gone from this
// device, its record of them left as it was
async function truncated(store, n) {
  const local = Autobase.getLocalCore(store)
  await local.ready()
  await local.truncate(local.length - n, { fork: local.fork })
  await local.close()
}

async function truncatedRoom(dir, n) {
  const store = new Corestore(dir)
  await truncated(store, n)
  await store.close()
}

// ana's room and bruno, who joined and wrote in it; `before` runs on bruno's closed store after his
// first message (a copy of it, say), and then he writes two more, which ana has
async function brunoWrote(t, before = noop) {
  const [swarmA, swarmB, swarmB2, swarmB3, swarmB4] = await createSwarms(t, 5)
  const ana = await openRoom(t, swarmA, await t.tmp(), { identity: await newIdentity() })
  await ana.room.people.setOwner()
  const invite = await ana.room.getInvite()
  const identity = await newIdentity()
  const dir = await t.tmp()
  let bruno = await openRoom(t, swarmB, dir, { invite, identity })
  await bruno.room.messages.addMessage('bruno 0', { at: Date.now() })
  await close(bruno)
  await before(dir)
  bruno = await openRoom(t, swarmB2, dir, { invite, identity })
  for (let i = 1; i < 3; i++) await bruno.room.messages.addMessage('bruno ' + i, { at: Date.now() })
  await until(async () => (await ana.room.messages.getMessages()).length === 3, 'ana has them')
  // and his device has them as the room's signed state, ana's (as the phone had its own)
  const base = bruno.room.base
  await until(() => base.indexedLength === base.length && base.signedLength === base.length)
  const wrote = base.local.length
  await close(bruno)
  return { ana, invite, identity, dir, wrote, swarms: [swarmB3, swarmB4] }
}

test(
  'a room whose own writer here lost its last blocks opens, and refuses to write at once',
  SLOW,
  async (t) => {
    const { invite, identity, dir, wrote } = await brunoWrote(t)
    await truncatedRoom(dir, 2)
    // nobody of the room around: a testnet of its own
    const [alone] = await createSwarms(t, 1)
    const bruno = await openRoom(t, alone, dir, { invite, identity })

    t.is(bruno.room.base.lost, 2, 'the room has two of its blocks this device lost')
    t.ok(bruno.room.base.held, 'so this run writes nothing more there')
    t.ok(bruno.room.base.writable, 'it is still a writer there')
    t.absent(bruno.room.base.canWrite)

    // Before 1.0.12 this append never returned, nor did anything else in the process
    let ticked = false
    setTimeout(() => (ticked = true), 10)
    await t.exception(bruno.room.messages.addMessage('over them', { at: Date.now() }), NOT_IN)
    await sleep(50)
    t.ok(ticked, 'timers still run: nothing spins')
    t.is(bruno.room.base.local.length, wrote - 2, 'nothing was written over what it lost')
    t.ok((await bruno.room.messages.getMessages()).length > 0, 'and its history reads')
  }
)

test(
  'a room gets back what its writer here lost from a member, and writes again from the next start',
  SLOW,
  async (t) => {
    // bruno's disk drops his last two messages: his store as it was after the first one, and what
    // an earlier run of his saw of his writer (the furthest it went)
    const copy = (dir) => fs.promises.cp(dir, dir + '-before', { recursive: true })
    const { ana, invite, identity, dir, wrote, swarms } = await brunoWrote(t, copy)
    await fs.promises.rm(dir, { recursive: true })
    await fs.promises.rename(dir + '-before', dir)
    await fs.promises.rm(path.join(dir, 'CORESTORE')) // the copy's device file names another inode
    const store = new Corestore(dir)
    const local = Autobase.getLocalCore(store)
    await local.ready()
    const kept = local.length
    t.ok(kept < wrote, 'his last blocks gone from his core')
    await local.setUserData(WRITTEN, c.encode(c.uint, wrote))
    await local.close()
    await store.close()

    let bruno = await openRoom(t, swarms[0], dir, { invite, identity })
    t.is(bruno.room.base.lost, wrote - kept)
    await until(() => bruno.room.base.local.length === wrote, 'his blocks back from ana')
    await until(() => bruno.room.base.lost === 0, 'the count says so')
    t.absent(bruno.room.base.canWrite, 'and still nothing more this run')
    await t.exception(bruno.room.messages.addMessage('not yet', { at: Date.now() }), NOT_IN)
    await close(bruno)

    bruno = await openRoom(t, swarms[1], dir, { invite, identity })
    t.is(bruno.room.base.lost, 0)
    t.ok(bruno.room.base.canWrite, 'the next start writes')
    const id = await bruno.room.messages.addMessage('back again', { at: Date.now() })
    await until(async () => !!(await ana.room.getMessage(id)), 'ana has it')
    t.is((await ana.room.getMessage(id)).text, 'back again', 'and it reaches her')
  }
)

// The account (accounts as test/helpers/account.js opens them)
async function openAccount(t, swarm, { dir, identity }) {
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  })
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    keysDir: dir + '-keys'
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return { account, store }
}

test('an account opens with a room it lost writes in, and says the room waits', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [alone] = await createSwarms(t, 1)
  const ana = await openAccount(t, swarmA, { dir: await t.tmp(), identity: await newIdentity() })
  const idB = await newIdentity()
  const dirB = await t.tmp()
  let bruno = await openAccount(t, swarmB, { dir: dirB, identity: idB })
  await bruno.account.roomList.setProfile({ name: 'bruno', look: 1, status: '' })
  const roomA = await ana.account.roomList.addRoom('Design', { at: 1 })
  const roomB = await bruno.account.roomList.joinRoom(
    (await ana.account.roomList.getRooms())[0].invite
  )
  for (let i = 0; i < 3; i++) {
    await bruno.account.messages.addMessage(roomB, 'bruno ' + i, { at: i + 2 })
  }
  const anaRoom = ana.account.rooms.get(roomA)
  await until(async () => (await anaRoom.messages.getMessages()).length === 3, 'ana has them')
  await bruno.account.close()
  await bruno.store.close()
  const lost = new Corestore(dirB)
  await truncated(lost.namespace('account').namespace(roomB), 2)
  await lost.close()

  // its start never waits on that room: the account opens, the room is on the list as one that
  // waits, and nothing is written there
  bruno = await openAccount(t, alone, { dir: dirB, identity: idB })
  const listed = (await bruno.account.roomList.getRooms()).find((room) => room.id === roomB)
  t.ok(listed.waiting, 'the list says the room waits')
  await t.exception(bruno.account.messages.addMessage(roomB, 'over them', { at: 10 }), NOT_IN)
  t.ok(
    (await bruno.account.rooms.get(roomB).messages.getMessages()).length > 0,
    'its history reads'
  )
})

test("an account whose own writer lost its last blocks opens, and refuses the account's writes", async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [alone] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const dir = await t.tmp()
  let device = await openAccount(t, swarm, { dir, identity })
  const design = await device.account.roomList.addRoom('Design', { at: 1 })
  await device.account.roomList.addRoom('Weekly', { at: 2 })
  await device.account.messages.addMessage(design, 'one', { at: 3 })
  await device.account.close()
  await device.store.close()
  const lost = new Corestore(dir)
  await truncated(lost.namespace('account'), 1)
  await truncated(lost.namespace('account').namespace(design), 1) // and in a room it made
  await lost.close()

  device = await openAccount(t, alone, { dir, identity })
  t.is(device.account.base.lost, 1, 'the account has a block this device lost')
  t.absent(device.account.base.canWrite)
  await t.exception(
    device.account.readState.setStatus({ status: 'busy' }),
    /Still waiting for your other devices/,
    'its writes say it waits for your other devices'
  )
  const rooms = await device.account.roomList.getRooms()
  t.is(rooms.length, 2, 'and the rooms are there')
  t.ok(rooms.find((room) => room.id === design).waiting, 'the one it lost writes in waits')
})

test(
  'a plain kill at any moment of a writing process leaves a store that opens and writes (Node)',
  { skip: typeof Bare !== 'undefined', ...SLOW },
  async (t) => {
    const { spawn } = require('child_process')
    const dir = await t.tmp()
    const writer = path.join(__dirname, 'helpers', 'writer.js')
    let count = 0
    for (let round = 0; round < 6; round++) {
      const child = spawn(process.execPath, [writer, dir], { stdio: ['ignore', 'pipe', 'inherit'] })
      await new Promise((resolve, reject) => {
        child.stdout.on('data', (data) => String(data).includes('writing') && resolve())
        child.once('exit', (code) => reject(new Error('the writer stopped with ' + code)))
      })
      // anywhere in its appends: from right after it opened to a while into them
      await sleep(Math.floor(Math.random() * 400))
      const exited = new Promise((resolve) => child.once('exit', resolve))
      child.kill('SIGKILL')
      await exited

      const [swarm] = await createSwarms(t, 1)
      const keys = new KeyStore(path.join(dir, 'keys.json'))
      const opened = await openRoom(t, swarm, path.join(dir, 'store'), { prekeys: null, keys })
      const room = opened.room
      t.is(room.base.lost, 0, 'round ' + round + ': nothing of its own writer missing')
      const messages = await room.messages.getMessages({ limit: 100000 })
      t.ok(messages.length >= count, 'everything it had before is there')
      const id = await room.messages.addMessage('after round ' + round, { at: Date.now() })
      t.ok(await room.getMessage(id), 'and it writes again')
      count = messages.length + 1
      await close(opened)
    }
  }
)

test('the record of a writer says nothing while it can not tell', async (t) => {
  const local = { key: b4a.alloc(32), length: 3 }
  const at = (fields) => ({ opened: true, closing: null, local, ...fields })
  const system = (get) => ({ get })
  t.is(await recordedLength(at({ opened: false })), 0, 'not open yet')
  t.is(await recordedLength(at({ closing: Promise.resolve() })), 0, 'closing')
  t.is(await recordedLength(at({ system: null })), 0, 'no system yet')
  t.is(await recordedLength(at({ system: system(() => ({ length: 5 })), local: null })), 0)
  const timedOut = system(() => Promise.reject(new Error('REQUEST_TIMEOUT')))
  t.is(await recordedLength(at({ system: timedOut })), 0, 'a lookup that timed out')
  t.is(await recordedLength(at({ system: system(() => null) })), 0, 'not a writer there')
  t.is(await recordedLength(at({ system: system(() => ({ length: 'x' })) })), 0, 'no count')
  t.is(await recordedLength(at({ system: system(() => ({ length: 5 })) })), 5)

  const userData = (value) => ({ getUserData: () => Promise.resolve(value) })
  t.is(await writtenOf(userData(null)), 0, 'nothing kept yet')
  t.is(await writtenOf(userData(c.encode(c.uint, 7))), 7)
  t.is(await writtenOf(userData(b4a.alloc(0))), 0, 'one that does not read')
  t.is(await writtenOf({ getUserData: () => Promise.reject(new Error('closed')) }), 0)
})

test('a base keeps the furthest its writer went, also when its record moves back', async (t) => {
  const dir = await t.tmp()
  let record = null // what the test's system says of this device's writer, null for the base's own
  class Moving extends Base {
    get system() {
      const system = super.system
      if (!system || record === null) return system
      return { get: () => Promise.resolve({ length: record }) }
    }
  }
  const apply = () => Promise.resolve()
  let store = new Corestore(dir)
  let base = new Moving(store, null, { apply })
  await base.ready()
  for (let i = 0; i < 3; i++) await base.append(b4a.from('block ' + i))
  await base.close()
  await store.close()

  store = new Corestore(dir)
  await truncated(store, 2)
  base = new Moving(store, null, { apply })
  await base.ready()
  t.is(await base.checkLost(), 2, 'its own record says 3, its core holds 1')
  t.alike(await base.local.getUserData(WRITTEN), c.encode(c.uint, 3), 'kept with the core')
  record = 1 // a fast-forward to a state that knew less of it
  t.is(await base.checkLost(), 2, 'it still knows it got to 3')
  await t.exception(base.append(b4a.from('over it')), /misses what it last wrote/)
  t.is(base.local.length, 1, 'nothing written')
  await base.close()
  await store.close()

  // ...and so does the next start
  store = new Corestore(dir)
  base = new Moving(store, null, { apply })
  await base.ready()
  t.is(await base.checkLost(), 2, 'from what the core kept')
  t.absent(base.canWrite)
  await base.close()
  await store.close()
})

test('a base counts after its updates one at a time, and asks its peers back once', async (t) => {
  const store = new Corestore(await t.tmp())
  const base = new Base(store, null, { apply: () => Promise.resolve() })
  t.teardown(async () => {
    await base.close()
    await store.close()
  })
  // an append before the base is ready waits for it
  await base.append(b4a.from('first'))
  t.is(base.local.length, 1)
  t.is(base.lostMessage, 'This device misses what it last wrote here', 'its own sentence')
  t.ok(base.canWrite)

  // updates that come while it counts are counted once more after
  await until(() => base._counting === null, 'the counts of its own updates')
  let counts = 0
  const check = base.checkLost.bind(base)
  base.checkLost = () => {
    counts++
    return check()
  }
  base.emit('update')
  base.emit('update')
  base.emit('update')
  t.is(counts, 1, 'one count at a time')
  t.ok(base._recount, 'and the updates meanwhile are counted after it')
  await until(() => base._counting === null && counts >= 2, 'the count after the updates')
  t.absent(base._recount)

  // while an append of its own is on its way, or the base or its core close, the count is the last
  const last = (fields) => Base.prototype.checkLost.call({ lost: 3, ...fields })
  t.is(await last({ appending: true }), 3)
  t.is(await last({ opened: false }), 3)
  t.is(await last({ opened: true, closing: {} }), 3)
  t.is(await last({ opened: true, closing: null, local: { closing: {} } }), 3)
  // and an append over a core that closes is refused, as one over what it lost
  const closing = Object.create(base, { local: { value: { closing: {} } } })
  closing.checkLost = () => Promise.resolve(0)
  await t.exception(Base.prototype.append.call(closing, b4a.from('x')), /misses what it last/)

  // a core closing under the ask
  const asking = {
    _askedBack: false,
    lost: 1,
    local: {
      length: 0,
      on: noop,
      download() {
        throw new Error('SESSION_CLOSED')
      }
    }
  }
  Base.prototype._askBack.call(asking)
  t.ok(asking._askedBack, 'asked once')
  Base.prototype._askBack.call(asking) // and not again
})
