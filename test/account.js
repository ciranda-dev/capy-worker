const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const Corestore = require('corestore')
const Autobase = require('autobase')
const Account = require('../workers/lib/account')
const Dispatch = require('../spec/dispatch')
const { isValidInvite } = require('../workers/lib/rules')
const { signable } = require('../workers/lib/identity')
const { createSwarms, newIdentity, next, storage } = require('./helpers')
const { openAccount, nextTexts, until } = require('./helpers/account')
const { Base } = require('../workers/lib/lost')
const secure = require('./helpers/secure')

test('should add rooms that keep their messages apart', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm)

  const updated = next(account, 'update')
  const design = await account.roomList.addRoom('Design', { at: 1 })
  const sync = await account.roomList.addRoom('Weekly sync', { at: 2 })
  await updated

  const rooms = await account.roomList.getRooms()
  t.alike(
    rooms.map((room) => [room.id, room.name]),
    [
      [design, 'Design'],
      [sync, 'Weekly sync']
    ],
    'listed oldest first'
  )
  t.ok(isValidInvite(rooms[0].invite), 'each with its invite')
  t.not(rooms[0].invite, rooms[1].invite, 'one invite per room')

  const pushed = []
  account.on('messages', (roomId, messages) => {
    for (const message of messages) pushed.push([roomId, message.text])
  })
  const sent = nextTexts(account, design)
  await account.messages.addMessage(design, 'only in design', { at: 3 })
  await sent
  t.alike(pushed, [[design, 'only in design']], 'nothing for the other room')
})

test('should list a room without info first', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm)
  await account.roomList.addRoom('Timed', { at: 1 })
  await account.roomList.addRoom('Untimed')

  const rooms = await account.roomList.getRooms()
  t.alike(
    rooms.map((room) => room.name),
    ['Untimed', 'Timed']
  )
})

test('should push only the messages the view has not seen', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm)
  const id = await account.roomList.addRoom('Design', { at: 1 })

  const first = next(account, 'messages', (roomId) => roomId === id)
  await account.messages.addMessage(id, 'one', { at: 2 })
  const [, [message]] = await first
  t.is(message.text, 'one')
  t.ok(message.mine, 'marked as mine')
  t.ok(/^[0-9a-f]{64}$/.test(message.from), 'without an identity, from is the writer key')
  t.ok(message.legacy, 'and the message is unsigned, as before 1.6')
  t.absent(message.verified)
  t.is(message.at, 2)

  const second = nextTexts(account, id)
  await account.messages.addMessage(id, 'two', { at: 3 })
  t.alike(await second, ['two'], 'only the new one')
})

test('should send a made-up Capy name as the text it is (10.12)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm)
  const id = await account.roomList.addRoom('Design', { at: 1 })
  const sent = nextTexts(account, id)
  await account.messages.addMessage(id, 'a newer :capy-brand-new: and :capy-laugh:', { at: 2 })
  t.alike(
    await sent,
    ['a newer :capy-brand-new: and :capy-laugh:'],
    'it goes, and is read as typed'
  )
})

test('should send every room again to a window that opens later', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm)
  const id = await account.roomList.addRoom('Design', { at: 1 })
  const first = nextTexts(account, id)
  await account.messages.addMessage(id, 'one', { at: 2 })
  t.alike(await first, ['one'])

  const again = nextTexts(account, id)
  const peers = next(account, 'peers', (roomId) => roomId === id)
  const members = next(account, 'members', (roomId) => roomId === id)
  account.refresher.resend()
  t.alike(await again, ['one'], 'the messages the view had, again')
  t.is((await peers)[1], 0, 'and who is online')
  t.alike(
    (await members)[1],
    await account.members.getMembers(id),
    'and the members, though unchanged'
  )
})

test('should let a second device join a room by invite', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = (await openAccount(t, swarmA)).account
  const b = (await openAccount(t, swarmB)).account
  const roomA = await a.roomList.addRoom('Design', { at: 1 })
  const [{ invite }] = await a.roomList.getRooms()

  const counted = Promise.all([next(a, 'peers', (id) => id === roomA), next(b, 'peers')])
  const roomB = await b.roomList.joinRoom(invite)
  const [joined] = await b.roomList.getRooms()
  t.is(joined.id, roomB, 'on the list of the device that joined')
  t.ok(joined.info.joined > joined.info.at, 'with when this device came in')
  t.absent((await a.roomList.getRooms())[0].info.joined, 'the device that made it was always there')
  t.is(joined.name, 'Design', 'the name comes with the room')
  t.is(joined.invite, invite)
  t.alike(
    (await counted).map(([, count]) => count),
    [1, 1],
    'each sees the other one'
  )

  const received = next(a, 'messages', (id) => id === roomA)
  await b.messages.addMessage(roomB, 'hi from B', { at: 2 })
  const [, [message]] = await received
  t.is(message.text, 'hi from B')
  t.absent(message.mine, 'not mine on the other device')
})

test('should count the people of a room joined over a connection it already had', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = (await openAccount(t, swarmA)).account
  const b = (await openAccount(t, swarmB)).account
  await a.roomList.addRoom('Design', { at: 1 })
  const designB = await b.roomList.joinRoom((await a.roomList.getRooms())[0].invite)

  const sync = await a.roomList.addRoom('Weekly sync', { at: 2 })
  const { invite } = (await a.roomList.getRooms()).find((room) => room.id === sync)
  const counted = Promise.all([
    next(a, 'peers', (id) => id === sync),
    next(b, 'peers', (id) => id !== designB)
  ])
  await b.roomList.joinRoom(invite)

  t.is(swarmB.connections.size, 1, 'both rooms over one connection')
  t.alike(
    (await counted).map(([, count]) => count),
    [1, 1],
    'counted in the second room too'
  )
})

test('should open every room again when it opens again', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const first = await openAccount(t, swarm, { dir })
  const design = await first.account.roomList.addRoom('Design', { at: 1 })
  const sync = await first.account.roomList.addRoom('Weekly sync', { at: 2 })
  const sent = nextTexts(first.account, sync)
  await first.account.messages.addMessage(sync, 'still here?', { at: 3 })
  await sent
  const before = await first.account.roomList.getRooms()
  await first.account.close()
  await first.store.close()

  const { account } = await openAccount(t, swarm, { dir, ready: false })
  const texts = nextTexts(account, sync)
  await account.ready()

  t.alike(await account.roomList.getRooms(), before, 'the same list')
  t.alike(await texts, ['still here?'], 'with its messages')
  t.ok(account.rooms.get(design).opened, 'the other room is open too')
})

test('should open the account and its other rooms when one room cannot open', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const first = await openAccount(t, swarm, { dir })
  const design = await first.account.roomList.addRoom('Design', { at: 1 })
  const sync = await first.account.roomList.addRoom('Weekly sync', { at: 2 })
  const notes = await first.account.roomList.addRoom('Notes', { at: 3 })
  const plain = await first.account.roomList.addRoom('Plain', { at: 4 })
  await first.account.close()
  await first.store.close()

  const { account } = await openAccount(t, swarm, { dir, ready: false })
  const dk = 'ffjjsaknkbw7pg7x8qbmfyqq44tyhhzk4r7irfcq67uodrbxqb8o'
  const failing = {
    [design]: new Error(`DECODING_ERROR: Groups are not supported (discovery key: ${dk})`),
    [notes]: new Error('Cannot read properties of null'),
    [plain]: 'rejected with no Error at all'
  }
  const newRoom = account.roomOpen._newRoom.bind(account.roomOpen)
  account.roomOpen._newRoom = (id, ...args) => {
    const room = newRoom(id, ...args)
    if (failing[id]) room.ready = () => Promise.reject(failing[id])
    return room
  }
  const said = []
  const error = console.error
  console.error = (...args) => said.push(args.join(' '))
  try {
    await account.ready()
  } finally {
    console.error = error
  }

  const rooms = await account.roomList.getRooms()
  const of = (id) => rooms.find((room) => room.id === id)
  t.ok(account.opened, 'the account opened')
  t.ok(account.rooms.get(sync).opened, 'and the room that can')
  t.is(of(design).broken, true, "the one that can't is listed as not opened here")
  t.ok(of(design).refused.includes('Groups are not supported'))
  t.is(of(notes).broken, true)
  t.is(of(plain).refused, 'rejected with no Error at all')
  t.absent(of(sync).broken)
  const line = said.find((text) => text.includes('Groups are not supported'))
  t.ok(line.includes('(core ffjjsakn…)'), 'the log tells the core by its first characters')
  t.absent(line.includes(dk), 'never its whole key')
  t.ok(said.some((text) => text.includes('Cannot read properties of null')))
})

