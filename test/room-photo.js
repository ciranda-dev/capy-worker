// A room's picture: its owner or an admin (a secure room's owner alone) sets, changes or
// takes off the room's picture with a signed record checked in apply on every peer, as a rename
// goes; the newest change that counted is its picture, and the history says who changed it.
// Peers here may run a modified app and append what an honest one never would
const RoomInfo = require('../workers/lib/room-info')
const test = require('brittle')
const path = require('path')
const b4a = require('b4a')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Room = require('../workers/lib/room')
const Account = require('../workers/lib/account')
const createIPCHandler = require('../workers/lib/ipc')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { record } = require('../workers/lib/checks')
const { MAX_AT } = require('../workers/lib/tasks')
const { KeyStore } = require('../workers/lib/shred')
const roles = require('../workers/lib/roles')
const { createSwarms, newIdentity, linkKeys, addLegacyMessage, webp } = require('./helpers')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const noop = () => {}

const RED = webp({ width: 256, height: 256, size: 4096 })
const BLUE = webp({ chunk: 'VP8L', width: 128, height: 128, size: 2048 })
const GREEN = webp({ chunk: 'VP8X', width: 512, height: 512, size: 1024 })
const urlOf = (photo) => 'data:image/webp;base64,' + b4a.toString(photo, 'base64')

async function until(fn, what = 'it') {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > 60000) throw new Error('timed out waiting for ' + what)
    await sleep(20)
  }
}

async function openRoom(t, swarm, { invite, identity, name = null } = {}) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  })
  const keys = new KeyStore(dir + '-keys.json')
  const room = new Room(store, swarm, { invite, identity, name, keys })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  linkKeys(t, room)
  return { room, store }
}

// A room and the people in it: the first created it (and owns it) as 'Team', the others joined.
// The room's own record (its name and invite) is the test's to write
async function people(t, count) {
  const swarms = await createSwarms(t, count)
  const all = []
  for (let i = 0; i < count; i++) {
    const identity = await newIdentity()
    const invite = i === 0 ? null : await all[0].room.getInvite()
    const person = await openRoom(t, swarms[i], { invite, identity, name: 'Team' })
    if (i === 0) await person.room.people.setOwner()
    all.push({ ...person, identity, swarm: swarms[i] })
  }
  return all
}

// A set-room-photo record signed by `signer`, as a modified app may write one
function photoRecord(room, signer, fields, { key = signer.key, roomKey = room.hex } = {}) {
  const data = { at: Date.now(), photo: null, ...fields, key }
  data.proof = signer.sign(signable.roomPhoto(roomKey, data))
  return Dispatch.encode('@capy/set-room-photo', data)
}

async function append(person, blocks) {
  await person.room.base.append(blocks)
  await person.room.base.update()
}

// Everyone has what `person` wrote so far: a message it writes after it reached them all
async function reached(everyone, person) {
  const id = await person.room.messages.addMessage('marker', { at: Date.now() })
  for (const other of everyone) {
    await until(async () => !!(await other.room.getMessage(id)), 'the marker')
  }
}

const same = (a, b) => (a === null || b === null ? a === b : b4a.equals(a, b))
const lines = async (person) =>
  (await person.room.messages.getMessages()).filter(
    (message) => message.info.pictured !== undefined
  )

async function pictured(everyone, photo) {
  for (const person of everyone) {
    await until(async () => same(await person.room.details.getPhoto(), photo), 'the picture')
  }
}

async function roleEverywhere(everyone, who, role) {
  for (const person of everyone) {
    await until(async () => (await person.room.people.roleOf(who.identity.key)) === role, role)
  }
}

