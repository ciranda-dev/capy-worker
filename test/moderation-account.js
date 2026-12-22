const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const z32 = require('z32')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const BlindPairing = require('blind-pairing')
const Account = require('../workers/lib/account')
const Mirror = require('../workers/lib/blind')
const createIPCHandler = require('../workers/lib/ipc')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const Presence = require('../workers/lib/presence')
const {
  createSwarms,
  newIdentity,
  waitFor,
  until,
  next,
  sleep,
  storage,
  addLegacyMessage
} = require('./helpers')
const { noop, people, append, reached } = require('./helpers/moderation')

function replicate(swarm, store) {
  const onconnection = (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  }
  for (const connection of swarm.connections) onconnection(connection)
  swarm.on('connection', onconnection)
}

async function openAccount(t, swarm, { identity, dir, mirror = null, secureDir = null } = {}) {
  dir = dir || (await storage(t))
  const store = new Corestore(dir)
  replicate(swarm, store)
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    mirror,
    secureDir,
    keysDir: dir + '-keys',
    clearedDir: dir + '-cleared'
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return { account, store, dir }
}

async function threeAccounts(t, { mirror = false } = {}) {
  const swarms = await createSwarms(t, 4)
  const ids = [await newIdentity(), await newIdentity(), await newIdentity()]
  const opened = []
  for (let i = 0; i < 3; i++) {
    const store = mirror && i === 1 ? new Corestore(await t.tmp()) : null
    if (store) t.teardown(() => store.close(), { order: 3 })
    const blind = store ? new Mirror(swarms[i].dht, store) : null
    if (blind) t.teardown(() => blind.close())
    opened.push(await openAccount(t, swarms[i], { identity: ids[i], mirror: blind }))
  }
  const accounts = opened.map((one) => one.account)
  const names = ['ana', 'bruno', 'cris']
  for (let i = 0; i < 3; i++) {
    await accounts[i].roomList.setProfile({ name: names[i], look: i, status: '' })
  }
  const roomA = await accounts[0].roomList.addRoom('Team', { at: 1 })
  const invite = (await accounts[0].roomList.getRooms())[0].invite
  const rooms = [roomA]
  for (let i = 1; i < 3; i++) rooms.push(await accounts[i].roomList.joinRoom(invite))
  for (let i = 0; i < 3; i++) {
    await until(
      async () => (await accounts[i].members.getMembers(rooms[i])).length === 3,
      'members'
    )
    await until(() => accounts[i]._live.get(rooms[i]).owner === ids[0].hex, 'the owner')
  }
  return { accounts, rooms, ids, invite, opened, spare: swarms[3] }
}

const joinedLines = async (account, roomId) =>
  (await account.messages.getOlder(roomId, 'z')).filter((message) => message.joined)

const memberOf = async (account, roomId, id) =>
  (await account.members.getMembers(roomId)).find((member) => member.key === id.hex)

const listed = async (account, roomId) =>
  (await account.roomList.getRooms()).find((room) => room.id === roomId)

const ROOM = b4a.alloc(32, 0xca)

const SECRET = b4a.alloc(32, 0x11)

function present(t, swarm, opts) {
  const presence = new Presence(swarm, { keySecret: SECRET, ...opts })
  t.teardown(() => presence.close())
  presence.open(ROOM)
  return presence
}

async function connect(a, b) {
  const connected = Promise.all([waitFor(a, 'connection'), waitFor(b, 'connection')])
  await a.join(ROOM, { client: true, server: true }).flushed()
  await b.join(ROOM, { client: true, server: true }).flushed()
  await connected
}

const ENTRY = [{ id: '001700000000000-0a1b2c3d', secret: b4a.alloc(32, 7) }]