test('should reopen a joined room with no member online', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = (await openAccount(t, swarmA)).account
  await a.roomList.addRoom('Design', { at: 1 })
  const [{ invite }] = await a.roomList.getRooms()
  const dir = await t.tmp()
  const b = await openAccount(t, swarmB, { dir })
  const id = await b.account.roomList.joinRoom(invite)
  const local = b.account.rooms.get(id).base.local
  const { referrer } = await Autobase.getUserData(local)
  t.ok(b4a.equals(referrer, b.account.rooms.get(id).base.key), "the room's key, kept from then on")
  await b.account.close()
  await b.store.close()
  await a.close()

  const { account } = await openAccount(t, swarmB, { dir })

  await until(() => account.rooms.get(id)?.opened)
  t.ok(account.rooms.get(id).base.writable, 'back in the room without pairing again')
})

test('should page back through older messages', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm)
  const id = await account.roomList.addRoom('Design', { at: 1 })
  const pushed = []
  account.on('messages', (roomId, messages) => pushed.push(...messages))
  for (const [i, text] of ['one', 'two', 'three'].entries()) {
    const sent = nextTexts(account, id)
    await account.messages.addMessage(id, text, { at: i + 2 })
    await sent
  }

  const older = await account.messages.getOlder(id, pushed[2].id)
  t.alike(
    older.map((message) => message.text),
    ['one', 'two']
  )
})

test('should refuse what breaks the rules', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm)

  await t.exception(account.roomList.addRoom('   '), /name must be 1 to 64 characters/)
  await t.exception(account.roomList.joinRoom('not z32!'), /invite is not valid/)
  await t.exception(account.roomList.joinRoom('y'.repeat(106)), /invite is not valid/)
  t.is(account.rooms.size, 0, 'free to try again after a bad invite')
  await t.exception(account.messages.addMessage('nope', 'oi', { at: 1 }), /Room not found/)
  await t.exception(account.messages.getOlder('nope', 'x'), /Room not found/)

  const id = await account.roomList.addRoom('Design', { at: 1 })
  await t.exception(account.messages.addMessage(id, '   ', { at: 2 }), /1 to 4096 characters/)
  await t.exception(account.messages.pin(id, 'x', true), /Pinning needs an identity/)
  await t.exception(
    account.messages.setReaction(id, '001700000000000-0a1b2c3d', '👍', true),
    /Reacting needs an identity/
  )
  await t.exception(account.messages.getOlder(id, 42), /before must be a message id/)

  const message = Dispatch.encode('@capy/add-message', { id: 'x', text: 'oi' })
  await t.exception(account.router.dispatch(message, {}), /Invalid op/)
})

test('should let a push in flight finish before it closes', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const account = new Account(store, swarm)
  const id = await account.roomList.addRoom('Design', { at: 1 })

  account.rooms.get(id).emit('update')
  account.rooms.get(id).emit('update')
  await account.close()
  t.ok(account.closed, 'closed without reading a closed view')
})

test('should keep the status of the identity, from its own devices only (12.7)', async (t) => {
  const [swarm, other] = await createSwarms(t, 2)
  const [me, stranger] = [await newIdentity(), await newIdentity()]
  const { account } = await openAccount(t, swarm, { identity: me })
  const { account: anonymous } = await openAccount(t, other)
  const say = (identity, signer, status, at) => {
    const record = { key: identity.key, status, until: 0, at }
    record.proof = signer.sign(signable.status(record))
    return Dispatch.encode('@capy/set-status', record)
  }
  const now = Date.now()
  await account.base.append([
    say(stranger, stranger, 'busy', now),
    say(me, stranger, 'busy', now),
    say(me, me, 'away', now)
  ])
  await account.base.update()
  t.is((await account.view.get('@capy/status', { key: me.key })).status, 'away')
  t.absent(await account.view.get('@capy/status', { key: stranger.key }))
  await account.base.append(say(me, me, 'busy', now - 1000))
  await account.base.update()
  t.is((await account.view.get('@capy/status', { key: me.key })).status, 'away', 'the newest wins')
  await anonymous.base.append(say(me, me, 'busy', now))
  await anonymous.base.update()
  t.absent(await anonymous.view.get('@capy/status', { key: me.key }))
  await t.exception(anonymous.readState.setStatus({ status: 'busy' }), /needs an identity/)
})

test('should say what it waits for while its rooms catch up, counted (1.0.15)', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const { account: a } = await openAccount(t, swarmA)
  const { account: b } = await openAccount(t, swarmB)
  const id = await a.roomList.addRoom('Design', { at: 1 })
  const alone = a.refresher.syncStatus()
  t.alike({ ...alone, applied: 0 }, { connections: 0, holders: 0, opening: 0, applied: 0 }, 'alone')
  t.ok(alone.applied > 0, 'its room applied what it holds')
  const joined = await b.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  const before = b.refresher.syncStatus().applied
  await a.messages.addMessage(id, 'hello', { at: 2 })
  await until(
    () => b.refresher.syncStatus().connections > 0 && b.refresher.syncStatus().applied > before
  )
  t.pass('connected, and what came is applied')

  const mirror = { status: () => [{ connected: true }, { connected: false }] }
  b.mirror = mirror
  t.is(b.refresher.syncStatus().holders, 1)
  b.mirror = null

  b._here.add('x'.repeat(32))
  b.rooms.set('x'.repeat(32), { awaitingWriter: false })
  b._here.add('y'.repeat(32))
  b.rooms.set('y'.repeat(32), { awaitingWriter: true })
  t.is(b.refresher.syncStatus().opening, 1, 'only the one that opens by itself')
  b.rooms.delete('x'.repeat(32))
  b.rooms.delete('y'.repeat(32))
  t.ok(b._live.has(joined))
})

const within = (promise, ms = 20000) =>
  Promise.race([
    promise.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), ms).unref())
  ])

// a view read of a block no peer will ever send, which only the room's close ends
const neverSent = (core) => core.get(core.length + 100)

async function roomsHere(t, swarm, dir) {
  const first = await openAccount(t, swarm, { dir })
  const stuck = await first.account.roomList.addRoom('Design', { at: 1 })
  const drive = await first.account.rooms.get(stuck).drives.own()
  await drive.put('/notes.txt', b4a.from('kept here'))
  const files = [drive.core.discoveryKey, (await drive.getBlobs()).core.discoveryKey]
  const fine = await first.account.roomList.addRoom('Weekly', { at: 2 })
  const late = await first.account.roomList.addRoom('Retro', { at: 3 })
  const stuckKey = first.account.rooms.get(stuck).base.discoveryKey
  await first.account.close()
  await first.store.close()
  return { stuck, fine, late, stuckKey, files }
}

const stalling = (account, stalls) => {
  const newRoom = account.roomOpen._newRoom.bind(account.roomOpen)
  account.roomOpen._newRoom = (id, opts, space) => {
    const room = newRoom(id, opts, space)
    if (stalls[id]) stalls[id](room)
    return room
  }
}

