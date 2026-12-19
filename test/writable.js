const test = require('brittle')
const b4a = require('b4a')
const Corestore = require('corestore')
const Room = require('../workers/lib/room')
const Account = require('../workers/lib/account')
const Session = require('../workers/lib/session')
const { localDateOf, localTimeOf } = require('../workers/lib/schedule')
const { createSwarms, waitFor, memoryWords, newIdentity } = require('./helpers')

// Writing in a room before this device may: someone who just joined by invite, your
// other device a room comes over to, one that closed before a member's add-writer reached it,
// one a member has to let back in, and one the room's owner keeps out. A room opens once this
// device can write there, and a write that comes too early waits a moment and says why,
// never Autobase's "Not writable"

// Tests where devices find each other through the DHT more than once
const SLOW = { timeout: 120000 }
const DAY = 24 * 60 * 60 * 1000
const NOT_IN = /Waiting for a member to let this device in/

const noop = () => {}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Resolves with check()'s value once it's truthy, checking every 50 ms
async function eventually(check, ms = 40000) {
  const start = Date.now()
  while (true) {
    const value = await check()
    if (value) return value
    if (Date.now() - start > ms) throw new Error('Still not true after ' + ms + ' ms')
    await sleep(50)
  }
}

// Replicates a store on the swarm's connections, the ones it has too: a test reopens a store
// on a swarm that is already connected, where the app would start a new process
function replicate(swarm, store) {
  const onconnection = (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  }
  for (const connection of swarm.connections) onconnection(connection)
  swarm.on('connection', onconnection)
  return () => swarm.removeListener('connection', onconnection)
}

// A session the way main.js builds one, on a store that opens again from the same dir
async function openSession(t, swarm, { dir, words = memoryWords(), name = 'Desk' } = {}) {
  dir = dir || (await t.tmp())
  const store = new Corestore(dir)
  const stop = replicate(swarm, store)
  const session = new Session(store, swarm, words, {
    device: { name, platform: 'darwin' },
    keysDir: dir + '-keys'
  })
  const close = async () => {
    stop()
    await session.close()
    await store.close()
  }
  t.teardown(close)
  await session.ready()
  return { session, words, dir, close }
}

async function openAccount(t, swarm, identity) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  replicate(swarm, store)
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    keysDir: dir + '-keys'
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return account
}

async function openRoom(t, swarm, { dir, invite, identity = null } = {}) {
  const store = new Corestore(dir || (await t.tmp()))
  const stop = replicate(swarm, store)
  const room = new Room(store, swarm, { invite, identity })
  const close = async () => {
    stop()
    await room.close()
    await store.close()
  }
  t.teardown(close)
  await room.ready()
  return { room, close }
}

// lia and victor, each on an account of their own, and lia's room
async function twoPeople(t) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = await openAccount(t, swarmA, idA)
  const b = await openAccount(t, swarmB, idB)
  await a.roomList.setProfile({ name: 'lia', look: 2, status: '' })
  await b.roomList.setProfile({ name: 'victor', look: 1, status: '' })
  const roomA = await a.roomList.addRoom('Design', { at: 1 })
  return { a, b, idA, idB, roomA }
}

// A daily standup in UTC that began a minute ago, half an hour long
function onNow(fields = {}) {
  const at = Date.now() - 60000
  return {
    title: 'Standup',
    date: localDateOf(at, 'UTC'),
    time: localTimeOf(at, 'UTC'),
    tz: 'UTC',
    minutes: 30,
    repeat: { freq: 'daily' },
    agenda: [],
    ...fields
  }
}

// A meeting's occurrence that is on now, as Upcoming lists it
async function onNowOf(account, meetingId) {
  const now = Date.now()
  const items = await account.meetings.getUpcoming({ from: now, to: now + DAY })
  return items.find((item) => item.meetingId === meetingId)
}