test('should note who joins a room, once a person, and never its owner', async (t) => {
  const { accounts, rooms, ids } = await threeAccounts(t)
  const [ana, bruno, cris] = accounts
  const [roomA, roomB, roomC] = rooms
  await until(async () => (await joinedLines(ana, roomA)).length === 2, 'ana sees both come in')
  const lines = await joinedLines(ana, roomA)
  t.alike(
    lines.map((line) => line.from),
    [ids[1].hex, ids[2].hex]
  )
  t.ok(lines.every((line) => line.verified && !line.mine && line.text === ''))
  t.ok(lines[0].at <= lines[1].at, 'in the order they came')
  await until(async () => (await joinedLines(cris, roomC)).length === 2, 'cris sees them too')
  t.ok((await joinedLines(cris, roomC))[1].mine, 'his own')

  const room = bruno.roomOpen._room(roomB)
  const writer = crypto.keyPair().publicKey
  const topic = BlindPairing.decodeInvite(z32.decode(await room.members.getInvite())).discoveryKey
  const proof = room.identity.sign(signable.join(b4a.toString(topic, 'hex'), { writer }))
  await room.addWriter(writer, { identity: ids[1].key, proof })
  const older = await newIdentity()
  const olderWriter = crypto.keyPair().publicKey
  const record = {
    key: olderWriter,
    identity: older.key,
    proof: older.sign(signable.join(b4a.toString(topic, 'hex'), { writer: olderWriter }))
  }
  await room.base.append(Dispatch.encode('@capy/add-writer', record))
  await addLegacyMessage(room, '', { at: Date.now(), joined: ids[2].hex })
  await addLegacyMessage(room, '', { at: Date.now(), banned: ids[0].hex })
  const own = (await joinedLines(bruno, roomB)).find((line) => line.mine)
  await t.exception(bruno.messages.deleteMessage(roomB, own.id), /Only its author/)
  await room.edits.deleteMessage(own.id)
  const said = await bruno.messages.addMessage(roomB, 'after', { at: Date.now() })
  await until(
    async () => (await ana.messages.getOlder(roomA, 'z')).some((m) => m.id === said),
    'it'
  )
  const view = ana.roomOpen._room(roomA).base.view
  t.ok(await view.get('@capy/writers', { key: writer }), 'his second device is in')
  t.ok(await view.get('@capy/writers', { key: olderWriter }), 'and one an older app let in')
  await t.exception(
    ana.members.report(roomA, { key: ids[1].hex, messageId: own.id, reason: 'spam' }),
    /isn’t theirs/,
    'nor is it a message to report'
  )
  t.is((await joinedLines(ana, roomA)).length, 2, 'with no line, none he wrote, and his own stays')

  const stranger = await newIdentity()
  await ana.contactBook.setContact(stranger.hex, { blocked: true })
  await until(
    async () => (await ana.roomOpen._room(roomA).people.getBanned()).has(stranger.hex),
    'the block keeps him out of her room'
  )
  t.absent(
    (await ana.messages.getOlder(roomA, 'z')).some((message) => message.removed),
    'with no line, as he was never in it'
  )
})