test('should check the shape of a room’s picture and who may change it', async (t) => {
  const key = crypto.randomBytes(32)
  const proof = crypto.randomBytes(64)
  t.ok(record.roomPhoto({ key, photo: RED, at: 1, proof }))
  t.ok(record.roomPhoto({ key, photo: GREEN, at: 1, proof }), '512 px a side, as a profile’s')
  t.ok(record.roomPhoto({ key, photo: null, at: 1, proof }), 'none: taken off')
  t.absent(record.roomPhoto({ key, photo: webp({ size: 32 * 1024 + 2 }), at: 1, proof }), 'big')
  t.absent(record.roomPhoto({ key, photo: webp({ width: 513 }), at: 1, proof }), 'too wide')
  t.absent(record.roomPhoto({ key, photo: webp({ riff: 10 }), at: 1, proof }), 'cut')
  t.absent(record.roomPhoto({ key, photo: crypto.randomBytes(200), at: 1, proof }), 'no WebP')
  t.absent(record.roomPhoto({ key: crypto.randomBytes(31), photo: RED, at: 1, proof }))
  t.absent(record.roomPhoto({ key, photo: RED, at: -1, proof }))
  t.absent(record.roomPhoto({ key, photo: RED, at: MAX_AT + 1, proof }), 'a time out of bounds')
  t.absent(record.roomPhoto({ key, photo: RED, at: 1, proof: crypto.randomBytes(5000) }))

  t.is(signable.roomPhoto('aa', { at: 5, photo: null }), 'capy/room-photo\naa\n5\n', 'none')
  t.is(
    signable.roomPhoto('aa', { at: 5, photo: RED }),
    'capy/room-photo\naa\n5\n' + b4a.toString(crypto.hash(RED), 'hex'),
    'a picture by its hash'
  )

  t.ok(roles.may.picture('owner'))
  t.ok(roles.may.picture('admin'))
  t.absent(roles.may.picture('moderator'))
  t.absent(roles.may.picture('member'))
  t.absent(
    await RoomInfo.prototype.mayPicture.call({ room: { identity: null } }),
    'nobody without an identity'
  )
})

test('should change a room’s picture only as its owner or an admin, the newest winning', async (t) => {
  const everyone = await people(t, 4)
  const [ana, bruno, cris, dani] = everyone

  // A picture before the room's own record: there's no room to picture yet
  await append(ana, [photoRecord(ana.room, ana.identity, { photo: RED })])
  await ana.room.details.addRoomInfo()
  await until(async () => (await dani.room.getRoomInfo()) !== null, 'the room')
  for (const person of everyone) t.is(await person.room.details.getPhoto(), null, 'its letter')

  await ana.room.people.setRole(bruno.identity.key, 'admin')
  await roleEverywhere(everyone, bruno, 'admin')
  await bruno.room.people.setRole(cris.identity.key, 'moderator')
  await roleEverywhere(everyone, cris, 'moderator')
  t.ok(await ana.room.details.mayPicture(), 'the owner may')
  t.ok(await bruno.room.details.mayPicture(), 'an admin may')
  t.absent(await cris.room.details.mayPicture(), 'a moderator may not')
  t.absent(await dani.room.details.mayPicture(), 'nor a member')

  // The owner sets one: every device has it, and its history has a line apply wrote
  await ana.room.details.setPhoto(RED)
  await pictured(everyone, RED)
  for (const person of everyone) {
    const [line] = await lines(person)
    t.is(line.info.pictured, ana.identity.hex, 'the line names who changed it')
    t.is(line.info.removed, false, 'set, not taken off')
    t.is(line.text, '')
    t.is(line.proof, null, 'a line only apply writes')
    t.is(line.info.photo, undefined, 'the picture stays out of the history')
  }
  const first = await ana.room.base.view.find('@capy/room-photos', {}).toArray()

  // An admin changes it: the room keeps that one alone
  await bruno.room.details.setPhoto(BLUE)
  await pictured(everyone, BLUE)
  for (const person of everyone) {
    const kept = await person.room.base.view.find('@capy/room-photos', {}).toArray()
    t.is(kept.length, 1, 'only the newest picture is kept')
  }

  // What doesn't count: a moderator's and a member's, signed as an honest app signs them,
  await cris.room.details.setPhoto(GREEN)
  await dani.room.details.setPhoto(GREEN)
  // dani's signature in a record that says ana, ana's for another room, no signature at all, and
  // a line saying the picture changed, which only apply writes
  const fake = await addLegacyMessage(dani.room, '', {
    at: Date.now(),
    pictured: dani.identity.hex,
    removed: true
  })
  await append(dani, [
    photoRecord(dani.room, dani.identity, { photo: GREEN }, { key: ana.identity.key }),
    photoRecord(dani.room, ana.identity, { photo: GREEN }, { roomKey: 'ff'.repeat(32) }),
    Dispatch.encode('@capy/set-room-photo', {
      key: ana.identity.key,
      photo: GREEN,
      at: Date.now(),
      proof: crypto.randomBytes(64)
    })
  ])
  // ana's own, in no shape a picture has: too big, too wide, not a WebP; the same picture again;
  // one older than the newest change, and her first one replayed
  const [newest] = await ana.room.base.view.find('@capy/room-photos', {}).toArray()
  await append(ana, [
    photoRecord(ana.room, ana.identity, { photo: webp({ size: 40 * 1024 }) }),
    photoRecord(ana.room, ana.identity, { photo: webp({ width: 1024, height: 1024 }) }),
    photoRecord(ana.room, ana.identity, { photo: crypto.randomBytes(100) }),
    photoRecord(ana.room, ana.identity, { photo: BLUE, at: newest.at + 1 }),
    photoRecord(ana.room, ana.identity, { photo: GREEN, at: newest.at - 1 }),
    Dispatch.encode('@capy/set-room-photo', first[0])
  ])
  for (const writer of [cris, dani, ana]) await reached(everyone, writer)
  for (const person of everyone) {
    t.ok(same(await person.room.details.getPhoto(), BLUE), 'still the admin’s picture')
    t.alike(
      (await lines(person)).map((line) => line.info.pictured),
      [ana.identity.hex, bruno.identity.hex],
      'a line for each change that counted'
    )
    t.is(await person.room.getMessage(fake), null, 'no line from a modified app')
  }

  // An admin no more: what bruno changes from then on counts for nothing
  await ana.room.people.setRole(bruno.identity.key, 'member')
  await roleEverywhere(everyone, bruno, 'member')
  t.absent(await bruno.room.details.mayPicture())
  await bruno.room.details.setPhoto(GREEN)
  await reached(everyone, bruno)
  for (const person of everyone) t.ok(same(await person.room.details.getPhoto(), BLUE))

  // The owner takes it off: the letter again, and the history says so; taking off none is nothing
  await ana.room.details.setPhoto(null)
  await pictured(everyone, null)
  await ana.room.details.setPhoto(null)
  await reached(everyone, ana)
  for (const person of everyone) {
    const all = await lines(person)
    t.is(all.length, 3, 'one line for taking it off, none for taking off nothing')
    t.is(all[2].info.removed, true)
    const kept = await person.room.base.view.find('@capy/room-photos', {}).toArray()
    t.alike(
      kept.map((one) => one.photo),
      [null],
      'the change that took it off'
    )
  }

  // An admin who signs a time far ahead can't freeze the picture: the next change comes after it
  await ana.room.people.setRole(cris.identity.key, 'admin')
  await roleEverywhere(everyone, cris, 'admin')
  await append(cris, [photoRecord(cris.room, cris.identity, { photo: GREEN, at: MAX_AT })])
  await pictured(everyone, GREEN)
  await ana.room.details.setPhoto(RED)
  await pictured(everyone, RED)
  t.pass('the owner changes it again')
})