test('should open an account whose room waits for blocks no peer sends, and leave it and log out', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const { stuck, fine, late, stuckKey, files } = await roomsHere(t, swarm, dir)
  const { account, store } = await openAccount(t, swarm, { dir, ready: false })
  let release = null
  const released = new Promise((resolve) => (release = resolve))
  stalling(account, {
    [stuck]: (room) => {
      const never = () => neverSent(room.base.view.core)
      room.people.getBanned = never
      room.files._fileDrives = never
      room.members.hasInvite = never
    },
    [late]: (room) => {
      const getBanned = room.people.getBanned.bind(room.people)
      room.people.getBanned = () => released.then(getBanned)
    }
  })
  t.ok(await within(account.ready()), 'the account opens all the same')
  t.ok(account._live.has(fine), 'with its other rooms')
  await until(() => account._stalled.has(stuck) && account._stalled.has(late))
  t.ok(account.rooms.get(stuck).opened, 'the room opened, its view did not')
  await t.exception(account.messages.addMessage(stuck, 'hi', { at: 4 }), /isn’t open here yet/)
  t.is(await account.roomList._roomOf('x'.repeat(64)), null, 'a join looks past it')
  const plan = account.erasePlan()
  t.ok(await within(plan), 'an erase plans without reading it')
  const stuckBase = b4a.toString(account.rooms.get(stuck).base.key, 'hex')
  t.ok(
    (await plan).made.some((one) => one.key === stuckBase),
    'from its key alone'
  )

  const contacts = new Promise((resolve) => account.once('contacts', resolve))
  release()
  await until(() => account._live.has(late))
  t.ok(await within(contacts), 'the contacts go again once it opens')
  await account.messages.addMessage(late, 'here at last', { at: 5 })
  t.absent(account._stalled.has(late), 'a room that opens late is no longer stalled')

  t.ok(await within(account.roomSettings.leaveRoom(stuck)), 'leaving it ends')
  const rooms = await account.roomList.getRooms()
  t.absent(
    rooms.some((room) => room.id === stuck),
    'and it is gone'
  )
  t.absent(swarm.status(stuckKey), 'its topic left')
  for (const discoveryKey of files) {
    t.absent(await store.storage.hasCore(discoveryKey), 'its files gone from the disk')
  }
  t.absent(account.refused.has(stuck), 'not said to have failed')
  t.ok(await within(account.logout()), 'logging out ends too')
})

test('should forget and close an account whose rooms wait for blocks no peer sends', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const { stuck, fine, stuckKey, files } = await roomsHere(t, swarm, dir)
  const checkLost = Base.prototype.checkLost
  t.teardown(() => (Base.prototype.checkLost = checkLost))
  Base.prototype.checkLost = function () {
    if (b4a.equals(this.discoveryKey, stuckKey)) return neverSent(this.view.core)
    return checkLost.call(this)
  }
  const { account, store } = await openAccount(t, swarm, { dir, ready: false })
  stalling(account, {
    [fine]: (room) => (room.people.getBanned = () => neverSent(room.base.view.core))
  })
  t.ok(await within(account.ready()), 'the account opens all the same')
  await until(() => account._stalled.has(stuck) && account._stalled.has(fine))
  t.absent(account.rooms.get(stuck).opened, 'one waits inside its open')
  await account.base.append(Dispatch.encode('@capy/forget-room', { id: stuck, at: Date.now() }))
  await until(() => !account.rooms.has(stuck) && !account._forgetting.has(stuck))
  t.absent(account.refused.has(stuck), 'forgotten from another device, it ends')
  t.absent(swarm.status(stuckKey), 'joined to no topic')
  for (const discoveryKey of files) {
    t.absent(await store.storage.hasCore(discoveryKey), 'its files gone from the disk')
  }
  t.ok(await within(account.close()), 'and the account closes with the other still waiting')
  t.absent(account.refused.has(fine), 'which did not fail either')
})

test('should leave and close an account whose live room has not finished opening', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const { stuck, late, stuckKey } = await roomsHere(t, swarm, dir)
  const { account } = await openAccount(t, swarm, { dir, ready: false })
  stalling(account, {
    [stuck]: (room) => {
      room.members.hasInvite = () => neverSent(room.base.view.core)
      room.people.leave = () => neverSent(room.base.view.core)
    }
  })
  const recaps = account.calls._recapsMissing.bind(account.calls)
  const waits = (live) => [stuck, late].some((id) => live.room === account.rooms.get(id))
  account.calls._recapsMissing = (live) =>
    waits(live) ? neverSent(live.room.base.view.core) : recaps(live)
  t.ok(await within(account.ready()), 'the account opens all the same')
  await until(() => account._live.has(stuck) && account._live.has(late))
  t.ok(account._opening.has(stuck), 'live, and still opening')
  t.ok(await within(account.erasePlan()), 'an erase plans without reading its view')
  const stuckRoom = account.rooms.get(stuck)
  stuckRoom.people.getDepartures = () => neverSent(stuckRoom.base.view.core)
  stuckRoom.getProfiles = () => neverSent(stuckRoom.base.view.core)
  stuckRoom.getRoomInfo = () => neverSent(stuckRoom.base.view.core)
  stuckRoom.calls.getMeetings = () => neverSent(stuckRoom.base.view.core)
  t.ok(await within(account.roomList.getRooms()), 'the room list reads past it')
  t.ok(
    (await account.roomList.getRooms()).find((one) => one.id === stuck).syncing,
    'listed as opening'
  )
  t.ok(await within(account.contactBook.getContacts()), 'and the contacts')
  t.ok(await within(account.links._watchRooms()), 'and the rooms a watch hears of')
  const range = { from: Date.now(), to: Date.now() + 86400000 }
  t.ok(await within(account.meetings.getUpcoming(range)), 'and the meetings')
  t.ok(await within(account.tasks.getCommitments()), 'and the commitments')
  const looked = account.roomList._roomOf('x'.repeat(64))
  t.ok(await within(looked), 'a join looks past it')
  t.ok(await within(account.roomSettings.leaveRoom(stuck)), 'leaving it ends')
  t.absent(swarm.status(stuckKey), 'its topic left')
  t.absent(account.refused.has(stuck), 'not said to have failed')
  t.ok(await within(account.close()), 'and the account closes with the other still opening')
  t.absent(account.refused.has(late), 'which did not fail either')
})

test('should give a room its profile once its open ends, when it changed meanwhile', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const side = await secure.openAccount(t, swarm)
  const design = await side.account.roomList.addRoom('Design', { at: 1 })
  await side.account.close()
  const account = new Account(side.store.namespace('account'), swarm, {
    identity: side.identity,
    secureDir: side.secureDir
  })
  let release = null
  const released = new Promise((resolve) => (release = resolve))
  const recaps = account.calls._recapsMissing.bind(account.calls)
  account.calls._recapsMissing = (live) =>
    live.room === account.rooms.get(design) ? released.then(() => recaps(live)) : recaps(live)
  await account.ready()
  await until(() => account._live.has(design))
  t.ok(account._opening.has(design), 'live and still opening')
  t.ok(await within(account.contactBook._banIn(b4a.alloc(32, 7))), 'a ban waits for it no longer')
  await account.roomList.setProfile({ name: 'renamed', look: 2, status: '' })
  const before = await account.rooms.get(design).people.getProfile(side.identity.key)
  t.not(before?.name, 'renamed', 'it is passed by meanwhile')
  release()
  await until(() => !account._opening.has(design))
  const room = account.rooms.get(design)
  t.is((await room.people.getProfile(side.identity.key)).name, 'renamed', 'the room has it')
  await account.close()
})