test('should mute someone from the member card, and refuse their posts until unmuted', async (t) => {
  const { accounts, rooms, ids } = await threeAccounts(t)
  const [ana, bruno, cris] = accounts
  const [roomA, roomB, roomC] = rooms
  const before = await cris.messages.addMessage(roomC, 'before', { at: Date.now() })
  await until(
    async () => (await ana.messages.getOlder(roomA, 'z')).some((m) => m.id === before),
    'it'
  )

  await t.exception(bruno.members.setMuted(roomB, ids[2].hex, true), /owner or an admin/)
  await t.exception(ana.members.setMuted(roomA, ids[0].hex, true), /That’s you/)
  await t.exception(ana.members.setMuted(roomA, 'nope', true), /identity key/)
  await t.exception(ana.members.setMuted(roomA, ids[2].hex, 'yes'), /muted must be true or false/)
  await t.exception(
    ana.members.setMuted(roomA, (await newIdentity()).hex, true),
    /aren’t in this room/
  )
  await t.exception(ana.members.setMuted('nope', ids[2].hex, true), /Room not found/)

  await ana.members.setMuted(roomA, ids[2].hex, true)
  await ana.members.setMuted(roomA, ids[2].hex, true)
  await until(async () => (await listed(cris, roomC)).muted, 'cris’s list says so')
  t.absent((await listed(bruno, roomB)).muted, 'nobody else is')
  await until(async () => (await memberOf(bruno, roomB, ids[2])).muted, 'bruno sees it')
  t.absent((await memberOf(bruno, roomB, ids[0])).muted)

  await t.exception(
    cris.messages.addMessage(roomC, 'hi', { at: Date.now() }),
    /You’re muted in this room/
  )
  await t.exception(cris.transfers.addFiles(roomC, { text: 'x', files: [] }), /You’re muted/)
  await t.exception(cris.transfers.startClip(roomC, { kind: 'voice' }), /You’re muted/)
  await t.exception(cris.transfers.addFilePath(roomC, __filename, { draft: 'a' }), /You’re muted/)
  await t.exception(
    cris.transfers.startFile(roomC, { name: 'a', type: 'text/plain', size: 1 }),
    /muted/
  )
  await t.exception(cris.messages.setReaction(roomC, before, '👍', true), /You’re muted/)
  await cris.messages.setReaction(roomC, before, '👍', false)

  await ana.members.setRole(roomA, ids[1].hex, 'admin')
  await until(async () => (await memberOf(bruno, roomB, ids[1])).role === 'admin', 'the admin')
  await t.exception(
    bruno.members.setMuted(roomB, ids[0].hex, true),
    /owner can do that to an admin/
  )
  await bruno.members.setMuted(roomB, ids[2].hex, false)
  await until(async () => !(await listed(cris, roomC)).muted, 'unmuted')
  const id = await cris.messages.addMessage(roomC, 'back', { at: Date.now() })
  await until(
    async () => (await ana.messages.getOlder(roomA, 'z')).some((m) => m.id === id),
    'it lands'
  )

  const sent = []
  const handle = createIPCHandler({
    session: { requireAccount: () => ana },
    write: (data) => sent.push(JSON.parse(data))
  })
  await handle(JSON.stringify({ type: 'set-muted', roomId: roomA, key: ids[2].hex, muted: true }))
  await handle(JSON.stringify({ type: 'set-muted', roomId: roomA, key: ids[2].hex }))
  t.is(sent.length, 1)
  t.is(sent[0].request, 'set-muted')
  await until(() => bruno.roomOpen._room(roomB).people.isMuted(ids[2].key), 'muted again')
})

test('should remove someone from one room and let them back in', async (t) => {
  const { accounts, rooms, ids } = await threeAccounts(t)
  const [ana, bruno, cris] = accounts
  const [roomA, roomB, roomC] = rooms
  await t.exception(bruno.members.setBanned(roomB, ids[2].hex, true), /owner or an admin/)
  await t.exception(ana.members.setBanned(roomA, ids[2].hex, 1), /banned must be true or false/)

  await ana.members.setBanned(roomA, ids[2].hex, true)
  await ana.members.setBanned(roomA, ids[2].hex, true)
  await until(async () => (await listed(cris, roomC)).banned, 'cris is out')
  await until(() => !cris.roomOpen._room(roomC).base.writable, 'his writer went')
  await until(async () => (await memberOf(bruno, roomB, ids[2])).banned, 'bruno sees it')
  await t.exception(cris.messages.addMessage(roomC, 'hi', { at: Date.now() }), /removed you/)
  await ana.roomOpen._room(roomA).people.setBan(ids[2].key, true, [])
  const still = await ana.messages.addMessage(roomA, 'still out', { at: Date.now() })
  await until(
    async () => (await bruno.messages.getOlder(roomB, 'z')).some((m) => m.id === still),
    'it'
  )
  const removed = (await bruno.messages.getOlder(roomB, 'z')).filter((message) => message.removed)
  t.is(removed.length, 1, 'one line, though she said it twice')
  t.is(removed[0].from, ids[2].hex)
  await until(
    async () => (await cris.messages.getOlder(roomC, 'z')).some((m) => m.removed && m.mine),
    'cris reads it as hers'
  )

  await ana.members.setBanned(roomA, ids[2].hex, false)
  await until(async () => !(await listed(cris, roomC)).banned, 'cris’s list says so')
  await until(
    async () =>
      (await joinedLines(bruno, roomB)).filter((line) => line.from === ids[2].hex).length === 2,
    'and a line that she is back'
  )
  await until(() => cris.roomOpen._room(roomC).base.writable, 'cris can write again')
  const id = await cris.messages.addMessage(roomC, 'back in', { at: Date.now() })
  await until(
    async () => (await bruno.messages.getOlder(roomB, 'z')).some((m) => m.id === id),
    'it lands'
  )
  t.is(
    (await joinedLines(bruno, roomB)).filter((line) => line.from === ids[2].hex).length,
    2,
    'no more lines than that'
  )

  const sent = []
  const handle = createIPCHandler({
    session: { requireAccount: () => bruno },
    write: (data) => sent.push(JSON.parse(data))
  })
  await handle(JSON.stringify({ type: 'set-banned', roomId: roomB, key: ids[2].hex, banned: true }))
  t.is(sent[0].request, 'set-banned')
  t.is(sent[0].message, "Only the room's owner or an admin can do that")
  const fromAna = createIPCHandler({
    session: { requireAccount: () => ana },
    write: (data) => sent.push(JSON.parse(data))
  })
  await fromAna(
    JSON.stringify({ type: 'set-banned', roomId: roomA, key: ids[2].hex, banned: true })
  )
  t.is(sent.length, 1, 'removed, with nothing to answer')
  await until(async () => (await listed(cris, roomC)).banned, 'cris is out again')
})

