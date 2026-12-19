// Pinned, muted and read follow the account, on every device of the identity
const test = require('brittle')
const path = require('path')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const Dispatch = require('../spec/dispatch')
const { prefsOf, entryOf } = require('../workers/lib/roomprefs')
const { createSwarms, newIdentity } = require('./helpers')

const A = 'a'.repeat(64) // writer keys of other devices, as hex
const B = 'b'.repeat(64)

async function openAccount(t, swarm, { privacy } = {}) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const identity = await newIdentity()
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    privacy,
    keysDir: dir + '-keys',
    secureDir: path.join(dir + '-secure', 'secure-rooms')
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  await account.roomList.setProfile({ name: identity.tag, look: 0, status: '' })
  return account
}

async function until(fn, ms = 20000) {
  const start = Date.now()
  while (true) {
    const value = await fn()
    if (value) return value
    if (Date.now() - start > ms) throw new Error('Still not true after ' + ms + ' ms')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const prefsIn = async (account, id) =>
  (await account.roomList.getRooms()).find((r) => r.id === id).prefs
const listed = (account, id) => account.view.get('@capy/rooms', { id })

// A room only for the device it's on, so nobody tries to open it: the list's entry is all a
// test of the list needs
const entry = (id) => ({ id, name: 'Kept', invite: 'yry', info: { at: 1, ephemeral: true } })

test('should keep a room pinned, muted and read on the account’s list', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  // Read receipts off: what you read still follows you, since the list is only yours
  const account = await openAccount(t, swarm, { privacy: { readReceipts: false } })
  const design = await account.roomList.addRoom('Design', { at: 1 })
  t.alike(await prefsIn(account, design), { pinned: null, pinnedAt: 0, muted: null, read: '' })

  await account.readState.setRoomPrefs(design, { pinned: true, muted: true })
  await until(async () => (await prefsIn(account, design)).pinned === true)
  const now = await prefsIn(account, design)
  t.is(now.pinned, true)
  t.is(now.muted, true)
  t.ok(now.pinnedAt > 0, 'when, so the room pinned last goes first everywhere')
  const room = (await account.roomList.getRooms()).find((r) => r.id === design)
  t.absent('prefs' in room.info, 'the window gets them in their own field')
  t.absent('prefs' in (account.rooms.get(design).info || {}), 'and the room never has them')

  // Read: forward only, also with read receipts off
  const message = await account.messages.addMessage(design, 'hello', { at: Date.now() })
  account.readState.markRead(design, message)
  await until(async () => (await prefsIn(account, design)).read === message)
  const length = account.base.local.length
  account.readState.markRead(design, '0')
  await account.readState.setRoomPrefs(design, { read: message })
  await account.readState.setRoomPrefs(design, { pinned: true }) // already so
  t.is(account.base.local.length, length, 'nothing goes back, and nothing the same is written')
  // two asked while one is written go in the next, the newest read with them
  const later = message + '~'
  account.readState.setRoomPrefs(design, { read: later + '~' })
  account.readState.setRoomPrefs(design, { read: later })
  await account.readState.setRoomPrefs(design, { muted: false })
  t.alike(
    { ...(await prefsIn(account, design)), pinnedAt: 0 },
    { pinned: true, pinnedAt: 0, muted: false, read: later + '~' }
  )

  // An entry from an app before 1.0.11 (a rename) keeps them; prefs of a shape it doesn't know
  // are none
  const { id, invite } = await listed(account, design)
  await account.base.append([
    Dispatch.encode('@capy/add-room', { id, name: 'Design', invite, info: { at: 1 } }),
    Dispatch.encode('@capy/add-room', {
      id,
      name: 'Design',
      invite,
      info: { at: 1, prefs: { pin: { on: false, at: 'x', by: A } } }
    })
  ])
  await account.base.update()
  t.is((await prefsIn(account, design)).pinned, true, 'kept')

  await t.exception(() => account.readState.setRoomPrefs(42, {}), /roomId must be a room id/)
  await t.exception(
    () => account.readState.setRoomPrefs(design, { pinned: 'yes' }),
    /true or false/
  )
  await t.exception(() => account.readState.setRoomPrefs(design, { muted: 1 }), /true or false/)
  await t.exception(
    () => account.readState.setRoomPrefs(design, { read: '' }),
    /read must be a message id/
  )
})

test('should keep a room on no list on this device only', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const account = await openAccount(t, swarm)
  const secret = await account.roomList.addRoom('Interview', { at: 1 }, { secure: true })
  const notes = await account.roomList.addRoom('Notes', { at: 2 })
  const kept = 'e'.repeat(32)
  await account.base.append(Dispatch.encode('@capy/add-room', entry(kept)))
  await account.base.append(Dispatch.encode('@capy/forget-room', { id: notes, at: Date.now() }))
  await account.base.update()
  t.is(
    (await account.roomList.getRooms()).find((r) => r.id === secret).prefs,
    null,
    'a secure room'
  )

  const length = account.base.local.length
  await account.readState.setRoomPrefs(secret, { pinned: true })
  await account.readState.setRoomPrefs(notes, { pinned: true }) // left
  await account.readState.setRoomPrefs(kept, { pinned: true }) // only for the device it's on
  await account.readState.setRoomPrefs('f'.repeat(32), { pinned: true }) // on no list at all
  t.is(account.base.local.length, length, 'nothing on the list')
  t.is(await account.readState.migrateRoomPrefs({ pinned: [secret, notes, kept] }), true)
  t.is(account.base.local.length, length, 'nor from what the window kept')

  // A device that can't write in the account (yet) writes nothing, and the window asks again
  Object.defineProperty(account.base, 'writable', { value: false, configurable: true })
  await account.readState.setRoomPrefs(secret, { pinned: true })
  t.is(await account.readState.migrateRoomPrefs({ pinned: [] }), false)
  delete account.base.writable
})