test('should give a profile to a room whose open failed once it was live', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const side = await secure.openAccount(t, swarm)
  const design = await side.account.roomList.addRoom('Design', { at: 1 })
  await side.account.close()
  const account = new Account(side.store.namespace('account'), swarm, {
    identity: side.identity,
    secureDir: side.secureDir
  })
  const recaps = account.calls._recapsMissing.bind(account.calls)
  account.calls._recapsMissing = (live) =>
    live.room === account.rooms.get(design) ? Promise.reject(new Error('no')) : recaps(live)
  await account.ready()
  t.ok(account._live.has(design) && !account._opening.has(design), 'live, its open over')
  await account.roomList.setProfile({ name: 'renamed', look: 2, status: '' })
  const room = account.rooms.get(design)
  t.is((await room.people.getProfile(side.identity.key)).name, 'renamed', 'the room has it')
  await account.close()
})

test('should leave and erase rooms whose refresh waits for blocks no peer sends', async (t) => {
  t.timeout(90000)
  const [swarm] = await createSwarms(t, 1)
  const { account, secureDir } = await secure.openAccount(t, swarm)
  const design = await account.roomList.addRoom('Design', { at: 1 })
  const vault = await account.roomList.addRoom('Vault', { at: 2 }, { secure: true })
  const refresh = account.refresher._refresh.bind(account.refresher)
  account.refresher._refresh = (id, live) =>
    [design, vault].includes(id) ? neverSent(live.room.base.view.core) : refresh(id, live)
  account._live.get(design).push()
  account._live.get(vault).push()
  const topic = account.rooms.get(design).base.discoveryKey
  const designRoom = account.rooms.get(design)
  designRoom.people.leave = () => neverSent(designRoom.base.view.core)
  const vaultRoom = account.rooms.get(vault)
  const getOwner = vaultRoom.getOwner.bind(vaultRoom)
  vaultRoom.getOwner = () => neverSent(vaultRoom.base.view.core)
  await t.exception(
    account.roomSettings.eraseRoom(vault, { everyone: true }),
    /isn’t open here yet/
  )
  vaultRoom.getOwner = getOwner
  t.ok(await within(account.roomSettings.leaveRoom(design)), 'leaving one ends')
  t.absent(account.rooms.has(design))
  t.absent(swarm.status(topic), 'its topic left')
  const plain = await account.roomList.addRoom('Plain', { at: 3 })
  const plainRoom = account.rooms.get(plain)
  plainRoom.people.leave = () => neverSent(plainRoom.base.view.core)
  plainRoom.files._fileDrives = () => neverSent(plainRoom.base.view.core)
  t.ok(
    await within(account.roomSettings.leaveRoom(plain)),
    'and one whose view is stuck with no refresh running'
  )
  t.ok(await within(account.roomSettings.eraseRoom(vault)), 'erasing one ends')
  t.absent(fs.existsSync(path.join(secureDir, vault)), 'nothing of it left on disk')
  await account.roomSettings._erase(vault, { reason: 'you' })
  t.pass('an erase of a room already gone ends')
})

test('should keep a room it cannot erase for everyone by hand, and erase one at its time here', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account, secureDir } = await secure.openAccount(t, swarm)
  const kept = await account.roomList.addRoom('Kept', { at: 1 }, { secure: true })
  const timed = await account.roomList.addRoom('Timed', { at: 2 }, { secure: true })
  const room = account.rooms.get(kept)
  const erase = room.details.erase.bind(room.details)
  room.details.erase = () => Promise.reject(new Error('Not writable'))
  const live = account._live.get(kept)
  let said = 0
  const sendErase = live.presence.messages.sendErase.bind(live.presence.messages)
  live.presence.messages.sendErase = (why) => {
    said++
    return sendErase(why)
  }
  live.readTimer = setTimeout(() => {}, 60000)
  const reading = live.readTimer
  await t.exception(account.roomSettings.eraseRoom(kept, { everyone: true }), /try again/)
  t.absent(live.erasing, 'the room stays usable')
  t.is(live.readTimer, reading, 'untouched')
  clearTimeout(reading)
  t.ok(
    (await account.roomList.getRooms()).some((one) => one.id === kept),
    'and listed'
  )
  t.is(said, 0, 'and nobody is told to erase it')
  room.details.erase = erase
  await account.roomSettings.eraseRoom(kept, { everyone: true })
  t.is(said, 1, 'told once it is written')
  t.absent(fs.existsSync(path.join(secureDir, kept)), 'erased when it can be')

  const late = await account.roomList.addRoom('Late', { at: 4 }, { secure: true })
  const slow = account.rooms.get(late)
  const lateLive = account._live.get(late)
  let lateSaid = 0
  lateLive.presence.messages.sendErase = () => lateSaid++
  const write = slow.details.erase.bind(slow.details)
  slow.details.erase = (why) =>
    new Promise((resolve) => setTimeout(resolve, 6000)).then(() => write(why))
  await t.exception(account.roomSettings.eraseRoom(late, { everyone: true }), /once it catches up/)
  t.absent(account._live.get(late).erasing, 'usable meanwhile')
  const gone = () => !fs.existsSync(path.join(secureDir, late))
  t.ok(await within(until(gone)), 'and erased here once it is written')
  t.is(lateSaid, 1, 'once members were told')

  const ended = await account.roomList.addRoom('Ended', { at: 3 }, { secure: true })
  account.rooms.get(ended).details.erase = () => Promise.reject(new Error('Not writable'))
  await account.roomSettings._erase(ended, { everyone: true, reason: 'ended' })
  t.absent(fs.existsSync(path.join(secureDir, ended)), 'one whose call ended goes here too')

  const other = account.rooms.get(timed)
  other.details.erase = () => neverSent(other.base.view.core)
  const ending = account.roomSettings._erase(timed, { everyone: true, reason: 'timer' })
  t.ok(await within(ending), 'one at its time ends')
  t.absent(fs.existsSync(path.join(secureDir, timed)), 'and goes from this device all the same')
})

test('should erase a secure room at its time while its refresh waits, and when its call ends during a refused erase', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account, secureDir } = await secure.openAccount(t, swarm)
  const timed = await account.roomList.addRoom('Timed', { at: 1 }, { secure: true })
  const ended = await account.roomList.addRoom('Ended', { at: 2 }, { secure: true })
  const refresh = account.refresher._refresh.bind(account.refresher)
  account.refresher._refresh = (id, live) =>
    id === timed ? neverSent(live.room.base.view.core) : refresh(id, live)
  account._live.get(timed).push()
  clearTimeout(account._spaces.get(timed).timer)
  account._spaces.get(timed).eraseAt = Date.now() + 500
  account.roomList._armErase(timed)
  const goneTimed = () => !fs.existsSync(path.join(secureDir, timed))
  t.ok(await within(until(goneTimed)), 'erased at its time all the same')

  const room = account.rooms.get(ended)
  room.details.erase = () =>
    new Promise((resolve, reject) => setTimeout(() => reject(new Error('Not writable')), 200))
  const byHand = account.roomSettings.eraseRoom(ended, { everyone: true }).catch((err) => err)
  await new Promise((resolve) => setTimeout(resolve, 50))
  const empty = account.roomSettings._erase(ended, { everyone: true, reason: 'ended' })
  t.ok(/try again/.test((await byHand).message), 'the hand erase is refused')
  await empty
  t.absent(fs.existsSync(path.join(secureDir, ended)), 'the call that ended still erases it here')
})