test('should leave a room: the others see it, and nothing of it stays here', async (t) => {
  const { accounts, rooms, ids, invite, opened, spare } = await threeAccounts(t, { mirror: true })
  const [ana, bruno, cris] = accounts
  const [roomA, roomB, roomC] = rooms
  const said = await bruno.messages.addMessage(roomB, 'bruno here', { at: Date.now() })
  await until(
    async () => (await ana.messages.getOlder(roomA, 'z')).some((m) => m.id === said),
    'it'
  )
  const room = bruno.roomOpen._room(roomB)
  t.ok(bruno.mirror.rooms.has(room), 'on the blind peers')
  const local = room.base.local.discoveryKey
  const keys = path.join(opened[1].dir + '-keys', roomB + '.json')
  t.ok(fs.existsSync(keys), 'its message keys on disk')
  bruno.calls.joinCall(roomB)

  await t.exception(bruno.roomSettings.leaveRoom('nope'), /Room not found/)
  await t.exception(bruno.roomSettings.leaveRoom(42), /Room not found/)
  const left = next(bruno, 'left')
  await bruno.roomSettings.leaveRoom(roomB)
  t.is((await left)[0], roomB)
  t.absent(await listed(bruno, roomB), 'off the list')
  t.ok(room.closed)
  t.absent(bruno.mirror.rooms.has(room), 'off the blind peers')
  t.absent(await opened[1].store.storage.hasCore(local), 'its cores are purged')
  t.absent(fs.existsSync(keys), 'and its keys')
  t.exception(() => bruno.transfers.typing(roomB), /Room not found/)
  await t.exception(bruno.roomSettings.leaveRoom(roomB), /Room not found/, 'once')

  await until(async () => (await memberOf(ana, roomA, ids[1])).left, 'ana sees him go')
  const line = (await ana.messages.getOlder(roomA, 'z')).find((message) => message.left)
  t.is(line.from, ids[1].hex)
  t.absent(line.mine)
  t.ok(
    (await ana.messages.getOlder(roomA, 'z')).some((m) => m.id === said && m.from === ids[1].hex)
  )
  const contact = (await ana.contactBook.getContacts()).find((one) => one.key === ids[1].hex)
  t.absent(contact, 'nobody ana shares a room with')

  await ana.members.setBanned(roomA, ids[1].hex, true)
  await ana.members.setBanned(roomA, ids[1].hex, false)
  const after = await ana.messages.addMessage(roomA, 'after he left', { at: Date.now() })
  await until(
    async () => (await cris.messages.getOlder(roomC, 'z')).some((m) => m.id === after),
    'it'
  )
  t.absent(
    (await cris.messages.getOlder(roomC, 'z')).some((m) => m.removed),
    'removing someone who left says nothing'
  )
  t.is(
    (await joinedLines(cris, roomC)).filter((line) => line.from === ids[1].hex).length,
    1,
    'nor does letting him back in'
  )

  const again = await bruno.roomList.joinRoom(invite)
  t.not(again, roomB)
  await until(async () => !(await memberOf(cris, roomC, ids[1])).left, 'cris sees him back')
  await until(
    async () =>
      (await joinedLines(cris, roomC)).filter((line) => line.from === ids[1].hex).length === 2,
    'and a line that he came back'
  )
  const id = await bruno.messages.addMessage(again, 'back', { at: Date.now() })
  await until(
    async () => (await cris.messages.getOlder(roomC, 'z')).some((m) => m.id === id),
    'it lands'
  )
  t.is(
    (await joinedLines(cris, roomC)).filter((line) => line.from === ids[1].hex).length,
    2,
    'no more lines than that'
  )

  await bruno.close()
  await opened[1].store.close()
  const reopened = await openAccount(t, spare, { identity: ids[1], dir: opened[1].dir })
  const list = await reopened.account.roomList.getRooms()
  t.alike(
    list.map((one) => one.id),
    [again]
  )
  t.absent(reopened.account.rooms.has(roomB))
})

