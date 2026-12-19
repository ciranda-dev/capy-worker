// Renaming a room: its owner or an admin (a secure room's owner alone) renames it with a
// signed record checked in apply on every peer; the newest rename that counted is its name, and
// the history says who renamed it to what. Peers here may run a modified app and append what an
// honest one never would
const RoomInfo = require('../workers/lib/room-info')
const AccountRooms = require('../workers/lib/account-rooms')
const test = require('brittle')
const path = require('path')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Room = require('../workers/lib/room')
const Account = require('../workers/lib/account')
const createIPCHandler = require('../workers/lib/ipc')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { record, isRoomName } = require('../workers/lib/checks')
const { MAX_AT } = require('../workers/lib/tasks')
const { KeyStore } = require('../workers/lib/shred')
const roles = require('../workers/lib/roles')
const { createSwarms, newIdentity, linkKeys, addLegacyMessage } = require('./helpers')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const noop = () => {}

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

// A rename-room record signed by `signer`, as a modified app may write one
function renameRecord(room, signer, fields, { key = signer.key, roomKey = room.hex } = {}) {
  const data = { at: Date.now(), ...fields, key }
  data.proof = signer.sign(signable.rename(roomKey, data))
  return Dispatch.encode('@capy/rename-room', data)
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

const nameIn = async (person) => (await person.room.getRoomInfo())?.name
const lines = async (person) =>
  (await person.room.messages.getMessages()).filter((message) => message.info.renamed !== undefined)

async function named(everyone, name) {
  for (const person of everyone) await until(async () => (await nameIn(person)) === name, name)
}

async function roleEverywhere(everyone, who, role) {
  for (const person of everyone) {
    await until(async () => (await person.room.people.roleOf(who.identity.key)) === role, role)
  }
}

test('should check the shape of a rename and who may make one', async (t) => {
  const key = crypto.randomBytes(32)
  const proof = crypto.randomBytes(64)
  t.ok(record.rename({ key, name: 'Team', at: 1, proof }))
  t.ok(record.rename({ key, name: 'x'.repeat(64), at: 1, proof }), 'as long as at creation')
  t.absent(record.rename({ key, name: 'x'.repeat(65), at: 1, proof }), 'longer')
  t.absent(record.rename({ key, name: '', at: 1, proof }), 'empty')
  t.absent(record.rename({ key, name: 'two\nlines', at: 1, proof }), 'two lines')
  t.absent(record.rename({ key, name: 'a\ttab', at: 1, proof }))
  t.absent(record.rename({ key: crypto.randomBytes(31), name: 'Team', at: 1, proof }))
  t.absent(record.rename({ key, name: 'Team', at: -1, proof }))
  t.absent(record.rename({ key, name: 'Team', at: MAX_AT + 1, proof }), 'a time out of bounds')
  t.absent(record.rename({ key, name: 'Team', at: 1, proof: crypto.randomBytes(5000) }))
  t.ok(isRoomName('Weekly sync'))
  t.absent(isRoomName(7))

  t.is(signable.rename('aa', { at: 5, name: 'Team' }), 'capy/rename\naa\n5\nTeam', 'name last')

  t.ok(roles.may.rename('owner'))
  t.ok(roles.may.rename('admin'))
  t.absent(roles.may.rename('moderator'))
  t.absent(roles.may.rename('member'))
  t.absent(
    await RoomInfo.prototype.mayRename.call({ room: { identity: null } }),
    'nobody without an identity'
  )
})

test('should rename a room only as its owner or an admin, the newest rename winning', async (t) => {
  const everyone = await people(t, 4)
  const [ana, bruno, cris, dani] = everyone

  // A rename before the room's own record: there's nothing to rename yet
  await append(ana, [renameRecord(ana.room, ana.identity, { name: 'Too early' })])
  await ana.room.details.addRoomInfo()
  await named(everyone, 'Team')
  const invite = (await ana.room.getRoomInfo()).invite

  await ana.room.people.setRole(bruno.identity.key, 'admin')
  await roleEverywhere(everyone, bruno, 'admin')
  await bruno.room.people.setRole(cris.identity.key, 'moderator')
  await roleEverywhere(everyone, cris, 'moderator')
  t.ok(await ana.room.details.mayRename(), 'the owner may')
  t.ok(await bruno.room.details.mayRename(), 'an admin may')
  t.absent(await cris.room.details.mayRename(), 'a moderator may not')
  t.absent(await dani.room.details.mayRename(), 'nor a member')

  // The owner renames it: every device says so, and its history has a line apply wrote
  await ana.room.details.rename('Team A')
  await named(everyone, 'Team A')
  for (const person of everyone) {
    const [line] = await lines(person)
    t.is(line.info.renamed, ana.identity.hex, 'the line names who renamed it')
    t.is(line.info.name, 'Team A', 'and to what')
    t.is(line.text, '')
    t.is(line.proof, null, 'a line only apply writes')
    t.is((await person.room.getRoomInfo()).invite, invite, 'the invite stays the creator’s')
  }
  const first = await ana.room.base.view.find('@capy/renames', {}).toArray()

  // An admin renames it too
  await bruno.room.details.rename('Team B')
  await named(everyone, 'Team B')

  // What doesn't count: a moderator's and a member's renames, signed as an honest app signs them,
  await cris.room.details.rename('By the moderator')
  await dani.room.details.rename('By a member')
  // dani's signature in a record that says ana, ana's for another room, no signature at all, and
  // a line saying the room was renamed, which only apply writes
  const fake = await addLegacyMessage(dani.room, '', {
    at: Date.now(),
    renamed: dani.identity.hex,
    name: 'Fake'
  })
  await append(dani, [
    renameRecord(dani.room, dani.identity, { name: 'Forged' }, { key: ana.identity.key }),
    renameRecord(dani.room, ana.identity, { name: 'Elsewhere' }, { roomKey: 'ff'.repeat(32) }),
    Dispatch.encode('@capy/rename-room', {
      key: ana.identity.key,
      name: 'Unsigned',
      at: Date.now(),
      proof: crypto.randomBytes(64)
    }),
    crypto.randomBytes(80) // not a record at all
  ])
  // ana's own, in no shape a room's name has: too long, two lines, empty; the same name again;
  // one older than the newest rename, and her first one replayed
  const newest = (await ana.room.base.view.find('@capy/renames', {}).toArray()).pop()
  await append(ana, [
    renameRecord(ana.room, ana.identity, { name: 'x'.repeat(65) }),
    renameRecord(ana.room, ana.identity, { name: 'two\nlines' }),
    renameRecord(ana.room, ana.identity, { name: '' }),
    renameRecord(ana.room, ana.identity, { name: 'Team B', at: newest.at + 1 }),
    renameRecord(ana.room, ana.identity, { name: 'Older', at: newest.at - 1 }),
    Dispatch.encode('@capy/rename-room', first[0])
  ])
  for (const writer of [cris, dani, ana]) await reached(everyone, writer)
  for (const person of everyone) {
    t.is(await nameIn(person), 'Team B', 'still the admin’s name')
    t.alike(
      (await lines(person)).map((line) => [line.info.renamed, line.info.name]),
      [
        [ana.identity.hex, 'Team A'],
        [bruno.identity.hex, 'Team B']
      ],
      'a line for each rename that counted'
    )
    t.is(await person.room.getMessage(fake), null, 'no line from a modified app')
  }

  // An admin no more: what bruno renames from then on counts for nothing
  await ana.room.people.setRole(bruno.identity.key, 'member')
  await roleEverywhere(everyone, bruno, 'member')
  t.absent(await bruno.room.details.mayRename())
  await bruno.room.details.rename('Late')
  await reached(everyone, bruno)
  for (const person of everyone) t.is(await nameIn(person), 'Team B')

  // An admin who signs a time far ahead can't freeze the name: the next rename comes after it
  await ana.room.people.setRole(cris.identity.key, 'admin')
  await roleEverywhere(everyone, cris, 'admin')
  await append(cris, [renameRecord(cris.room, cris.identity, { name: 'Year 3000', at: MAX_AT })])
  await named(everyone, 'Year 3000')
  await ana.room.details.rename('Honest')
  await named(everyone, 'Honest')
  t.pass('the owner renames it again')
})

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

function next(emitter, name, filter = () => true) {
  return new Promise((resolve) => {
    emitter.on(name, function onevent(...args) {
      if (!filter(...args)) return
      emitter.removeListener(name, onevent)
      resolve(args)
    })
  })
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

test('should rename a room from its owner’s or an admin’s app, on every member’s list', async (t) => {
  const { accounts, rooms, ids, opened, spare } = await threeAccounts(t)
  const [ana, bruno, cris] = accounts
  const [roomA, roomB, roomC] = rooms

  await t.exception(ana.roomSettings.renameRoom(roomA, ''), /name must be 1 to 64 characters/)
  await t.exception(ana.roomSettings.renameRoom(roomA, '   '), /name must be 1 to 64/)
  await t.exception(ana.roomSettings.renameRoom(roomA, 'x'.repeat(65)), /name must be 1 to 64/)
  await t.exception(ana.roomSettings.renameRoom(roomA, 'two\nlines'), /name must be 1 to 64/)
  await t.exception(ana.roomSettings.renameRoom(roomA, 42), /name must be 1 to 64/)
  await t.exception(ana.roomSettings.renameRoom('nope', 'New'), /Room not found/)
  await t.exception(bruno.roomSettings.renameRoom(roomB, 'New'), /owner or an admin can rename it/)
  await ana.roomSettings.renameRoom(roomA, 'Team') // its name already: nothing to write
  t.alike(await ana.roomOpen._room(roomA).base.view.find('@capy/renames', {}).toArray(), [])

  // ana renames it: her list says so at once, the others' once the record reaches them, and
  // everyone's history says she did
  const contacts = next(bruno, 'contacts', (list) =>
    list.some((one) => one.rooms.some((room) => room.name === 'Planning'))
  )
  await ana.roomSettings.renameRoom(roomA, 'Planning')
  t.is((await listed(ana, roomA)).name, 'Planning')
  t.is((await ana.view.get('@capy/rooms', { id: roomA })).name, 'Planning', 'in her account')
  for (const [account, roomId] of [
    [bruno, roomB],
    [cris, roomC]
  ]) {
    await until(async () => (await listed(account, roomId)).name === 'Planning', 'the new name')
    await until(
      async () => (await account.view.get('@capy/rooms', { id: roomId })).name === 'Planning',
      'and in the account, for its other devices'
    )
    const line = (await account.messages.getOlder(roomId, 'z')).find((message) => message.renamed)
    t.is(line.renamed, 'Planning')
    t.is(line.from, ids[0].hex, 'by ana')
    t.absent(line.mine)
    t.is(line.text, '')
  }
  t.ok((await ana.messages.getOlder(roomA, 'z')).find((message) => message.renamed).mine, 'hers')
  await contacts
  t.pass('bruno’s contacts name the room as it’s called now')

  // An admin renames it too
  await ana.members.setRole(roomA, ids[1].hex, 'admin')
  await until(
    async () => await bruno.roomOpen._room(roomB).details.mayRename(),
    'bruno is an admin'
  )
  await bruno.roomSettings.renameRoom(roomB, 'Planning 2')
  await until(async () => (await listed(cris, roomC)).name === 'Planning 2', 'cris sees it')
  await until(async () => (await listed(ana, roomA)).name === 'Planning 2', 'and ana')

  // ipc: the view's rename-room, and the error it answers
  const sent = []
  const fromCris = createIPCHandler({
    session: { requireAccount: () => cris },
    write: (data) => sent.push(JSON.parse(data))
  })
  await fromCris(JSON.stringify({ type: 'rename-room', roomId: roomC, name: 'Mine' }))
  t.is(sent[0].request, 'rename-room')
  t.is(sent[0].message, 'Only the room’s owner or an admin can rename it')
  const fromAna = createIPCHandler({
    session: { requireAccount: () => ana },
    write: (data) => sent.push(JSON.parse(data))
  })
  await fromAna(JSON.stringify({ type: 'rename-room', roomId: roomA, name: 'Planning 3' }))
  t.is(sent.length, 1, 'renamed, with nothing to answer')
  await until(async () => (await listed(bruno, roomB)).name === 'Planning 3', 'bruno sees it')
  await until(
    async () => (await bruno.view.get('@capy/rooms', { id: roomB })).name === 'Planning 3',
    'his account too'
  )

  // The list follows the room only while this device can write in the account, and once
  for (const account of [ana, bruno]) {
    const appended = account.base.local.length
    await account.roomList._listName(account === ana ? roomA : roomB, 'Planning 3') // already
    await account.roomList._listName('f'.repeat(32), 'Elsewhere') // no such room on the list
    t.is(account.base.local.length, appended, 'nothing written')
  }
  await AccountRooms.prototype._listName.call(
    { account: { _spaces: new Map(), base: { writable: false } } },
    'x'
  )

  // After a restart the room keeps its name, from the list and from the room
  await bruno.close()
  await opened[1].store.close()
  const reopened = await openAccount(t, spare, { identity: ids[1], dir: opened[1].dir })
  t.is((await listed(reopened.account, roomB)).name, 'Planning 3')
  t.is(reopened.account.rooms.get(roomB).name, 'Planning 3')

  // An account without an identity signs nothing: no renames
  const anonymous = await openAccount(t, spare, { identity: null })
  const open = await anonymous.account.roomList.addRoom('Open', { at: 1 })
  await t.exception(
    anonymous.account.roomSettings.renameRoom(open, 'Shut'),
    /Renaming needs an identity/
  )
})

test('should rename a secure room from its owner’s app only, and keep its name across restarts', async (t) => {
  const [swarmA, swarmB, swarmC, swarmD] = await createSwarms(t, 4)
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

  // Bruno is a member: his app refuses, and a record of his that a modified app writes anyway
  // counts for nothing
  await t.exception(
    b.account.roomSettings.renameRoom(bId, 'His'),
    /Only the room’s owner can rename it/
  )
  const his = b.account.roomOpen._room(bId)
  const data = { key: bruno.key, name: 'His', at: Date.now() }
  data.proof = bruno.sign(signable.rename(his.hex, data))
  await his.base.append(Dispatch.encode('@capy/rename-room', data))

  // Ana owns it: she renames it, for both, and both histories say so
  await a.account.roomSettings.renameRoom(roomId, 'Cabinet 2')
  await until(async () => (await listed(b.account, bId)).name === 'Cabinet 2', 'bruno sees it')
  t.is((await listed(a.account, roomId)).name, 'Cabinet 2')
  const line = (await b.account.messages.getOlder(bId, 'z')).find((message) => message.renamed)
  t.is(line.renamed, 'Cabinet 2')
  t.is(line.from, ana.hex)
  const renames = await his.base.view.find('@capy/renames', {}).toArray()
  t.alike(
    renames.map((one) => one.name),
    ['Cabinet 2'],
    'only the owner’s counted'
  )

  // Both restart: the room opens again with its new name (its room.json keeps none: the room
  // says it)
  for (const [side, identity, swarm, id] of [
    [a, ana, swarmC, roomId],
    [b, bruno, swarmD, bId]
  ]) {
    const { secureDir } = side.account
    await side.account.close()
    await side.store.close()
    const again = await openAccount(t, swarm, { identity, dir: side.dir, secureDir })
    t.is((await listed(again.account, id)).name, 'Cabinet 2', 'renamed after a restart')
  }
})