test('should open the account again on the same store after a room waited inside its base', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const { stuck, stuckKey } = await roomsHere(t, swarm, dir)
  const open = Base.prototype._open
  t.teardown(() => (Base.prototype._open = open))
  Base.prototype._open = async function () {
    await open.call(this)
    if (b4a.equals(this.discoveryKey, stuckKey)) await neverSent(this.view.core)
  }
  const store = new Corestore(dir)
  t.teardown(() => store.close())
  const account = new Account(store.namespace('account'), swarm, { keysDir: dir + '-keys' })
  t.ok(await within(account.ready()), 'the account opens all the same')
  await until(() => account._stalled.has(stuck))
  t.ok(await within(account.close()), 'and closes')
  Base.prototype._open = open
  const again = new Account(store.namespace('account'), swarm, { keysDir: dir + '-keys' })
  t.ok(await within(again.ready()), 'then opens again on the same store')
  t.ok(await within(until(() => again._live.has(stuck))), 'with the room it let go of')
  await again.close()
})

test('should open and close an account whose secure room waits for blocks no peer sends', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const side = await secure.openAccount(t, swarm)
  const vault = await side.account.roomList.addRoom('Vault', { at: 1 }, { secure: true })
  await side.account.close()
  const reopen = () =>
    new Account(side.store.namespace('account'), swarm, {
      identity: side.identity,
      secureDir: side.secureDir
    })
  const account = reopen()
  stalling(account, {
    [vault]: (room) => (room.members._resumeInvite = () => neverSent(room.base.view.core))
  })
  t.ok(await within(account.ready()), 'the account opens all the same')
  t.ok(await within(account.close()), 'and closes')
  const again = reopen()
  await again.ready()
  t.ok(await within(until(() => again._live.has(vault))), 'and its secure room is still there')
  await again.close()
})

test('should wipe a secure room at its time while its open waits for blocks no peer sends', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const side = await secure.openAccount(t, swarm)
  const vault = await side.account.roomList.addRoom('Vault', { at: 1 }, { secure: true })
  await side.account.roomList._keep(vault, Date.now() + 12000)
  await side.account.close()
  const account = new Account(side.store.namespace('account'), swarm, {
    identity: side.identity,
    secureDir: side.secureDir
  })
  const publish = account.roomOpen._publishProfile.bind(account.roomOpen)
  account.roomOpen._publishProfile = (room) =>
    room === account.rooms.get(vault) ? neverSent(room.base.view.core) : publish(room)
  const erased = []
  account.on('erased', (id, reason) => erased.push([id, reason]))
  t.ok(await within(account.ready()), 'the account opens all the same')
  await until(() => account._live.has(vault))
  t.ok(account._opening.has(vault), 'the room is live and still opening')
  const profile = account.roomList.setProfile({ name: 'ana', look: 1, status: '' })
  t.ok(await within(profile), 'a profile edit does not wait on it')
  const gone = () => !fs.existsSync(path.join(side.secureDir, vault))
  t.ok(await within(until(gone)), 'and is wiped at its time, nothing of it left on disk')
  t.absent(account._spaces.has(vault))
  t.absent(account._live.has(vault), 'nor live')
  t.ok(
    await within(
      until(() => erased.length > 0),
      3000
    ),
    'the window is told'
  )
  t.alike(erased, [[vault, 'timer']], 'that it was erased at its time')
  await account.roomList.setProfile({ name: 'ana', look: 2, status: '' })
  t.pass('a profile goes to the rooms left')
  await account.close()
})

test('should say a room that waits for blocks no peer sends is stalled, not opening for ever', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm)
  const quick = await account.roomList.addRoom('Design', { at: 1 })
  const fake = (awaitingWriter) => {
    const room = { awaitingWriter, release: null }
    room.ready = () => new Promise((resolve, reject) => (room.release = reject))
    room.close = async () => room.release(new Error('closed'))
    return room
  }
  const stuck = fake(false)
  const asks = fake(true)
  const stuckId = 'y'.repeat(32)
  const id = 'z'.repeat(32)
  account._here.add(stuckId)
  account._here.add(id)
  const updates = []
  account.on('update', () => updates.push(account._stalled.has(stuckId)))
  const stuckOpen = account.roomOpen._openRoom(stuckId, stuck).catch(() => {})
  const opening = account.roomOpen._openRoom(id, asks).catch(() => {})
  t.teardown(() => {
    stuck.release(new Error('done'))
    asks.release(new Error('done'))
  })
  t.is(account.refresher.syncStatus().opening, 1, 'opening at first')
  await until(() => account._stalled.has(stuckId))
  t.ok(account._stalled.has(stuckId), 'then stalled, not opening for ever')
  t.ok(updates.includes(true), 'and the window is told')
  t.absent(account._stalled.has(id), 'a wait for a member to let it in is no stall')
  t.absent(account._stalled.has(quick), 'a room that opened in time is never marked')
  asks.awaitingWriter = false
  await new Promise((resolve) => setTimeout(resolve, 1500))
  t.absent(account._stalled.has(id), 'once let in, its time starts then')
  t.is(account.refresher.syncStatus().opening, 1, 'and it is opening')

  updates.length = 0
  stuck.release(new Error('gone'))
  await stuckOpen
  t.absent(account._stalled.has(stuckId), 'forgotten once its open ends')
  t.is(updates.at(-1), false, 'and the window told again')

  await until(() => account._stalled.has(id))
  asks.awaitingWriter = true
  await until(() => !account._stalled.has(id))
  t.pass('a room asked to wait again is no longer stalled')

  const live = account._live.get(quick)
  const here = account._here.has(quick)
  account._live.delete(quick)
  account._stalled.add(quick)
  account._here.delete(quick)
  const away = (await account.roomList.getRooms()).find((one) => one.id === quick)
  t.absent(away.stalled, 'a room with nothing here yet is only coming over')
  account._here.add(quick)
  const shown = (await account.roomList.getRooms()).find((one) => one.id === quick)
  t.ok(shown.stalled, 'the room list says it is stalled')
  t.absent(shown.waiting, 'not that a member must let this device in')
  const real = account.rooms.get(quick)
  const before = real.awaitingWriter
  real.awaitingWriter = true
  const asking = (await account.roomList.getRooms()).find((one) => one.id === quick)
  real.awaitingWriter = before
  t.ok(asking.waiting && !asking.stalled, 'a room waiting for a member is only waiting')
  account._stalled.delete(quick)
  if (!here) account._here.delete(quick)
  account._live.set(quick, live)

  asks.release(new Error('gone'))
  await opening
  account._here.delete(stuckId)
  account._here.delete(id)
})

test('should reach a room still opening once it opens, and pass by one wiped meanwhile', async (t) => {
  t.timeout(60000)
  const [swarm] = await createSwarms(t, 1)
  const side = await secure.openAccount(t, swarm)
  const vault = await side.account.roomList.addRoom('Vault', { at: 1 }, { secure: true })
  await side.account.roomList._keep(vault, Date.now() + 12000)
  await side.account.close()
  const account = new Account(side.store.namespace('account'), swarm, {
    identity: side.identity,
    secureDir: side.secureDir
  })
  const publish = account.roomOpen._publishProfile.bind(account.roomOpen)
  account.roomOpen._publishProfile = (room) =>
    room === account.rooms.get(vault) ? neverSent(room.base.view.core) : publish(room)
  await account.ready()
  await until(() => account._live.has(vault))
  t.ok(account._opening.has(vault), 'live and still opening')
  const said = []
  const error = console.error
  console.error = (...args) => said.push(args.join(' '))
  t.teardown(() => (console.error = error))
  const reached = []
  const each = account._onEachOpen(({ room }) => reached.push(room.closing))
  await until(() => !fs.existsSync(path.join(side.secureDir, vault)))
  await each
  await until(() => !account._opening.has(vault))
  console.error = error
  t.alike(reached, [], 'a room wiped before its open ended is not reached')
  t.absent(
    said.some((line) => line.startsWith('room:')),
    'and nothing is said to have failed'
  )
  await account.close()
})

test('should ban a person in a room still opening once it opens, or fails once live', async (t) => {
  for (const fails of [false, true]) await bansOnceOpen(t, fails)
})