test('should leave a room it can’t write in, one coming over, and never a secure one', async (t) => {
  const { accounts, rooms, ids } = await threeAccounts(t)
  const [ana, , cris] = accounts
  const [roomA, , roomC] = rooms
  await ana.members.setBanned(roomA, ids[2].hex, true)
  await until(async () => (await listed(cris, roomC)).banned, 'cris is out')
  await cris.roomSettings.leaveRoom(roomC)
  t.absent(await listed(cris, roomC))
  await sleep(200)
  t.absent((await memberOf(ana, roomA, ids[2])).left, 'the room heard nothing from him')
  t.ok((await memberOf(ana, roomA, ids[2])).banned, 'and he stays out')

  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm, { identity: await newIdentity() })
  const { invite } = BlindPairing.createInvite(crypto.randomBytes(32))
  const away = { id: 'a'.repeat(32), name: 'Away', invite: z32.encode(invite), info: { at: 1 } }
  await account.base.append(Dispatch.encode('@capy/add-room', away))
  await until(
    async () => (await account.roomList.getRooms()).length === 1 && account.rooms.has(away.id)
  )
  await account.roomSettings.leaveRoom(away.id)
  t.alike(await account.roomList.getRooms(), [])
  t.absent(account.rooms.has(away.id))

  const dir = await storage(t)
  const store = new Corestore(dir)
  const secure = new Account(store.namespace('account'), swarm, {
    identity: await newIdentity(),
    secureDir: path.join(dir, 'secure-rooms')
  })
  t.teardown(async () => {
    await secure.close()
    await store.close()
  })
  await secure.ready()
  const cabinet = await secure.roomList.addRoom('Cabinet', { at: 1 }, { secure: true })
  await t.exception(secure.roomSettings.leaveRoom(cabinet), /erase it instead/)
  await t.exception(secure.members.setMuted(cabinet, ids[0].hex, true), /only its owner/)

  const anonymous = await openAccount(t, swarm, { identity: null })
  const open = await anonymous.account.roomList.addRoom('Open', { at: 1 })
  await t.exception(
    anonymous.account.members.setBanned(open, ids[0].hex, true),
    /needs an identity/
  )
  await anonymous.account.roomSettings.leaveRoom(open)
  t.alike(await anonymous.account.roomList.getRooms(), [])

  const sent = []
  const handle = createIPCHandler({
    session: { requireAccount: () => ana },
    write: (data) => sent.push(JSON.parse(data))
  })
  await handle(JSON.stringify({ type: 'leave-room', roomId: roomA }))
  t.alike(sent, [])
  t.absent(await listed(ana, roomA))
})