// An app before 1.0.8 has no route for set-room-photo: its generated table ends before it, so
// the block doesn't decode (decodeOp), apply skips it and the room goes on as before
test('should keep the routes before the picture’s where they were, and skip a route an app lacks', async (t) => {
  const ids = (name) => Dispatch.decode(Dispatch.encode(name, sample(name))).id
  t.is(ids('@capy/rename-room'), 34, '1.0.4’s rename where it was')
  t.is(ids('@capy/set-recap'), 43, 'the last route of 1.0.7')
  t.is(ids('@capy/set-room-photo'), 44, 'the picture’s goes after it')

  // A block with a route id past the end of the table, as set-room-photo is to an older app
  const block = Dispatch.encode('@capy/set-room-photo', sample('@capy/set-room-photo'))
  const state = { start: 0, end: block.byteLength, buffer: block }
  t.is(c.uint.decode(state), 44)
  // an id no route has yet: well past the last one any app knows
  const unknown = b4a.concat([c.encode(c.uint, 200), block.subarray(state.start)])
  t.is(Room.decodeOp(unknown), null, 'a route it doesn’t know doesn’t decode')

  // A room given such a block skips it and takes the next one
  const [ana] = await people(t, 1)
  await ana.room.details.addRoomInfo()
  await append(ana, [unknown])
  const id = await ana.room.messages.addMessage('after', { at: Date.now() })
  t.ok(await ana.room.getMessage(id), 'the room goes on')
  t.is(await ana.room.details.getPhoto(), null)
})