async function bansOnceOpen(t, fails) {
  const [swarm] = await createSwarms(t, 1)
  const side = await secure.openAccount(t, swarm)
  const design = await side.account.roomList.addRoom('Design', { at: 1 })
  await side.account.close()
  const account = new Account(side.store.namespace('account'), swarm, {
    identity: side.identity,
    secureDir: side.secureDir
  })
  let release = null
  const released = new Promise((resolve) => (release = resolve))
  const recaps = account.calls._recapsMissing.bind(account.calls)
  account.calls._recapsMissing = (live) =>
    live.room === account.rooms.get(design) ? released.then(() => recaps(live)) : recaps(live)
  if (fails) {
    account.calls._recapsMissing = () => released.then(() => Promise.reject(new Error('no')))
  }
  await account.ready()
  await until(() => account._live.has(design))
  t.ok(account._opening.has(design), 'live and still opening')
  const target = b4a.toString((await newIdentity()).key, 'hex')
  const blocking = account.contactBook.setContact(target, { blocked: true })
  setTimeout(release, 500)
  await blocking
  await until(() => !account._opening.has(design))
  const banned = await account.rooms.get(design).people.getBanned()
  t.ok(banned.has(target), 'the block reaches it once it ' + (fails ? 'fails' : 'opens'))
  await account.close()
}

test('should read the rooms left when one is wiped during the read', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await secure.openAccount(t, swarm)
  await account.roomList.addRoom('Design', { at: 1 })
  await account.roomList.addRoom('Sales', { at: 2 })
  const [, last] = [...account._live.keys()]
  const live = account._live.get(last)
  const read = account.meetings.getMeetings.bind(account.meetings)
  account.meetings.getMeetings = (id) => {
    account._live.delete(last)
    return read(id)
  }
  t.alike(
    await account.meetings.getUpcoming({ from: 0, to: 1000 }),
    [],
    'the one gone is passed by'
  )
  account._live.set(last, live)
})

test('should open no secure room that is unsealed once its account closed', async (t) => {
  t.timeout(60000)
  const [swarm] = await createSwarms(t, 1)
  let release = null
  const sealer = { seal: (text) => btoa(text), open: (sealed) => atob(sealed) }
  const side = await secure.openAccount(t, swarm, { sealer })
  const vault = await side.account.roomList.addRoom('Vault', { at: 1 }, { secure: true })
  const held = new Promise((resolve) => (release = resolve))
  const slow = { ...sealer, open: (sealed) => held.then(() => sealer.open(sealed)) }
  const account = await secure.restart(t, side, { sealer: slow })
  await account.close()
  release()
  await new Promise((resolve) => setTimeout(resolve, 1000))
  t.is(account._spaces.size, 0, 'nothing opened')
  t.absent(account.rooms.has(vault))
  t.ok(fs.existsSync(secure.stateFile(side.secureDir, vault)), 'and it is kept for next time')

  let open = null
  const opened = new Promise((resolve) => (open = resolve))
  const later = { ...sealer, open: (sealed) => opened.then(() => sealer.open(sealed)) }
  const again = await secure.restart(t, side, { sealer: later })
  await again.logout()
  open()
  await until(() => !fs.existsSync(path.join(side.secureDir, vault)))
  t.absent(fs.existsSync(path.join(side.secureDir, vault)), 'a log out meanwhile takes it')
})

test('should shut or wipe a secure room whose account closes while its store is made', async (t) => {
  t.timeout(60000)
  for (const forget of [false, true]) {
    const [swarm] = await createSwarms(t, 1)
    const side = await secure.openAccount(t, swarm)
    const vault = await side.account.roomList.addRoom('Vault', { at: 1 }, { secure: true })
    await side.account.close()
    const account = new Account(side.store.namespace('account'), swarm, {
      identity: side.identity,
      secureDir: side.secureDir
    })
    let release = null
    const held = new Promise((resolve) => (release = resolve))
    const space = account.roomList._space.bind(account.roomList)
    account.roomList._space = (id, state) => held.then(() => space(id, state))
    await account.ready()
    await (forget ? account.logout() : account.close())
    release()
    const here = () => fs.existsSync(secure.stateFile(side.secureDir, vault))
    if (forget) await until(() => !here())
    else await new Promise((resolve) => setTimeout(resolve, 1000))
    t.is(here(), !forget, forget ? 'logged out: gone' : 'closed: kept for next time')
    t.is(account._spaces.size, 0, 'and nothing stays open')
  }
})

test('should keep the last of a block and its unblock in an open room', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await secure.openAccount(t, swarm)
  const id = await account.roomList.addRoom('Design', { at: 1 })
  const people = account.rooms.get(id).people
  const target = b4a.toString((await newIdentity()).key, 'hex')
  const setBan = people.setBan.bind(people)
  let entered = null
  const inside = new Promise((resolve) => (entered = resolve))
  let release = null
  const held = new Promise((resolve) => (release = resolve))
  people.setBan = (...args) => {
    people.setBan = setBan
    entered()
    return held.then(() => setBan(...args))
  }
  const blocking = account.contactBook.setContact(target, { blocked: true })
  await inside
  await account.contactBook.setContact(target, { blocked: false })
  release()
  await blocking
  t.absent((await people.getBanned()).has(target), 'the unblock that came last wins')
  await account.contactBook.setContact(target, { blocked: true })
  t.ok((await people.getBanned()).has(target), 'and a block again bans them')
})

test('should give its profile to every room it can when one room refuses it', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account, identity } = await secure.openAccount(t, swarm)
  const refusing = await account.roomList.addRoom('Refusing', { at: 1 })
  const design = await account.roomList.addRoom('Design', { at: 2 })
  const publish = account.roomOpen._publishProfile.bind(account.roomOpen)
  account.roomOpen._publishProfile = (room) =>
    room === account.rooms.get(refusing) ? Promise.reject(new Error('no')) : publish(room)
  const said = []
  const error = console.error
  console.error = (...args) => said.push(args.join(' '))
  t.teardown(() => (console.error = error))
  await account.roomList.setProfile({ name: 'renamed', look: 2, status: '' })
  const room = account.rooms.get(design)
  t.is((await room.people.getProfile(identity.key)).name, 'renamed', 'the other room has it')
  let reached = 0
  account.roomOpen._publishProfile = (room) => {
    if (room === account.rooms.get(refusing)) return Promise.reject(new Error('no'))
    reached++
    return publish(room)
  }
  account.profile = { ...account.profile, at: 0 }
  await account._syncProfile()
  console.error = error
  t.is(reached, 1, 'and once it comes from the view, the room after the refusing one')
  t.ok(said.includes('profile of a room: no'), 'the refusal is said')
})

test('should know the cores of another room, open or still opening, as used elsewhere', async (t) => {
  t.timeout(60000)
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const { stuck, fine, stuckKey } = await roomsHere(t, swarm, dir)
  const checkLost = Base.prototype.checkLost
  t.teardown(() => (Base.prototype.checkLost = checkLost))
  Base.prototype.checkLost = function () {
    if (b4a.equals(this.discoveryKey, stuckKey)) return neverSent(this.view.core)
    return checkLost.call(this)
  }
  const { account } = await openAccount(t, swarm, { dir })
  await until(() => account._live.has(fine) && account.rooms.get(stuck)?.base?.local)
  const stuckRoom = account.rooms.get(stuck)
  const fineRoom = account.rooms.get(fine)
  t.absent(stuckRoom.opened, 'one waits inside its open')
  const hexOf = (room) => b4a.toString(room.base.local.discoveryKey, 'hex')
  t.ok(account.roomOpen._usedElsewhere(stuckRoom, hexOf(fineRoom)), 'an open room')
  t.ok(account.roomOpen._usedElsewhere(fineRoom, hexOf(stuckRoom)), 'and one still opening')
  t.absent(account.roomOpen._usedElsewhere(fineRoom, hexOf(fineRoom)), 'never its own')
})