test('should forget a room left on another device, from the account or the room', async (t) => {
  const { accounts, rooms } = await threeAccounts(t)
  const [ana, bruno] = accounts
  const [roomA, roomB] = rooms

  bruno.calls.joinCall(roomB)
  const left = next(bruno, 'left')
  await bruno.base.append(Dispatch.encode('@capy/forget-room', { id: roomB, at: Date.now() }))
  t.is((await left)[0], roomB)
  t.absent(await listed(bruno, roomB))
  await bruno.base.append([
    Dispatch.encode('@capy/forget-room', { id: roomB, at: 1 }),
    Dispatch.encode('@capy/forget-room', { id: 'x'.repeat(65), at: 1 })
  ])
  await bruno.base.update()
  t.is((await bruno.view.get('@capy/forgotten-rooms', { id: roomB })).at > 1, true)
  t.absent(await bruno.view.get('@capy/forgotten-rooms', { id: 'x'.repeat(65) }))

  const gone = next(ana, 'left')
  await ana.roomOpen._room(roomA).people.leave()
  t.is((await gone)[0], roomA)
  await until(async () => !!(await ana.view.get('@capy/forgotten-rooms', { id: roomA })), 'listed')
  t.absent(await listed(ana, roomA))

  await ana.roomList._forgetRoom('f'.repeat(32))
})

test('should keep the rooms a merged account had left as left', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm, { identity: await newIdentity() })
  const old = account.opener._makeBase(account.opener._storeAt('old-account'))
  await old.ready()
  const room = { id: 'b'.repeat(32), name: 'Old', invite: 'x', info: { at: 1 } }
  await old.append([
    Dispatch.encode('@capy/add-room', room),
    Dispatch.encode('@capy/forget-room', { id: room.id, at: 2 })
  ])
  await old.close()
  await account.opener._import('old-account')
  await account.base.update()
  t.ok(await account.view.get('@capy/rooms', { id: room.id }), 'it came along')
  t.ok(await account.view.get('@capy/forgotten-rooms', { id: room.id }), 'and stays left')
  t.alike(await account.roomList.getRooms(), [])
})

test('should tell someone the room keeps out nothing, on open channels too, and again once back', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const ana = await newIdentity()
  const bruno = await newIdentity()
  const a = present(t, swarmA, { identity: ana })
  const b = present(t, swarmB, { identity: bruno })
  const peers = []
  a.on('keys-peer', (peer) => peers.push(peer))
  await connect(swarmA, swarmB)
  await until(() => b.online.has(ana.hex) && a.online.has(bruno.hex), 'both named')
  await until(() => peers.length === 1, 'a member for keys')
  a.callState.joinCall({ callId: null })
  await until(() => b.call.has(ana.hex), 'bruno sees ana in the call')
  t.is(a.keys.sendKeys(ENTRY), 1)

  const wants = []
  a.on('keys-want', (ids) => wants.push(ids))
  a.setBanned(new Set([bruno.hex]))
  await until(() => !b.online.has(ana.hex) && !b.call.has(ana.hex), 'ana is gone for bruno')
  t.is(a.keys.sendKeys(ENTRY), 0, 'no keys')
  t.is(a.keys.askKeys(['001700000000000-0a1b2c3d']), 0, 'no asks')
  const typing = []
  b.on('typing', (keys) => typing.push(keys))
  a.messages.sendTyping()
  a.messages.endCall()
  b.keys.askKeys(['001700000000000-0a1b2c3d'])
  await sleep(200)
  t.alike(typing, [], 'no typing')
  t.alike(wants, [], 'and nothing heard from him')
  a.setBanned(new Set([bruno.hex]))
  a.callState.leaveCall()

  a.setBanned(new Set())
  await until(() => b.online.has(ana.hex), 'ana is back for bruno')
  await until(() => peers.length === 2, 'his keys asked again')
  t.is(a.keys.sendKeys(ENTRY), 1)
  a.setBanned(new Set([bruno.hex]))
  await until(() => !b.online.has(ana.hex), 'gone again')
  a.callState.joinCall({ callId: null })
  a.setBanned(new Set())
  await until(() => b.call.has(ana.hex), 'and in the call for him again')
})