test('should add what the window kept only where the list has no word', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const account = await openAccount(t, swarm)
  const one = await account.roomList.addRoom('One', { at: 1 })
  const two = await account.roomList.addRoom('Two', { at: 2 })
  const three = await account.roomList.addRoom('Three', { at: 3 })
  // Unpinned on another device of yours since: that choice stays
  await account.readState.setRoomPrefs(two, { pinned: false })

  const local = {
    pinned: [three, two, one], // the latest first
    muted: [one],
    lastRead: { [one]: '0017-a', [two]: 7, toString: '0017-b' }
  }
  t.is(await account.readState.migrateRoomPrefs(local), true)
  await account.base.update()
  const [p1, p2, p3] = [
    await prefsIn(account, one),
    await prefsIn(account, two),
    await prefsIn(account, three)
  ]
  t.alike(p1, { pinned: true, pinnedAt: 1, muted: true, read: '0017-a' })
  t.is(p2.pinned, false, 'the choice made since')
  t.is(p2.read, '', 'no read of a shape it knows')
  t.alike(p3, { pinned: true, pinnedAt: 3, muted: null, read: '' }, 'in the order it had')
  // Any change made on a device wins over what was kept
  await account.readState.setRoomPrefs(one, { pinned: false })
  t.is((await prefsIn(account, one)).pinned, false)

  const length = account.base.local.length
  t.is(await account.readState.migrateRoomPrefs(local), true)
  t.is(account.base.local.length, length, 'twice is once')
  t.is(await account.readState.migrateRoomPrefs(), true)

  await t.exception(() => account.readState.migrateRoomPrefs({ pinned: 'x' }), /must be room ids/)
  await t.exception(() => account.readState.migrateRoomPrefs({ muted: [1] }), /must be room ids/)
  await t.exception(
    () => account.readState.migrateRoomPrefs({ lastRead: null }),
    /lastRead must map/
  )
  await t.exception(() => account.readState.migrateRoomPrefs({ lastRead: [] }), /lastRead must map/)
})