// What `key` (hex) answered for an occurrence, as `account` sees it
const answerOf = (account, roomId, meetingId, occurrence, key) => async () => {
  const meeting = (await account.meetings.getMeetings(roomId)).find((m) => m.id === meetingId)
  return meeting?.rsvps[occurrence]?.[key]
}

const roomsOpen = (account, n) => async () => {
  const rooms = await account.roomList.getRooms()
  return rooms.length === n && rooms.every((room) => !room.syncing) && rooms
}

test('should let someone answer a meeting the moment they join by invite', async (t) => {
  const { a, b, idB, roomA } = await twoPeople(t)
  const meetingId = await a.meetings.scheduleMeeting(roomA, onNow())

  // The join resolves once victor's writer is in, which comes after the meeting in lia's log
  const roomB = await b.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  t.ok(b.roomOpen._room(roomB).base.writable, 'a writer from the moment the room opens')
  t.absent((await b.roomList.getRooms())[0].waiting, 'nothing to wait for')
  const item = await onNowOf(b, meetingId)
  await b.meetings.rsvp(roomB, meetingId, item.occurrence, 'yes')
  t.is(await eventually(answerOf(a, roomA, meetingId, item.occurrence, idB.hex)), 'yes')

  // And one scheduled once he's in
  const retro = await a.meetings.scheduleMeeting(roomA, onNow({ title: 'Retro' }))
  await eventually(async () => (await b.meetings.getMeetings(roomB)).length === 2)
  const next = await onNowOf(b, retro)
  await b.meetings.rsvp(roomB, retro, next.occurrence, 'maybe')
  t.is(await eventually(answerOf(a, roomA, retro, next.occurrence, idB.hex)), 'maybe')
})

test('should open a room on your other device once it can write there', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const sa = (await openSession(t, swarmA, { name: 'Desk' })).session
  sa.newWords()
  await sa.create({ name: 'lia', look: 2 })
  const a = sa.requireAccount()
  const design = await a.roomList.addRoom('Design', { at: 1 })
  const meetingId = await a.meetings.scheduleMeeting(design, onNow())

  // The same words on the laptop: the room comes over, and opens once its writer is in
  const opened = await openSession(t, swarmB, { name: 'Laptop' })
  const started = Date.now()
  await opened.session.restore(await sa.getWords())
  await waitFor(opened.session, 'identity', (me) => me && opened.session.state === 'ready')
  const b = opened.session.requireAccount()
  const [listed] = await eventually(roomsOpen(b, 1))
  t.comment('open and writable ' + (Date.now() - started) + ' ms after the words')
  t.ok(b.roomOpen._room(design).base.writable, 'a writer the moment it opens')
  t.absent(listed.waiting)

  const item = await onNowOf(b, meetingId)
  await b.meetings.rsvp(design, meetingId, item.occurrence, 'maybe')
  t.is(await eventually(answerOf(a, design, meetingId, item.occurrence, sa.me.key)), 'maybe')
  const retro = await a.meetings.scheduleMeeting(design, onNow({ title: 'Retro' }))
  await eventually(async () => (await b.meetings.getMeetings(design)).length === 2)
  const next = await onNowOf(b, retro)
  await b.meetings.rsvp(design, retro, next.occurrence, 'no')
  t.is(await eventually(answerOf(a, design, retro, next.occurrence, sa.me.key)), 'no')
})