test('should find a direct room still opening once it opens, and not wait for ever on one that never does', async (t) => {
  t.timeout(60000)
  const [swarm] = await createSwarms(t, 1)
  const side = await secure.openAccount(t, swarm)
  const stuckKey = b4a.toString((await newIdentity()).key, 'hex')
  const lateKey = b4a.toString((await newIdentity()).key, 'hex')
  const stuck = await side.account.contactBook.directRoom(stuckKey, 'hello')
  const late = await side.account.contactBook.directRoom(lateKey, 'hello')
  await side.account.close()
  const account = new Account(side.store.namespace('account'), swarm, {
    identity: side.identity,
    secureDir: side.secureDir
  })
  let release = null
  const released = new Promise((resolve) => (release = resolve))
  const recaps = account.calls._recapsMissing.bind(account.calls)
  account.calls._recapsMissing = (live) => {
    if (live.room === account.rooms.get(late)) return released.then(() => recaps(live))
    if (live.room !== account.rooms.get(stuck)) return recaps(live)
    const never = () => neverSent(live.room.base.view.core)
    live.room.getProfiles = never
    live.room.people.getDepartures = never
    return never()
  }
  await account.ready()
  await until(() => account._live.has(stuck) && account._live.has(late))
  t.ok(account._opening.has(stuck) && account._opening.has(late), 'both live and still opening')
  const someone = b4a.toString((await newIdentity()).key, 'hex')
  // the account's own opening may outlast the stall time: only one of the two is stalled here
  const stalled = account._stalled.has.bind(account._stalled)
  account._stalled.has = (id) => id !== late && stalled(id)
  const finding = account.contactBook.directRoom(lateKey)
  const other = account.contactBook.directRoom(someone).catch((err) => err)
  setTimeout(release, 500)
  t.is(await finding, late, 'the one that opens in time is found')
  t.ok(/Write a message first/.test((await other).message), 'and none is made up for someone else')
  await until(() => account._stalled.has(stuck))
  const looking = account.contactBook.directRoom(stuckKey, 'again').catch((err) => err)
  t.ok(await within(looking, 3000), 'one stalled is not waited on')
  t.ok(/isn’t open here yet/.test((await looking).message), 'and is not made again')
  t.is(account.rooms.size, 2, 'no second direct room')
  const [name, add] = [...account.contactAdds].find(([, one]) => one.room === stuck)
  account.contactAdds.set(name, { ...add, state: 'dropped' })
  const { invite } = await account.view.get('@capy/rooms', { id: stuck })
  account.contactOffers.set('joined', { key: stuckKey, kind: 'dm', state: 'joined', invite })
  const joined = account.contactBook.directRoom(stuckKey, 'again').catch((err) => err)
  t.ok(/isn’t open here yet/.test((await joined).message), 'nor one they made and this one joined')
  account.contactOffers.delete('joined')
  const dropped = account.contactBook.directRoom(stuckKey).catch((err) => err)
  t.ok(/Write a message first/.test((await dropped).message), 'one dropped holds nothing back')
  await account.close()
})

test('should end the call of a secure room and erase it here when its erase for everyone is refused', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account, secureDir } = await secure.openAccount(t, swarm)
  const vault = await account.roomList.addRoom('Vault', { at: 1 }, { secure: true })
  account.rooms.get(vault).details.erase = () => Promise.reject(new Error('Not writable'))
  const erased = []
  account.on('erased', (id, reason) => erased.push([id, reason]))
  await account.calls.endCall(vault)
  t.absent(fs.existsSync(path.join(secureDir, vault)), 'the call ended, it goes from this device')
  t.alike(erased, [[vault, 'owner']], 'and the window is told')

  const kept = await account.roomList.addRoom('Kept', { at: 2 }, { secure: true })
  account.rooms.get(kept).details.erase = () =>
    new Promise((resolve, reject) => setTimeout(() => reject(new Error('Not writable')), 200))
  const byHand = account.roomSettings.eraseRoom(kept, { everyone: true }).catch((err) => err)
  await new Promise((resolve) => setTimeout(resolve, 50))
  await account.calls.endCall(kept)
  t.ok(/try again/.test((await byHand).message), 'a hand erase refused meanwhile says so')
  t.absent(fs.existsSync(path.join(secureDir, kept)), 'and ending the call still erases it here')
})

test('should plan an erase with a room whose store closed and a room that never opened, files and all', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const { stuck, fine } = await roomsHere(t, swarm, dir)
  const { account } = await openAccount(t, swarm, { dir, ready: false })
  stalling(account, {
    [stuck]: (room) => (room._open = () => Promise.reject(new Error('broken')))
  })
  await account.ready()
  await until(() => account.refused.has(stuck))
  await account.rooms.get(fine).store.close()
  const plan = await account.erasePlan()
  const filesOf = (id) =>
    b4a.toString(account.opener._roomStore(id).namespace('room-files').ns, 'hex')
  t.ok(plan.namespaces.includes(filesOf(stuck)), 'the files of a room that never opened')
  t.ok(plan.namespaces.includes(filesOf(fine)), 'and of one whose store closed')
  const own = (id) => b4a.toString(account.opener._roomStore(id).ns, 'hex')
  t.ok(
    [stuck, fine].every((id) => plan.namespaces.includes(own(id))),
    'with their own'
  )
})

test('should name the files of a room still opening without opening their cores', async (t) => {
  t.timeout(60000)
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const { stuck, stuckKey, files: drives } = await roomsHere(t, swarm, dir)
  const checkLost = Base.prototype.checkLost
  t.teardown(() => (Base.prototype.checkLost = checkLost))
  Base.prototype.checkLost = function () {
    if (b4a.equals(this.discoveryKey, stuckKey)) return neverSent(this.view.core)
    return checkLost.call(this)
  }
  const { account, store } = await openAccount(t, swarm, { dir })
  await until(() => account.rooms.get(stuck)?.base?.local)
  const files = account.rooms.get(stuck).store.namespace('room-files')
  const old = files.get({ name: 'old' })
  await old.ready()
  await old.close()
  const listed = []
  for await (const discoveryKey of files.list(files.ns)) listed.push(discoveryKey)
  await files.close()
  const hex = (key) => b4a.toString(key, 'hex')
  const opened = []
  const watch = (core) => opened.push(hex(core.discoveryKey))
  store.watch(watch)
  const { cores } = await account.rooms.get(stuck).space.held()
  store.unwatch(watch)
  for (const discoveryKey of drives) {
    t.ok(cores.map(hex).includes(hex(discoveryKey)), 'its files are named')
  }
  t.alike(opened, [], 'and no core opened for it')
  const getAuth = Corestore.prototype.getAuth
  t.teardown(() => (Corestore.prototype.getAuth = getAuth))
  // one gone between the list and the read
  Corestore.prototype.getAuth = function (discoveryKey) {
    return b4a.equals(discoveryKey, listed[0]) ? null : getAuth.call(this, discoveryKey)
  }
  const named = (await account.rooms.get(stuck).space.held()).cores.map(hex)
  Corestore.prototype.getAuth = getAuth
  t.ok(
    listed.every((discoveryKey) => named.includes(hex(discoveryKey))),
    'a core it cannot read keeps no other from being named'
  )
})