test('should come to the same prefs on two devices, whatever order they hear them in', async (t) => {
  const [swarmX, swarmY] = await createSwarms(t, 2)
  const x = await openAccount(t, swarmX)
  const y = await openAccount(t, swarmY)
  const id = 'c'.repeat(32)
  const room = entry(id)
  const changes = [
    entryOf(room, { pin: { on: true, at: 10, by: A }, read: { until: '0017-b', at: 10, by: A } }),
    entryOf(room, { pin: { on: false, at: 10, by: B }, mute: { on: true, at: 11, by: B } }),
    entryOf(room, { pin: { on: true, at: 9, by: B }, read: { until: '0017-a', at: 20, by: B } }),
    room // a record from before 1.0.11
  ]
  await x.base.append([room, ...changes].map((data) => Dispatch.encode('@capy/add-room', data)))
  await y.base.append(
    [room, ...changes.slice().reverse()].map((data) => Dispatch.encode('@capy/add-room', data))
  )
  await x.base.update()
  await y.base.update()
  const [onX, onY] = [prefsOf((await listed(x, id)).info), prefsOf((await listed(y, id)).info)]
  t.alike(onX, onY, 'the same on both')
  t.alike(onX, {
    pin: { on: false, at: 10, by: B },
    mute: { on: true, at: 11, by: B },
    read: { until: '0017-b', at: 10, by: A }
  })
})

test('should bring the prefs of a list this device leaves, only what is newer', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const account = await openAccount(t, swarm)
  const design = await account.roomList.addRoom('Design', { at: 1 })
  await account.readState.setRoomPrefs(design, { muted: true })
  const here = await listed(account, design)
  const only = entry('d'.repeat(32))

  // The list it leaves (a merge), with a pin, an older mute and a room it alone has
  const old = account.opener._makeBase(account.opener._storeAt('account-old'))
  await old.ready()
  const there = entryOf(here, {
    pin: { on: true, at: 5, by: B },
    mute: { on: false, at: 1, by: B }
  })
  await old.append([
    Dispatch.encode('@capy/add-room', there),
    Dispatch.encode('@capy/add-room', entryOf(only, { pin: { on: true, at: 3, by: B } }))
  ])
  await old.close()
  await account.opener._import('account-old')
  await account.base.update()
  const prefs = prefsOf((await listed(account, design)).info)
  t.alike(prefs.pin, { on: true, at: 5, by: B }, 'its pin')
  t.is(prefs.mute.on, true, 'the newer mute here stays')
  t.is(prefsOf((await listed(account, only.id)).info).pin.at, 3, 'the room it alone had')

  const length = account.base.local.length
  await account.opener._import('account-old')
  t.is(account.base.local.length, length, 'nothing newer the second time')
})

test('should write nothing once it is closing', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const account = await openAccount(t, swarm)
  const design = await account.roomList.addRoom('Design', { at: 1 })
  const closing = account.close()
  await account.readState.setRoomPrefs(design, { pinned: true })
  t.is(await account.readState.migrateRoomPrefs({ pinned: [design] }), false)
  await closing
})

test('should finish writing a pin before it closes', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const store = new Corestore(dir)
  const identity = await newIdentity()
  const opts = { identity, keysDir: dir + '-keys' }
  const account = new Account(store.namespace('account'), swarm, opts)
  await account.ready()
  const design = await account.roomList.addRoom('Design', { at: 1 })
  const writing = account.readState.setRoomPrefs(design, { pinned: true })
  t.ok(account._writePrefs.running, 'on its way')
  await account.close()
  await writing
  const again = new Account(store.namespace('account'), swarm, opts)
  t.teardown(async () => {
    await again.close()
    await store.close()
  })
  await again.ready()
  const entry = await again.view.get('@capy/rooms', { id: design })
  t.is(prefsOf(entry.info).pin.on, true, 'it was written')
})