test('should tell nothing, once the room keeps anyone out, to a channel that hides who it is', async (t) => {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const ana = await newIdentity()
  const bruno = await newIdentity()
  const a = present(t, swarmA, { identity: ana, banned: new Set(['ff'.repeat(32)]) })
  const b = present(t, swarmB, { identity: bruno, visible: false })
  const c = present(t, swarmC, { identity: null })
  const peers = []
  a.on('keys-peer', (peer) => peers.push(peer))
  await connect(swarmA, swarmB)
  await connect(swarmA, swarmC)
  await until(() => b.online.has(ana.hex), 'bruno proved who he is, so he sees ana')
  await until(() => peers.length === 1, 'only bruno is asked for keys')
  t.absent(a.online.has(bruno.hex), 'and ana still doesn’t show him online')
  await until(() => c.peers === 2, 'cris is connected, to both')
  await sleep(200)
  t.is(c.online.size, 0, 'cris sees nobody')
  t.is(a.keys.sendKeys(ENTRY), 1, 'keys go to bruno, never to cris')

  const toA = (presence) =>
    [...presence.channels].find((channel) =>
      b4a.equals(channel.userData.remotePublicKey, swarmA.keyPair.publicKey)
    )
  toA(c).messages[9].send({ key: bruno.hex, proof: 'zz' })
  toA(b).messages[9].send({ key: 'aa'.repeat(32), proof: 'aa'.repeat(64) })
  await sleep(200)
  t.is(c.online.size, 0)
  t.is(peers.length, 1)
})

test('should cut a removed member off the keys and the room’s presence, never a muted one', async (t) => {
  const { accounts, rooms, ids } = await threeAccounts(t)
  const [ana, bruno, cris] = accounts
  const [roomA, roomB, roomC] = rooms
  const online = async (account, roomId, id) => (await memberOf(account, roomId, id)).online
  for (const [account, roomId] of [
    [bruno, roomB],
    [cris, roomC]
  ]) {
    await until(() => online(account, roomId, ids[0]), 'ana online for everyone')
  }
  await ana.members.setMuted(roomA, ids[1].hex, true)
  await ana.members.setBanned(roomA, ids[2].hex, true)
  await until(async () => (await listed(cris, roomC)).banned, 'cris is out')
  await until(async () => !(await online(cris, roomC, ids[0])), 'cris sees nobody online')
  await until(async () => !(await online(cris, roomC, ids[1])), 'nor bruno')
  t.ok(await online(bruno, roomB, ids[0]), 'bruno, muted, still sees ana')

  const id = await ana.messages.addMessage(roomA, 'after the ban', { at: Date.now() })
  await until(
    async () => (await bruno.roomOpen._room(roomB).getMessage(id))?.text === 'after the ban',
    'b'
  )
  await until(
    async () => !!(await cris.roomOpen._room(roomC).getMessage(id)),
    'it reaches cris, sealed'
  )
  await sleep(1000)
  t.ok((await cris.roomOpen._room(roomC).getMessage(id)).locked, 'cris can’t open it')
  t.absent(cris.roomOpen._room(roomC).keys.has(id), 'no key came')
  const targets = await ana.roomOpen._room(roomA).keybox.targets(Date.now())
  t.absent(
    targets.some((prekey) => b4a.equals(prekey.key, ids[2].key)),
    'nobody wraps to his prekeys'
  )

  await ana.members.setBanned(roomA, ids[2].hex, false)
  await until(() => online(cris, roomC, ids[0]), 'ana online for cris again')
  await until(
    async () => (await cris.roomOpen._room(roomC).getMessage(id))?.text === 'after the ban',
    'c'
  )
  t.pass('he reads it')
})

test('should take no prekey from someone the room keeps out', async (t) => {
  const { all: everyone } = await people(t, 3)
  const [ana, , dani] = everyone
  const writer = dani.room.base.local.key
  await until(() => ana.room.base.view.get('@capy/prekeys', { writer }), 'dani’s prekey')
  const ban = { target: dani.identity.key, banned: true, writers: [], at: Date.now() }
  ban.key = ana.identity.key
  ban.proof = ana.identity.sign(signable.ban(ana.room.hex, ban))
  await append(ana, [Dispatch.encode('@capy/set-ban', ban)])
  await until(async () => (await dani.room.people.getBanned()).has(dani.identity.hex), 'the ban')
  const before = await ana.room.base.view.get('@capy/prekeys', { writer })
  dani.room.keybox.now = () => Date.now() + 2 * 24 * 60 * 60 * 1000
  await dani.room.keybox.tick()
  await reached(everyone, dani)
  const after = await ana.room.base.view.get('@capy/prekeys', { writer })
  t.alike(after.prekey, before.prekey, 'the old one stays, and nobody wraps to it')
})
