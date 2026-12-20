const { performance } = require('perf_hooks')
const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const Corestore = require('corestore')
const crypto = require('hypercore-crypto')
const Account = require('../workers/lib/account')
const Dispatch = require('../spec/dispatch')
const BlindPairing = require('blind-pairing')
const { inviteTopic, encodeWelcome } = require('../workers/lib/secure')
const { createSwarms, newIdentity, storage } = require('./helpers')

async function openAccount(t, swarm) {
  const dir = await storage(t)
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const identity = await newIdentity()
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    keysDir: dir + '-keys',
    secureDir: path.join(dir + '-secure', 'secure-rooms')
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  await account.roomList.setProfile({ name: identity.tag, look: 0, status: '' })
  return { account, store, keysDir: dir + '-keys' }
}

async function until(check, timeout = 30000) {
  const start = performance.now()
  while (performance.now() - start < timeout) {
    const value = await check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('timed out')
}

function existing(account) {
  const ids = []
  account.on('existing-room', (id) => ids.push(id))
  return ids
}

async function coresOf(account, id) {
  const store = account.opener._roomStore(id)
  await store.ready()
  const cores = []
  for await (const discoveryKey of store.list(store.ns)) cores.push(discoveryKey)
  await store.close()
  return cores
}

async function holds(store, key) {
  const wanted = b4a.toString(crypto.discoveryKey(key), 'hex')
  for await (const discoveryKey of store.list()) {
    if (b4a.toString(discoveryKey, 'hex') === wanted) return true
  }
  return false
}

test('should name what an invite is for, the same for every copy of it', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm)
  const id = await account.roomList.addRoom('Design', { at: 1 })
  const [{ invite }] = await account.roomList.getRooms()
  const room = account.rooms.get(id)
  const topic = inviteTopic(invite)
  t.is(topic, b4a.toString(room.base.discoveryKey, 'hex'), "an open room's is its key's")
  t.ok(await room.members.hasInvite(topic), 'the room knows its invite')
  t.absent(await room.members.hasInvite('00'.repeat(32)), 'and no other')
  t.is(inviteTopic('y'.repeat(106)), null, 'nothing for what blind-pairing doesn’t read')
  await t.exception(account.roomList.joinRoom('y'.repeat(106)), /invite is not valid/)
  await t.exception(account.roomList.cancelJoin('not z32!'), /invite is not valid/)
  t.is(await account.roomList.cancelJoin(invite), undefined, 'no join to call off')
  t.is(room.cancel(), false, 'a room that is in stays in')
})

test('should open the room an invite is for instead of joining it again', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = (await openAccount(t, swarmA)).account
  const b = (await openAccount(t, swarmB)).account
  const roomA = await a.roomList.addRoom('Design', { at: 1 })
  const [{ invite }] = await a.roomList.getRooms()
  const roomB = await b.roomList.joinRoom(invite)
  const saidB = existing(b)
  const saidA = existing(a)

  t.is(await b.roomList.joinRoom(invite), roomB, 'the same invite again is the room you are in')
  t.is(await a.roomList.joinRoom(invite), roomA, 'the one who made it too')
  t.alike(saidB, [roomB], 'and says so')
  t.alike(saidA, [roomA])
  t.is(b.rooms.size, 1, 'no second room opened')
  t.is((await b.roomList.getRooms()).length, 1, 'one on the list')

  await b.roomSettings.leaveRoom(roomB)
  const back = await b.roomList.joinRoom(invite)
  t.not(back, roomB, 'joined again after leaving')
  t.is(saidB.length, 1, 'without a word of being in it')
})

test('should drop a pairing that turns out to be a room this device has', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = (await openAccount(t, swarmA)).account
  const b = (await openAccount(t, swarmB)).account
  const roomA = await a.roomList.addRoom('Cabinet', { at: 1 }, { secure: true, capacity: 3 })
  const { invite } = (await a.roomList.getRooms()).find((room) => room.id === roomA)
  const roomB = await b.roomList.joinRoom(invite)
  const said = existing(b)

  const owner = a.rooms.get(roomA)
  await owner.members._stopInviting()
  const other = await owner.members._secureInvite()
  owner.members._onrequest = async (request) => {
    const inv = await owner.base.view.get('@capy/invites', { id: request.inviteId })
    request.open(inv.publicKey)
    const { seed } = BlindPairing.decodeInvite(inv.invite)
    const data = encodeWelcome({ room: owner.base.key, peer: owner.net.publicKey })
    request.confirm({
      key: owner._lobby,
      encryptionKey: owner.base.encryptionKey,
      additional: { data, signature: crypto.sign(data, crypto.keyPair(seed).secretKey) }
    })
  }
  b.roomList._roomOf = () => Promise.resolve(null)
  t.is(await b.roomList.joinRoom(other), roomB, 'the room you were in')
  t.alike(said, [roomB], 'says so')
  t.is(b.rooms.size, 1, 'never opened')
  t.is(b._spaces.size, 1, 'its place gone')
  t.alike(fs.readdirSync(b.secureDir), [roomB], 'and its directory')
  const room = b.rooms.get(roomB)
  t.ok(room.opened && !room.closing, 'the room you were in goes on')
})

test('should count a room another device of yours put on the list', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = (await openAccount(t, swarmA)).account
  const b = (await openAccount(t, swarmB)).account
  await a.roomList.addRoom('Design', { at: 1 })
  const [item] = await a.roomList.getRooms()
  await a.close()

  const id = 'f'.repeat(32)
  await b.base.append(
    Dispatch.encode('@capy/add-room', { id, name: item.name, invite: item.invite, info: item.info })
  )
  await b.base.update()
  await until(() => b.rooms.has(id))
  t.absent(b.rooms.get(id).opened, 'still pairing')
  const said = existing(b)
  t.is(await b.roomList.joinRoom(item.invite), id, 'that room')
  t.alike(said, [id])
  t.is(b.rooms.size, 1, 'no second pairing')
})

