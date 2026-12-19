const test = require('brittle')
const z32 = require('z32')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const BlindPairing = require('blind-pairing')
const Account = require('../workers/lib/account')
const Room = require('../workers/lib/room')
const Dispatch = require('../spec/dispatch')
const { Identity, generateWords } = require('../workers/lib/identity')
const { Answer, deviceCode } = require('../workers/lib/devices')
const { createSwarms, waitFor, sleep } = require('./helpers')
const {
  SLOW,
  openSession,
  openAccount,
  eventually,
  textsOf,
  hasText,
  roomsOpen,
  noop
} = require('./helpers/devices')

test('should note when this device was last open', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await Identity.from(generateWords())
  const { account } = await openAccount(t, swarm, { identity, origin: 'created', seenEvery: 30 })
  const [{ at }] = await account.devices.getDevices()
  await eventually(async () => (await account.devices.getDevices())[0].seen > at + 30)
  const devices = waitFor(account, 'devices')
  await sleep(100)
  t.ok(await devices, 'the list goes out again when it changes')
  t.is(
    (await account.devices.getDevices())[0].name,
    'Device · ' + deviceCode(account.base.local.key)
  )
})

test('should list a room whose members are all away as syncing', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await Identity.from(generateWords())
  const { account } = await openAccount(t, swarm, { identity, origin: 'created' })
  const { invite } = BlindPairing.createInvite(crypto.randomBytes(32))
  const away = { id: 'a'.repeat(32), name: 'Away', invite: z32.encode(invite), info: { at: 1 } }
  await account.base.append(Dispatch.encode('@capy/add-room', away))
  const [listed] = await eventually(async () => {
    const rooms = await account.roomList.getRooms()
    return rooms.length === 1 && rooms
  })
  t.is(listed.syncing, true, 'on the list, not open yet')
  t.exception(() => account.transfers.typing(away.id), /Room not found/)
})

test('should list a room that keeps you out as refused on your other device', SLOW, async (t) => {
  const [swarmA, swarmB, swarmB2] = await createSwarms(t, 3)
  const sa = (await openSession(t, swarmA)).session
  sa.newWords()
  await sa.create({ name: 'ana', look: 1 })
  const a = sa.requireAccount()
  const design = await a.roomList.addRoom('Design', { at: 1 })
  const sb = (await openSession(t, swarmB)).session
  sb.newWords()
  await sb.create({ name: 'bruno', look: 2 })
  const words = await sb.getWords()
  const b = sb.requireAccount()
  const joined = await b.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  await eventually(async () =>
    (await a.members.getMembers(design)).some((m) => m.key === sb.me.key)
  )

  // Ana keeps bruno out. His words on another device bring his account, and the room
  // says no to it: it's listed as refused, not as coming over, and isn't asked again
  await a.contactBook.setContact(sb.me.key, { blocked: true })
  await eventually(async () => (await b.roomList.getRooms())[0].banned)
  const opened = await openSession(t, swarmB2, { name: 'Laptop' })
  await opened.session.restore(words)
  await waitFor(opened.session, 'identity', (me) => me && opened.session.state === 'ready')
  const b2 = opened.session.requireAccount()
  const [room] = await eventually(async () => {
    const rooms = await b2.roomList.getRooms()
    return rooms[0]?.refused && rooms
  })
  t.is(room.id, joined)
  t.is(room.refused, 'The room refused this invite')
  t.absent(room.syncing)
  await b2._syncRooms()
  t.absent(b2.rooms.has(joined), 'not asked again')

  // Its invite asks it again (it isn't a room this device is in): the same refusal
  const invite = (await a.roomList.getRooms())[0].invite
  const existing = []
  const rejoined = []
  b2.on('existing-room', (id, back) => {
    existing.push(id)
    rejoined.push(back)
  })
  await t.exception(b2.roomList.joinRoom(invite), /The room refused this invite/)
  t.alike(existing, [], 'not "already in this room"')
  t.is(
    (await b2.roomList.getRooms())[0].refused,
    'The room refused this invite',
    'still listed as refused'
  )

  // Let back in, the invite opens the room on the list
  await a.contactBook.setContact(sb.me.key, { blocked: false })
  t.is(await b2.roomList.joinRoom(invite), joined, 'the room on the list opens')
  t.alike(existing, [joined])
  t.alike(rejoined, [true], 'and it says he is back in, not already in')
  t.ok(b2.rooms.get(joined).opened)
  const [open] = await b2.roomList.getRooms()
  t.absent(open.refused, 'no longer refused')
})

test('should close a room or an account that waits to be let in', async (t) => {
  const [swarmM, swarmR] = await createSwarms(t, 2)
  // A member that answers with keys no base has, so whoever asks waits forever to write
  const blind = new BlindPairing(swarmM)
  t.teardown(() => blind.close())
  const roomKey = crypto.randomBytes(32)
  const room = BlindPairing.createInvite(roomKey)
  blind.addMember({
    discoveryKey: room.discoveryKey,
    onadd: (request) => {
      request.open(room.publicKey)
      request.confirm({ key: roomKey, encryptionKey: crypto.randomBytes(32) })
    }
  })
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  swarmR.on('connection', (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  })
  const waiting = new Room(store.namespace('room'), swarmR, { invite: z32.encode(room.invite) })
  const opening = waiting.ready()
  await eventually(() => waiting.base !== null)
  await waiting.close()
  await t.exception(opening, /The room closed/)

  // The same for an account: a device of yours that answers with keys of no account
  const words = generateWords()
  const [one, two] = [await Identity.from(words), await Identity.from(words)]
  const fake = { key: crypto.randomBytes(32), encryptionKey: crypto.randomBytes(32) }
  const answer = new Answer(blind, one, () => fake)
  t.teardown(() => answer.close())
  const account = new Account(store.namespace('account'), swarmR, { identity: two, pair: true })
  const pending = account.ready()
  await eventually(() => account.base !== null)
  t.ok(account.pairing, 'let in, waiting to write')
  t.exception(() => account.opener.useLinkCode('abcd-efgh'), /Not waiting/, 'asked already')
  // A device asking it meanwhile waits for it to open, and gets nothing when it never does
  const asked = account.opener._letIn({
    key: crypto.randomBytes(32),
    at: 1,
    name: 'x',
    platform: ''
  })
  await account.close()
  await t.exception(pending, /The account closed/)
  t.is(await asked, null)
})