test('should take every core of a room off the disk when it is left before its open ends', async (t) => {
  t.timeout(60000)
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const first = await openAccount(t, swarm, { dir })
  const ids = {}
  const held = {}
  for (const name of ['Inside', 'After']) {
    const id = await first.account.roomList.addRoom(name, { at: 1 })
    const room = first.account.rooms.get(id)
    await first.account.messages.addMessage(id, 'hello', { at: 2 })
    const drive = await room.drives.own()
    await drive.put('/notes.txt', b4a.from('kept here'))
    const cores = [...(await room.space.held()).cores, ...room.space._coresHere()]
    ids[name] = id
    held[name] = { key: room.base.discoveryKey, cores }
  }
  await first.account.close()
  await first.store.close()
  const open = Base.prototype._open
  const checkLost = Base.prototype.checkLost
  t.teardown(() => {
    Base.prototype._open = open
    Base.prototype.checkLost = checkLost
  })
  Base.prototype._open = async function () {
    await open.call(this)
    if (b4a.equals(this.discoveryKey, held.Inside.key)) await neverSent(this.view.core)
  }
  Base.prototype.checkLost = function () {
    if (b4a.equals(this.discoveryKey, held.After.key)) return neverSent(this.view.core)
    return checkLost.call(this)
  }
  const { account, store } = await openAccount(t, swarm, { dir })
  await until(() => account._stalled.has(ids.Inside) && account._stalled.has(ids.After))
  for (const name of ['Inside', 'After']) {
    t.ok(await within(account.roomSettings.leaveRoom(ids[name])), name + ': leaving ends')
    await until(() => !account.rooms.has(ids[name]) && !account._forgetting.has(ids[name]))
    const left = []
    for (const discoveryKey of held[name].cores) {
      if (await store.storage.hasCore(discoveryKey)) left.push(b4a.toString(discoveryKey, 'hex'))
    }
    t.alike(left, [], name + ': no core of it left on the disk')
  }
})

test('should say goodbye to a room it leaves while it opens, once it opens in time', async (t) => {
  t.timeout(60000)
  const [swarm] = await createSwarms(t, 1)
  const side = await secure.openAccount(t, swarm)
  const design = await side.account.roomList.addRoom('Design', { at: 1 })
  await side.account.close()
  const account = new Account(side.store.namespace('account'), swarm, {
    identity: side.identity,
    secureDir: side.secureDir
  })
  let release = null
  const released = new Promise((resolve) => (release = resolve))
  const recaps = account.calls._recapsMissing.bind(account.calls)
  account.calls._recapsMissing = (live) =>
    live.room === account.rooms.get(design) ? released.then(() => recaps(live)) : recaps(live)
  await account.ready()
  await until(() => account._live.has(design))
  t.ok(account._opening.has(design), 'live and still opening')
  const people = account.rooms.get(design).people
  let goodbyes = 0
  const leave = people.leave.bind(people)
  people.leave = () => {
    goodbyes++
    return leave()
  }
  const leaving = account.roomSettings.leaveRoom(design)
  setTimeout(release, 500)
  await leaving
  t.is(goodbyes, 1, 'its goodbye is written')
  await account.close()
})

test('should say a room joined here is stalled once its open waits for blocks no peer sends', async (t) => {
  t.timeout(60000)
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const { account: a } = await openAccount(t, swarmA)
  const { account: b } = await openAccount(t, swarmB)
  await a.roomList.addRoom('Design', { at: 1 })
  const newRoom = b.roomOpen._newRoom.bind(b.roomOpen)
  b.roomOpen._newRoom = (id, opts, space) => {
    const room = newRoom(id, opts, space)
    room.people.getBanned = () => neverSent(room.base.view.core)
    return room
  }
  const joining = b.roomList.joinRoom((await a.roomList.getRooms())[0].invite).catch(() => {})
  await until(() => b._joins.size > 0 && b._joins.values().next().value.id)
  const id = b._joins.values().next().value.id
  t.ok(await within(until(() => b._stalled.has(id))), 'a room joined here can be stalled too')
  await b.close()
  await joining
})

test('should say why a secure room that does not open again is wiped', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const side = await secure.openAccount(t, swarm)
  const vault = await side.account.roomList.addRoom('Vault', { at: 1 }, { secure: true })
  await side.account.close()
  const account = new Account(side.store.namespace('account'), swarm, {
    identity: side.identity,
    secureDir: side.secureDir
  })
  stalling(account, { [vault]: (room) => (room._open = () => Promise.reject(new Error('broken'))) })
  const said = []
  const error = console.error
  console.error = (...args) => said.push(args.join(' '))
  t.teardown(() => (console.error = error))
  await account.ready()
  console.error = error
  t.absent(fs.existsSync(path.join(side.secureDir, vault)), 'it is wiped')
  t.ok(said.includes('a secure room that did not open is wiped: broken'), 'and says why')
  await account.close()
})

test('should take the views of a room joined here off the disk when it is left before its open ends', async (t) => {
  t.timeout(90000)
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const { account: a } = await openAccount(t, swarmA)
  const dir = await storage(t)
  const first = await openAccount(t, swarmB, { dir })
  await a.roomList.addRoom('Design', { at: 1 })
  const id = await first.account.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  await first.account.messages.addMessage(id, 'hello', { at: 2 })
  const room = first.account.rooms.get(id)
  const key = room.base.discoveryKey
  const cores = [...(await room.space.held()).cores, ...room.space._coresHere()]
  await first.account.close()
  await first.store.close()
  await a.close()
  const open = Base.prototype._open
  t.teardown(() => (Base.prototype._open = open))
  Base.prototype._open = async function () {
    await open.call(this)
    if (b4a.equals(this.discoveryKey, key)) await neverSent(this.view.core)
  }
  const { account, store } = await openAccount(t, swarmB, { dir })
  await until(() => account._stalled.has(id))
  t.ok(await within(account.roomSettings.leaveRoom(id)), 'leaving it ends')
  await until(() => !account.rooms.has(id) && !account._forgetting.has(id))
  const left = []
  for (const discoveryKey of cores) {
    if (await store.storage.hasCore(discoveryKey)) left.push(b4a.toString(discoveryKey, 'hex'))
  }
  t.alike(left, [], 'no core of it left on the disk, its views included')
})

test('should erase a secure room at its time while its owner’s erase as the call ends waits on its view', async (t) => {
  t.timeout(60000)
  const [swarm] = await createSwarms(t, 1)
  const { account, secureDir } = await secure.openAccount(t, swarm)
  const vault = await account.roomList.addRoom('Vault', { at: 1 }, { secure: true })
  account.rooms.get(vault).details.erase = () => new Promise(() => {})
  let said = 0
  account._live.get(vault).presence.messages.sendErase = () => said++
  const erased = []
  account.on('erased', (id, reason) => erased.push([id, reason]))
  const ending = account.calls.endCall(vault)
  await until(() => account._erasing.has(vault))
  const timed = account.roomSettings._erase(vault, { everyone: true, reason: 'timer' })
  t.ok(await within(timed), 'the erase at its time ends')
  t.absent(fs.existsSync(path.join(secureDir, vault)), 'and the room goes from this device')
  t.ok(await within(ending), 'ending the call ends too')
  t.is(said, 0, 'members are not told of an erase never written')
  t.alike(erased, [[vault, 'owner']], 'and the window is told why it went')
})

test('should tell the view the messages unlocked together in one go (1.0.15)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm)
  const id = await account.roomList.addRoom('Design', { at: 1 })
  await account.messages.addMessage(id, 'one', { at: 2 })
  await account.messages.addMessage(id, 'two', { at: 3 })
  await until(async () => account._live.get(id).sent.size === 2)
  const messages = await account.roomOpen._room(id).messages.getMessages()
  const told = []
  account.on('messages-changed', (roomId, views) => told.push(views.map((view) => view.text)))
  const room = account.roomOpen._room(id)
  room.emit('unlocked', [messages[0].id])
  room.emit('unlocked', [messages[1].id])
  await until(() => told.length > 0)
  await new Promise((resolve) => setTimeout(resolve, 200))
  t.alike(told, [['one', 'two']], 'one message for both')
})