function sample(name) {
  if (name === '@capy/rename-room') {
    return { key: b4a.alloc(32), name: 'x', at: 1, proof: b4a.alloc(64) }
  }
  if (name === '@capy/set-recap') {
    return { callId: 'x', data: {}, at: 1, key: b4a.alloc(32), proof: b4a.alloc(64) }
  }
  return { key: b4a.alloc(32), photo: RED, at: 1, proof: b4a.alloc(64) }
}

// Accounts, as main.js builds them -------------------------------------------------------

function replicate(swarm, store) {
  const onconnection = (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  }
  for (const connection of swarm.connections) onconnection(connection)
  swarm.on('connection', onconnection)
}

async function openAccount(t, swarm, { identity, dir = null, secureDir = null } = {}) {
  dir = dir || (await t.tmp())
  const store = new Corestore(dir)
  replicate(swarm, store)
  const account = new Account(store.namespace('account'), swarm, {
    identity,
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

// ana owns the room; bruno and cris joined
async function threeAccounts(t) {
  const swarms = await createSwarms(t, 4)
  const ids = [await newIdentity(), await newIdentity(), await newIdentity()]
  const opened = []
  for (let i = 0; i < 3; i++) opened.push(await openAccount(t, swarms[i], { identity: ids[i] }))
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
  return { accounts, rooms, ids, opened, spare: swarms[3] }
}

const listed = async (account, roomId) =>
  (await account.roomList.getRooms()).find((room) => room.id === roomId)
const lineOf = async (account, roomId, kind) =>
  (await account.messages.getOlder(roomId, 'z')).find((message) => message.pictured === kind)

test('should change a room’s picture from its owner’s or an admin’s app, on every member’s list', async (t) => {
  const { accounts, rooms, ids, opened, spare } = await threeAccounts(t)
  const [ana, bruno, cris] = accounts
  const [roomA, roomB, roomC] = rooms

  for (const [account, roomId] of [
    [ana, roomA],
    [bruno, roomB]
  ]) {
    t.is((await listed(account, roomId)).photo, null, 'the letter at first')
  }
  await t.exception(ana.roomSettings.setRoomPhoto('nope', RED), /Room not found/)
  await t.exception(
    bruno.roomSettings.setRoomPhoto(roomB, RED),
    /owner or an admin can change its picture/
  )
  await ana.roomSettings.setRoomPhoto(roomA, null) // none already: nothing to write
  t.alike(await ana.roomOpen._room(roomA).base.view.find('@capy/room-photos', {}).toArray(), [])

  // ana sets one: her list shows it at once, the others' once the record reaches them, and
  // everyone's history says she did
  await ana.roomSettings.setRoomPhoto(roomA, RED)
  t.is((await listed(ana, roomA)).photo, urlOf(RED))
  for (const [account, roomId] of [
    [bruno, roomB],
    [cris, roomC]
  ]) {
    await until(async () => (await listed(account, roomId)).photo === urlOf(RED), 'the picture')
    const line = await lineOf(account, roomId, 'set')
    t.is(line.from, ids[0].hex, 'by ana')
    t.absent(line.mine)
    t.is(line.text, '')
  }
  t.ok((await lineOf(ana, roomA, 'set')).mine, 'hers')
  const appended = ana.roomOpen._room(roomA).base.local.length
  await ana.roomSettings.setRoomPhoto(roomA, b4a.from(RED)) // the same picture again: nothing to write
  t.is(ana.roomOpen._room(roomA).base.local.length, appended)
  t.is((await ana.view.get('@capy/rooms', { id: roomA })).info.photo, undefined, 'not in the list')

  // An admin changes it
  await ana.members.setRole(roomA, ids[1].hex, 'admin')
  await until(
    async () => await bruno.roomOpen._room(roomB).details.mayPicture(),
    'bruno is an admin'
  )
  await bruno.roomSettings.setRoomPhoto(roomB, BLUE)
  await until(async () => (await listed(cris, roomC)).photo === urlOf(BLUE), 'cris sees it')
  await until(async () => (await listed(ana, roomA)).photo === urlOf(BLUE), 'and ana')

  // ipc: the view's set-room-photo, and the errors it answers
  const sent = []
  const ipcOf = (account) =>
    createIPCHandler({
      session: { requireAccount: () => account },
      write: (data) => sent.push(JSON.parse(data))
    })
  const fromCris = ipcOf(cris)
  await fromCris(JSON.stringify({ type: 'set-room-photo', roomId: roomC, photo: null }))
  t.is(sent[0].request, 'set-room-photo')
  t.is(sent[0].message, 'Only the room’s owner or an admin can change its picture')
  const fromAna = ipcOf(ana)
  await fromAna(JSON.stringify({ type: 'set-room-photo', roomId: roomA, photo: 'not a WebP' }))
  t.is(sent[1].message, 'The photo must be a WebP of at most 32 KB')
  await fromAna(JSON.stringify({ type: 'set-room-photo', roomId: roomA }))
  t.is(sent[2].message, 'The photo must be a WebP of at most 32 KB', 'no photo is no removal')
  const base64 = b4a.toString(GREEN, 'base64')
  await fromAna(JSON.stringify({ type: 'set-room-photo', roomId: roomA, photo: base64 }))
  t.is(sent.length, 3, 'set, with nothing to answer')
  await until(async () => (await listed(bruno, roomB)).photo === urlOf(GREEN), 'bruno sees it')

  // Taken off: the letter again on every list, and a line saying so
  await fromAna(JSON.stringify({ type: 'set-room-photo', roomId: roomA, photo: null }))
  await until(async () => (await listed(cris, roomC)).photo === null, 'cris sees the letter')
  t.is((await lineOf(cris, roomC, 'removed')).from, ids[0].hex)

  // After a restart the room keeps its picture, from the room
  await ana.roomSettings.setRoomPhoto(roomA, RED)
  await until(async () => (await listed(bruno, roomB)).photo === urlOf(RED), 'bruno sees it')
  await bruno.close()
  await opened[1].store.close()
  const reopened = await openAccount(t, spare, { identity: ids[1], dir: opened[1].dir })
  t.is((await listed(reopened.account, roomB)).photo, urlOf(RED), 'after a restart')

  // An account without an identity signs nothing: no pictures
  const anonymous = await openAccount(t, spare, { identity: null })
  const open = await anonymous.account.roomList.addRoom('Open', { at: 1 })
  await t.exception(
    anonymous.account.roomSettings.setRoomPhoto(open, RED),
    /Changing the picture needs an/
  )
})

test('should change a secure room’s picture from its owner’s app only', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const ana = await newIdentity()
  const bruno = await newIdentity()
  const a = await openAccount(t, swarmA, {
    identity: ana,
    secureDir: path.join(await t.tmp(), 'secure-rooms')
  })
  const b = await openAccount(t, swarmB, {
    identity: bruno,
    secureDir: path.join(await t.tmp(), 'secure-rooms')
  })
  await a.account.roomList.setProfile({ name: 'ana', look: 0, status: '' })
  await b.account.roomList.setProfile({ name: 'bruno', look: 1, status: '' })
  const roomId = await a.account.roomList.addRoom('Cabinet', { at: 1 }, { secure: true })
  const invite = (await listed(a.account, roomId)).invite
  const bId = await b.account.roomList.joinRoom(invite)
  await until(() => a.account._live.get(roomId).presence.online.has(bruno.hex), 'they meet')
  t.is((await listed(b.account, bId)).photo, null, 'its letter')

  // Bruno is a member: his app refuses, and a record of his that a modified app writes anyway
  // counts for nothing
  await t.exception(
    b.account.roomSettings.setRoomPhoto(bId, RED),
    /Only the room’s owner can change its/
  )
  const his = b.account.roomOpen._room(bId)
  const data = { key: bruno.key, photo: RED, at: Date.now() }
  data.proof = bruno.sign(signable.roomPhoto(his.hex, data))
  await his.base.append(Dispatch.encode('@capy/set-room-photo', data))

  // Ana owns it: she sets one, for both, and both histories say so
  await a.account.roomSettings.setRoomPhoto(roomId, BLUE)
  await until(async () => (await listed(b.account, bId)).photo === urlOf(BLUE), 'bruno sees it')
  t.is((await listed(a.account, roomId)).photo, urlOf(BLUE))
  t.is((await lineOf(b.account, bId, 'set')).from, ana.hex)
  const kept = await his.base.view.find('@capy/room-photos', {}).toArray()
  t.alike(
    kept.map((one) => one.key),
    [ana.key],
    'only the owner’s counted'
  )
})