test('should ask a room to let its writer in again, once at a time', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await Identity.from(generateWords()), await Identity.from(generateWords())]
  const a = (await openAccount(t, swarmA, { identity: idA, origin: 'created' })).account
  const b = (await openAccount(t, swarmB, { identity: idB, origin: 'created' })).account
  const room = await a.roomList.addRoom('Design', { at: 1 })
  const joined = await b.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  const r = b.roomOpen._room(joined)
  r.askAgain()
  const asking = r._asking
  r.askAgain()
  t.is(r._asking, asking, 'one ask at a time')
  await asking
  t.is(r._asking, null)
  t.ok(r.base.writable, 'a writer already: nothing changes')

  // A room with no invite (one made here, before it has its info) has nobody to ask
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const lone = new Room(store, swarmA, { identity: idA })
  await lone.ready()
  lone.askAgain()
  t.is(lone._asking, null)
  await lone.close()
  t.ok(room)
})

test('should open the account again only for the account it has', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session } = await openSession(t, swarm)
  session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const account = session.account
  await session._moved({}) // an account this session no longer has
  t.is(session.account, account)
  const moving = session._moved(account)
  await session.logout() // while the old one closes
  await moving
  t.is(session.account, null, 'logged out, nothing opened again')
})

test('should stop waiting when the session logs out', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session, words } = await openSession(t, swarm)
  await session.restore(generateWords())
  t.is(session.state, 'pairing')
  await session.logout()
  t.is(session.state, 'none')
  t.is(words.saved, null)
  t.exception(() => session.startFresh(), /Not waiting/)
  t.exception(() => session.useLinkCode('abcd-efgh'), /Not waiting/)
  const account = new Account(new Corestore(await t.tmp()), swarm)
  await account.ready()
  t.exception(() => account.opener.linkCode(), /Devices need an identity/)
  t.exception(() => account.opener.startFresh(), /Not waiting/, 'an open account waits for nobody')
  await t.exception(account.devices.removeDevice('ab'.repeat(32)), /Devices need an identity/)
  await t.exception(account.devices.removeUnopened(), /Devices need an identity/)
  t.alike(await account.roomList.getRooms(), [])
  await account.close()
  await account.store.close()
})

// The words are the whole identity: a device logs in with them alone, whatever became of your
// other devices. It never waits for one it has no need of, and never for one that's gone
test('should log in again on a device whose other devices are gone for good', SLOW, async (t) => {
  const [swarmA, swarmB, swarmA2, swarmA3] = await createSwarms(t, 4)
  const first = await openSession(t, swarmA)
  const sa = first.session
  sa.newWords()
  await sa.create({ name: 'lia', look: 1 })
  const words = await sa.getWords()
  const a = sa.requireAccount()
  const design = await a.roomList.addRoom('Design', { at: 1 })
  await a.messages.addMessage(design, 'hello', { at: Date.now() })

  // The only device: log out, the same words again, and it opens from disk
  await sa.logout()
  await sa.restore(words)
  t.is(sa.state, 'ready', 'no other device to look for')
  t.alike(await textsOf(sa.requireAccount(), design), ['hello'], 'its room and messages')

  // A second app with the same words comes in, and is never seen again
  const second = await openSession(t, swarmB, { name: 'Laptop' })
  await second.session.restore(words)
  await waitFor(second.session, 'identity', (me) => me && second.session.state === 'ready')
  const b = second.session.requireAccount()
  await eventually(roomsOpen(b, 1))
  await eventually(() => b.roomOpen._room(design).base.writable)
  await b.messages.addMessage(design, 'from the laptop', { at: Date.now() })
  const a1 = sa.requireAccount()
  await eventually(hasText(a1, design, 'from the laptop'))
  await eventually(async () => (await a1.devices.getDevices()).every((device) => device.opened))
  await second.close()
  await swarmB.destroy()

  // Alone again, this device goes on: it writes, logs out and in, and restarts
  const later = await a1.roomList.addRoom('Later', { at: 2 })
  await a1.messages.addMessage(design, 'alone', { at: Date.now() })
  await sa.logout()
  await sa.restore(words)
  t.is(sa.state, 'ready', 'still nothing to wait for')
  await first.close()
  await swarmA.destroy()
  const again = await openSession(t, swarmA2, { dir: first.dir, words: first.words })
  t.is(again.session.state, 'ready', 'and after a restart')
  const a2 = again.session.requireAccount()
  t.ok(a2.base.writable)
  t.ok(
    (await a2.roomList.getRooms()).some((room) => room.id === later),
    'the room made alone'
  )
  t.alike(await textsOf(a2, design), ['hello', 'from the laptop', 'alone'])
  await a2.roomList.addRoom('Third', { at: 3 })
  await again.close()
  await swarmA2.destroy()
  const third = await openSession(t, swarmA3, { dir: first.dir, words: first.words })
  t.is(third.session.state, 'ready')
  t.is((await third.session.requireAccount().roomList.getRooms()).length, 3)
})