test(
  'should keep a room coming over until this device is let in, across a restart',
  SLOW,
  async (t) => {
    const [swarmA, swarmB, swarmB2, swarmA2] = await createSwarms(t, 4)
    const first = await openSession(t, swarmA, { name: 'Desk' })
    const sa = first.session
    sa.newWords()
    await sa.create({ name: 'lia', look: 2 })
    const a = sa.requireAccount()
    const design = await a.roomList.addRoom('Design', { at: 1 })
    const meetingId = await a.meetings.scheduleMeeting(design, onNow())

    // lia's desk answers the laptop, and the add-writer that lets it in is slow to reach it:
    // the laptop closes before it does (it quit, logged out, or its account moved in a merge)
    const room = a.roomOpen._room(design)
    const addWriter = room.members.addWriter.bind(room.members)
    const asked = []
    room.members.addWriter = (...args) => asked.push(args)
    const opened = await openSession(t, swarmB, { name: 'Laptop' })
    await opened.session.restore(await sa.getWords())
    await waitFor(opened.session, 'identity', (me) => me && opened.session.state === 'ready')
    const b = opened.session.requireAccount()
    // its base opens, then the room readies the rest before it waits for the add-writer
    await eventually(() => asked.length === 1 && b.rooms.get(design)?.awaitingWriter)
    const answered = (await b.roomList.getRooms())[0]
    t.ok(answered.syncing, 'answered, and still coming over')
    t.ok(answered.waiting, 'waiting for a member to let it in (1.0.15)')
    t.absent(answered.here, 'nothing of it was here when it started')
    await opened.close()
    await swarmB.destroy()
    await addWriter(...asked[0]) // in lia's log, and the laptop hasn't got it
    await first.close() // nobody is online now
    await swarmA.destroy()

    // The laptop opens again: the room's key is here, but the room hasn't let it in. It doesn't
    // open as if it had, with nothing it can write: it's still coming over
    const back = await openSession(t, swarmB2, { dir: opened.dir, words: opened.words })
    t.is(back.session.state, 'ready', 'the account opens all the same')
    const b2 = back.session.requireAccount()
    await sleep(500)
    const [waiting] = await b2.roomList.getRooms()
    t.ok(waiting.syncing, 'still coming over')
    t.ok(waiting.here, 'its key is here: the list says it opens here (1.0.15)')
    t.ok(waiting.waiting, 'once a member lets this device in')
    t.is(b2.refresher.syncStatus().opening, 0, 'nothing opens by itself meanwhile')
    t.exception(() => b2.transfers.typing(design), /Room not found/, 'nothing to write in yet')

    // lia's desk is back: the add-writer reaches the laptop, the room opens, and it answers
    const sa2 = (await openSession(t, swarmA2, { dir: first.dir, words: first.words })).session
    const a2 = sa2.requireAccount()
    await eventually(roomsOpen(b2, 1))
    t.ok(b2.roomOpen._room(design).base.writable, 'a writer the moment it opens')
    t.absent(b2.roomOpen._room(design)._asking, 'let in by the first answer, without asking again')
    await eventually(async () => (await b2.meetings.getMeetings(design)).length === 1)
    const item = await onNowOf(b2, meetingId)
    await b2.meetings.rsvp(design, meetingId, item.occurrence, 'yes')
    t.is(await eventually(answerOf(a2, design, meetingId, item.occurrence, sa2.me.key)), 'yes')
  }
)