test('should be one join for an invite pasted again while it waits', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = (await openAccount(t, swarmA)).account
  const b = (await openAccount(t, swarmB)).account
  await a.roomList.addRoom('Design', { at: 1 })
  const [{ invite }] = await a.roomList.getRooms()
  const said = existing(b)

  const [first, second] = await Promise.all([
    b.roomList.joinRoom(invite),
    b.roomList.joinRoom(invite)
  ])
  t.is(first, second, 'the same room')
  t.is(b.rooms.size, 1, 'paired once')
  t.is((await b.roomList.getRooms()).length, 1, 'listed once')
  t.alike(said, [], 'a join, not a room you were in')
  t.is(b._joins.size, 0, 'nothing left on its way')
})

test('should open a secure room you are in instead of joining it again', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = (await openAccount(t, swarmA)).account
  const b = (await openAccount(t, swarmB)).account
  const roomA = await a.roomList.addRoom('Cabinet', { at: 1 }, { secure: true, capacity: 3 })
  const { invite } = (await a.roomList.getRooms()).find((room) => room.id === roomA)
  const roomB = await b.roomList.joinRoom(invite)
  const said = existing(b)

  t.is(await b.roomList.joinRoom(invite), roomB, 'the same invite')
  const owner = a.rooms.get(roomA)
  await owner.members._stopInviting()
  const other = await owner.members._secureInvite()
  t.not(inviteTopic(other), inviteTopic(invite), 'another topic')
  await until(() => b.rooms.get(roomB).members.hasInvite(inviteTopic(other)))
  t.is(await b.roomList.joinRoom(other), roomB, 'another of its invites')
  t.alike(said, [roomB, roomB])
  t.is(b._spaces.size, 1, 'no second place made')
})

test('should call off a join nobody lets in, and leave nothing of it', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = (await openAccount(t, swarmA)).account
  const side = await openAccount(t, swarmB)
  const b = side.account
  await a.roomList.addRoom('Design', { at: 1 })
  const [{ invite }] = await a.roomList.getRooms()
  await a.close()

  const joining = b.roomList.joinRoom(invite)
  const again = b.roomList.joinRoom(invite)
  const join = await until(() => [...b._joins.values()][0]?.room && [...b._joins.values()][0])
  await new Promise((resolve) => setTimeout(resolve, 200))
  await b.roomList.cancelJoin(invite)
  await t.exception(joining, /The join was cancelled/)
  await t.exception(again, /The join was cancelled/, 'both pastes are the one join')
  t.is(b.rooms.size, 0, 'no room')
  t.alike(await b.roomList.getRooms(), [], 'none on the list')
  t.is(b._joins.size, 0, 'no join on its way')
  t.alike(await coresOf(b, join.id), [], 'its writer purged')
  t.absent(fs.existsSync(path.join(side.keysDir, join.id + '.json')), 'its keys file gone')
  t.ok(join.room.closed, 'the pairing closed')
})

test('should call off a join before it even starts pairing', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = (await openAccount(t, swarmA)).account
  const b = (await openAccount(t, swarmB)).account
  await a.roomList.addRoom('Design', { at: 1 })
  const [{ invite }] = await a.roomList.getRooms()

  const roomOf = b.roomList._roomOf.bind(b.roomList)
  b.roomList._roomOf = async (topic) => {
    await null
    b.roomList.cancelJoin(invite)
    return roomOf(topic)
  }
  await t.exception(b.roomList.joinRoom(invite), /The join was cancelled/)
  t.is(b.rooms.size, 0)
  t.alike(await b.roomList.getRooms(), [])
})

test('should call off a secure join and erase its place', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = (await openAccount(t, swarmA)).account
  const b = (await openAccount(t, swarmB)).account
  const roomA = await a.roomList.addRoom('Cabinet', { at: 1 }, { secure: true })
  const { invite } = (await a.roomList.getRooms()).find((room) => room.id === roomA)
  await a.close()

  const joining = b.roomList.joinRoom(invite)
  await until(() => [...b._joins.values()][0]?.room)
  await b.roomList.cancelJoin(invite)
  await t.exception(joining, /The join was cancelled/)
  t.is(b._spaces.size, 0, 'no place')
  t.alike(fs.readdirSync(b.secureDir), [], 'nothing on disk')
})

test('should purge the room’s cores of a join called off after a member answered', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = (await openAccount(t, swarmA)).account
  const side = await openAccount(t, swarmB)
  const b = side.account
  const roomA = await a.roomList.addRoom('Design', { at: 1 })
  const [{ invite }] = await a.roomList.getRooms()
  const room = a.rooms.get(roomA)
  room.members.addWriter = () => Promise.resolve()

  const joining = b.roomList.joinRoom(invite)
  const join = await until(() => [...b._joins.values()][0]?.room?.base && [...b._joins.values()][0])
  await until(() => join.room.base.opened)
  await b.roomList.cancelJoin(invite)
  await t.exception(joining, /The join was cancelled/)
  t.ok(join.room.leftover.length > 0, 'the room’s cores were open')
  t.absent(await holds(side.store, room.base.key), 'its bootstrap purged')
  t.alike(await coresOf(b, join.id), [], 'and its writer')
  t.is(b.rooms.size, 0)
})
