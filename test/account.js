const test = require('brittle')
const b4a = require('b4a')
const Corestore = require('corestore')
const Autobase = require('autobase')
const Account = require('../workers/lib/account')
const Dispatch = require('../spec/dispatch')
const { isValidInvite } = require('../workers/lib/rules')
const { signable } = require('../workers/lib/identity')
const { createSwarms, newIdentity, next } = require('./helpers')
const { openAccount, nextTexts, until } = require('./helpers/account')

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
  await first.store.close() // a Corestore locks its directory

  const { account } = await openAccount(t, swarm, { dir, ready: false })
  const texts = nextTexts(account, sync)
  await account.ready()

  t.alike(await account.roomList.getRooms(), before, 'the same list')
  t.alike(await texts, ['still here?'], 'with its messages')
  t.ok(account.rooms.get(design).opened, 'the other room is open too')
})

// A room whose store can't be read (a block that doesn't decode) must not hold up the app's start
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
    [plain]: 'rejected with no Error at all' // as a dependency may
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
  const id = await b.account.roomList.joinRoom(invite) // and never sends a message
  const local = b.account.rooms.get(id).base.local
  const { referrer } = await Autobase.getUserData(local)
  t.ok(b4a.equals(referrer, b.account.rooms.get(id).base.key), "the room's key, kept from then on")
  await b.account.close()
  await b.store.close()
  await a.close() // nobody left to let it in a second time

  const { account } = await openAccount(t, swarmB, { dir })

  // It never wrote there, so it opens in the background, as a room that may not have let this
  // device in yet does; this one had, and opens with nobody online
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

  // Only add-room belongs in the account's log
  const message = Dispatch.encode('@capy/add-message', { id: 'x', text: 'oi' })
  await t.exception(account.router.dispatch(message, {}), /Invalid op/)
})

test('should let a push in flight finish before it closes', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const account = new Account(store, swarm)
  const id = await account.roomList.addRoom('Design', { at: 1 })

  account.rooms.get(id).emit('update') // starts a push
  account.rooms.get(id).emit('update') // queues one more, which runs after close has begun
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
    say(stranger, stranger, 'busy', now), // another identity's
    say(me, stranger, 'busy', now), // mine, signed by someone else
    say(me, me, 'away', now) // mine
  ])
  await account.base.update()
  t.is((await account.view.get('@capy/status', { key: me.key })).status, 'away')
  t.absent(await account.view.get('@capy/status', { key: stranger.key }))
  await account.base.append(say(me, me, 'busy', now - 1000)) // an older word
  await account.base.update()
  t.is((await account.view.get('@capy/status', { key: me.key })).status, 'away', 'the newest wins')
  // An account with no identity takes none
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

  // a blind peer it replicates with counts as one that keeps the rooms
  const mirror = { status: () => [{ connected: true }, { connected: false }] }
  b.mirror = mirror
  t.is(b.refresher.syncStatus().holders, 1)
  b.mirror = null

  // a room this device holds that is still opening, and one that waits for a member
  b._here.add('x'.repeat(32))
  b.rooms.set('x'.repeat(32), { awaitingWriter: false })
  b._here.add('y'.repeat(32))
  b.rooms.set('y'.repeat(32), { awaitingWriter: true })
  t.is(b.refresher.syncStatus().opening, 1, 'only the one that opens by itself')
  b.rooms.delete('x'.repeat(32))
  b.rooms.delete('y'.repeat(32))
  t.ok(b._live.has(joined))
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