test('should wait a moment for a member to let this device back in, and then say so', async (t) => {
  const { a, b, idB, roomA } = await twoPeople(t)
  const roomB = await b.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  const meetingId = await a.meetings.scheduleMeeting(roomA, onNow())
  await eventually(async () => (await b.meetings.getMeetings(roomB)).length === 1)
  const item = await onNowOf(b, meetingId)

  // lia's device lets victor's back in only when the test says so
  const ra = a.roomOpen._room(roomA)
  const addWriter = ra.members.addWriter.bind(ra.members)
  let gate = null
  const hold = () => {
    let open = null
    const opened = new Promise((resolve) => {
      open = resolve
    })
    gate = { opened, open }
  }
  ra.members.addWriter = async (...args) => {
    await gate.opened
    return await addWriter(...args)
  }

  // victor's writer leaves the room (as when another device of his removes this one, and it
  // comes back): his account asks the members to let it in again
  const rb = b.roomOpen._room(roomB)
  const [device] = await b.devices.getDevices()
  const leave = async () => {
    await eventually(() => rb.base.view.get('@capy/claims', { key: rb.base.local.key }))
    await rb.members.removeDevice(b4a.from(device.key, 'hex'), device.at)
    await eventually(() => !rb.base.writable)
  }
  hold()
  await leave()
  const [listed] = await eventually(async () => {
    const rooms = await b.roomList.getRooms()
    return rooms[0].waiting && rooms
  })
  t.absent(listed.banned, 'waiting, not kept out')

  // Meanwhile his profile changes, and an answer waits for the room to let him in
  await b.roomList.setProfile({ name: 'victor b', look: 3, status: '' })
  const answered = b.meetings.rsvp(roomB, meetingId, item.occurrence, 'yes')
  await sleep(300)
  gate.open()
  await answered
  t.ok(rb.base.writable, 'let back in, and the answer went in')
  t.is(await eventually(answerOf(a, roomA, meetingId, item.occurrence, idB.hex)), 'yes')
  await eventually(async () => !(await b.roomList.getRooms())[0].waiting)
  const named = async () => (await a.members.getMembers(roomA)).find((m) => m.key === idB.hex)?.name
  t.is(await eventually(async () => (await named()) === 'victor b' && 'victor b'), 'victor b')
  t.pass('and the room got his new profile once he could write')

  // Nobody lets him in within the wait: he hears why, not Autobase's "Not writable"
  hold()
  rb.waitToWrite = 100
  await leave()
  await t.exception(b.meetings.rsvp(roomB, meetingId, item.occurrence, 'no'), NOT_IN)
  await t.exception(b.messages.addMessage(roomB, 'hello?', { at: Date.now() }), NOT_IN)
  gate.open()
  await eventually(() => rb.base.writable)

  // Kept out by the room's owner: he hears that, at once
  await a.contactBook.setContact(idB.hex, { blocked: true })
  await eventually(() => !rb.base.writable)
  const [banned] = await eventually(async () => {
    const rooms = await b.roomList.getRooms()
    return rooms[0].banned && rooms
  })
  t.absent(banned.waiting, 'kept out, not waiting')
  rb.waitToWrite = 60000
  const started = Date.now()
  await t.exception(b.meetings.rsvp(roomB, meetingId, item.occurrence, 'no'), /owner removed you/)
  t.ok(Date.now() - started < 5000, 'without waiting')
})

test('should open a room it was let into and then kept out of, without waiting', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = (await openRoom(t, swarmA, { identity: idA })).room
  await a.people.setOwner()
  const invite = await a.getInvite()
  const dir = await t.tmp()
  const first = await openRoom(t, swarmB, { dir, invite, identity: idB })
  const writer = first.room.base.local.key
  t.is(first.room.base.local.length, 0, 'let in, and never wrote')

  await a.people.setBan(idB.key, true, [writer])
  await eventually(() => !first.room.base.writable)
  await first.close()

  // It reopens read-only: its writer was in the room, and isn't now. Nothing to wait for
  const { room } = await openRoom(t, swarmB, { dir, invite, identity: idB })
  t.absent(room.base.writable)
  await t.exception(
    room.meetings.setRsvp('000000000000001-00000000', '2026-10-19', 'yes'),
    /owner removed/
  )
})

test('should say a room without an identity waits to be let in, once the wait is over', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const identity = await newIdentity()
  const a = (await openRoom(t, swarmA, { identity })).room
  await a.people.setOwner()
  const { room } = await openRoom(t, swarmB, { invite: await a.getInvite() })
  await a.people.setBan(b4a.alloc(32, 7), true, [room.base.local.key]) // its writer goes
  await eventually(() => !room.base.writable)

  room.waitToWrite = 50
  await t.exception(room.messages.addMessage('anyone?', { at: Date.now() }), NOT_IN)
  t.is(room.base.local.length, 0, 'nothing written')
})
