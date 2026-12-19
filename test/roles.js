// Roles: the room's owner names admins and moderators, an admin names moderators, and
// each one's powers are checked in apply at that place in the log. Peers here may run a
// modified app: they append what an honest one never would
const test = require('brittle')
const fs = require('fs')
const path = require('path')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Hyperblobs = require('hyperblobs')
const Room = require('../workers/lib/room')
const Account = require('../workers/lib/account')
const createIPCHandler = require('../workers/lib/ipc')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { record } = require('../workers/lib/checks')
const { KeyStore } = require('../workers/lib/shred')
const roles = require('../workers/lib/roles')
const { createSwarms, newIdentity, linkKeys } = require('./helpers')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, what = 'it') {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > 60000) throw new Error('timed out waiting for ' + what)
    await sleep(20)
  }
}

async function openRoom(t, swarm, { invite, identity } = {}) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const keys = new KeyStore(dir + '-keys.json')
  const room = new Room(store, swarm, { invite, identity, keys })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  linkKeys(t, room)
  return { room, store, keys, dir }
}

// A room and the people in it: the first created it (and owns it), the others joined
async function people(t, count) {
  const swarms = await createSwarms(t, count)
  const all = []
  for (let i = 0; i < count; i++) {
    const identity = await newIdentity()
    const invite = i === 0 ? null : await all[0].room.getInvite()
    const person = await openRoom(t, swarms[i], { invite, identity })
    if (i === 0) await person.room.people.setOwner()
    all.push({ ...person, identity, swarm: swarms[i] })
  }
  return all
}

// A set-role record signed by `signer` the way `kind` signs it, as a modified app may write one
function roleRecord(room, signer, fields, { key = signer.key, roomKey = room.hex } = {}) {
  const data = { at: Date.now(), ...fields, key }
  data.proof = signer.sign(signable.role(roomKey, data))
  return Dispatch.encode('@capy/set-role', data)
}

async function append(person, blocks) {
  await person.room.base.append(blocks)
  await person.room.base.update()
}

// Everyone has what `person` wrote so far: a message it writes after it reached them all
async function reached(people, person) {
  const id = await person.room.messages.addMessage('marker', { at: Date.now() })
  for (const other of people) {
    await until(async () => !!(await other.room.getMessage(id)), 'the marker')
  }
}

const roleOf = (person, who) => person.room.people.roleOf(who.identity.key)

test('should check the shape of roles and what each role may do', (t) => {
  const key = crypto.randomBytes(32)
  const target = crypto.randomBytes(32)
  t.ok(record.role({ key, target, role: 'admin', at: 1 }))
  t.ok(record.role({ key, target, role: 'member', at: 1 }))
  t.absent(record.role({ key, target: key, role: 'admin', at: 1 }), 'nobody names themselves')
  t.absent(record.role({ key, target, role: 'owner', at: 1 }), 'the owner is set-owner’s')
  t.absent(record.role({ key, target, role: 'root', at: 1 }))
  t.absent(record.role({ key: crypto.randomBytes(31), target, role: 'admin', at: 1 }))
  t.absent(record.role({ key, target, role: 'admin', at: -1 }))

  t.ok(roles.grants('owner', 'member', 'admin'))
  t.ok(roles.grants('owner', 'admin', 'member'))
  t.ok(roles.grants('admin', 'member', 'moderator'))
  t.ok(roles.grants('admin', 'moderator', 'member'))
  t.absent(roles.grants('admin', 'member', 'admin'), 'only the owner names admins')
  t.absent(roles.grants('admin', 'admin', 'moderator'), 'nor takes it back')
  t.absent(roles.grants('moderator', 'member', 'moderator'), 'a moderator names nobody')
  t.absent(roles.grants('member', 'member', 'moderator'))

  t.alike(roles.grantable('owner', 'member'), ['admin', 'moderator'])
  t.alike(roles.grantable('owner', 'admin'), ['moderator', 'member'])
  t.alike(roles.grantable('admin', 'member'), ['moderator'])
  t.alike(roles.grantable('admin', 'moderator'), ['member'])
  t.alike(roles.grantable('admin', 'admin'), [])
  t.alike(roles.grantable('moderator', 'member'), [])
  t.alike(roles.grantable('owner', 'owner'), [], 'the owner stays the owner')

  t.ok(roles.runs('owner', 'admin'))
  t.ok(roles.runs('admin', 'moderator'))
  t.ok(roles.runs('admin', 'member'))
  t.absent(roles.runs('admin', 'admin'))
  t.absent(roles.runs('admin', 'owner'))
  t.absent(roles.runs('owner', 'owner'))
  t.absent(roles.runs('moderator', 'member'), 'a moderator runs no call')

  t.ok(roles.may.delete('moderator'))
  t.ok(roles.may.delete('owner'))
  t.absent(roles.may.delete('member'))
  t.ok(roles.may.run('admin'))
  t.absent(roles.may.run('moderator'))
})

test('should name admins and moderators only as the room allows, on every device', async (t) => {
  const everyone = await people(t, 4)
  const [ana, bruno, cris, dani] = everyone
  t.is(await roleOf(ana, ana), 'owner')
  t.is(await roleOf(ana, bruno), 'member')

  await ana.room.people.setRole(bruno.identity.key, 'admin')
  for (const person of everyone) {
    await until(async () => (await roleOf(person, bruno)) === 'admin', 'bruno is an admin')
  }
  await bruno.room.people.setRole(cris.identity.key, 'moderator') // an admin names a moderator
  for (const person of everyone) {
    await until(async () => (await roleOf(person, cris)) === 'moderator', 'cris moderates')
  }
  t.alike(
    [...(await dani.room.people.getRoles())].sort(),
    [
      [bruno.identity.hex, 'admin'],
      [cris.identity.hex, 'moderator']
    ].sort()
  )

  // What a modified app writes: none of it counts, the same on every device
  const other = await newIdentity()
  await append(dani, [
    roleRecord(dani.room, dani.identity, { target: dani.identity.key, role: 'admin' }), // itself
    roleRecord(dani.room, dani.identity, { target: other.key, role: 'moderator' }), // a member
    // dani signs, the record says ana
    roleRecord(
      dani.room,
      dani.identity,
      { target: dani.identity.key, role: 'admin' },
      { key: ana.identity.key }
    ),
    // ana's signature, for another room
    roleRecord(
      dani.room,
      ana.identity,
      { target: dani.identity.key, role: 'admin' },
      { roomKey: 'ff'.repeat(32) }
    ),
    roleRecord(dani.room, ana.identity, { target: dani.identity.key, role: 'root' }),
    Dispatch.encode('@capy/set-role', {
      key: ana.identity.key,
      target: dani.identity.key,
      role: 'admin',
      at: 1,
      proof: crypto.randomBytes(64)
    }),
    crypto.randomBytes(80) // not a record at all
  ])
  await append(cris, [
    // a moderator names nobody: no admin, no moderator
    roleRecord(cris.room, cris.identity, { target: dani.identity.key, role: 'admin' }),
    roleRecord(cris.room, cris.identity, { target: dani.identity.key, role: 'moderator' })
  ])
  await append(bruno, [
    // an admin names no admin, takes no admin's role, and nobody gives the owner one
    roleRecord(bruno.room, bruno.identity, { target: dani.identity.key, role: 'admin' }),
    roleRecord(bruno.room, bruno.identity, { target: ana.identity.key, role: 'member' })
  ])
  for (const writer of [dani, cris, bruno]) await reached(everyone, writer)
  for (const person of everyone) {
    t.is(await roleOf(person, dani), 'member', 'dani is still a member')
    t.is(await roleOf(person, ana), 'owner', 'ana is still the owner')
    t.is(await roleOf(person, bruno), 'admin')
    t.is(await roleOf(person, cris), 'moderator')
  }

  // An admin's role is the owner's to take back; a replay of an older grant changes nothing
  const grant = await ana.room.base.view.get('@capy/roles', { target: cris.identity.key })
  await bruno.room.people.setRole(cris.identity.key, 'member') // an admin takes a moderator's back
  await until(async () => (await roleOf(ana, cris)) === 'member', 'cris is a member again')
  await append(cris, [Dispatch.encode('@capy/set-role', grant)]) // the old grant, replayed
  await reached(everyone, cris)
  for (const person of everyone) t.is(await roleOf(person, cris), 'member', 'no replay')
  t.absent(await bruno.room.people.mayGrant(bruno.identity.key, 'moderator'), 'not oneself')
  t.absent(await bruno.room.people.mayGrant(ana.identity.key, 'member'), 'never the owner')
  t.absent(await bruno.room.people.mayGrant(cris.identity.key, 'admin'))
  t.ok(await bruno.room.people.mayGrant(cris.identity.key, 'moderator'))
  t.ok(await ana.room.people.mayGrant(bruno.identity.key, 'member'))

  await ana.room.people.setRole(bruno.identity.key, 'member')
  for (const person of everyone) {
    await until(async () => (await roleOf(person, bruno)) === 'member', 'bruno is a member again')
  }
  // and from then on, what bruno writes as an admin counts for nothing
  await append(bruno, [
    roleRecord(bruno.room, bruno.identity, { target: cris.identity.key, role: 'moderator' })
  ])
  await reached(everyone, bruno)
  for (const person of everyone) t.is(await roleOf(person, cris), 'member')
  t.alike([...(await ana.room.people.getRoles())], [], 'no roles left')
})

test('should let a moderator delete anyone’s message, shredded, and only while one', async (t) => {
  const everyone = await people(t, 3)
  const [ana, bruno, cris] = everyone
  const first = await cris.room.messages.addMessage('from cris', { at: Date.now() })
  const second = await cris.room.messages.addMessage('cris again', { at: Date.now() + 1 })
  const dir = await t.tmp()
  const filePath = path.join(dir, 'photo.txt')
  await fs.promises.writeFile(filePath, 'a photo, in the clear '.repeat(2000))
  const draft = await cris.room.clips.draftFor('send')
  const file = await draft.uploads.fromPath(filePath)
  const withFile = await cris.room.clips.addFiles('', { at: Date.now() + 2, files: [file] }, 'send')
  for (const person of everyone) {
    await until(async () => (await person.room.getMessage(second))?.text === 'cris again', 'text')
    await until(async () => (await person.room.clips.getFiles(withFile))?.length === 1, 'the file')
  }
  await new Hyperblobs(bruno.room.media.get(file.blob.key).core).get(file.blob) // bruno opens it
  t.ok((await bruno.room.space.fileSpace(withFile)).blocks > 0, 'bruno has it')

  // A member that isn't the author: its app writes the delete, apply refuses it
  t.absent(await bruno.room.edits.mayDelete(first))
  await bruno.room.edits.deleteMessage(first)
  await reached(everyone, bruno)
  for (const person of everyone) t.is((await person.room.getMessage(first)).text, 'from cris')

  await ana.room.people.setRole(bruno.identity.key, 'moderator')
  await until(async () => (await roleOf(bruno, bruno)) === 'moderator', 'bruno moderates')
  t.ok(await bruno.room.edits.mayDelete(first), 'a moderator may')
  await bruno.room.edits.deleteMessage(first)
  await bruno.room.edits.deleteMessage(withFile)
  for (const person of everyone) {
    await until(async () => (await person.room.getMessage(withFile))?.deleted, 'the deletes')
    await person.room.messageKeys.settled()
    const { deleted } = await person.room.getMessage(first)
    t.is(deleted.by, bruno.identity.hex, 'deleted by the moderator')
    t.is(deleted.author, cris.identity.hex, 'written by cris')
    t.absent(person.keys.has(first), 'its key is dropped, as 9.2 does')
    t.ok(person.keys.isShredded(withFile))
    t.is((await person.room.space.fileSpace(withFile)).blocks, 0, 'its file’s blocks are cleared')
    t.is(await person.room.clips.getFiles(withFile), null)
    t.alike(
      await person.room.messageKeys.keysFor([first, withFile]),
      [],
      'nobody gets their keys from here'
    )
  }

  // Demoted: a delete after that place in the log counts for nothing
  await ana.room.people.setRole(bruno.identity.key, 'member')
  await until(async () => (await roleOf(bruno, bruno)) === 'member', 'bruno is a member')
  t.absent(await bruno.room.edits.mayDelete(second))
  await bruno.room.edits.deleteMessage(second)
  await reached(everyone, bruno)
  for (const person of everyone) {
    t.is((await person.room.getMessage(second)).text, 'cris again', 'a demoted delete')
  }

  // A moderator's delete that comes before its message (only a modified app writes one) counts
  // only as its author's or the owner's
  await ana.room.people.setRole(bruno.identity.key, 'moderator')
  await until(async () => (await roleOf(cris, bruno)) === 'moderator', 'bruno moderates again')
  const early = '000000000000009-aabbccdd'
  const del = { id: early, at: Date.now(), key: bruno.identity.key }
  del.proof = bruno.identity.sign(signable.deletion(bruno.room.hex, del))
  await append(bruno, [Dispatch.encode('@capy/delete-message', del)])
  await reached(everyone, bruno)
  const proof = cris.identity.sign(signable.message(cris.room.hex, early, 'came late'))
  await append(cris, [
    Dispatch.encode('@capy/add-message', { id: early, text: 'came late', info: { at: 9 }, proof })
  ])
  for (const person of everyone) {
    await until(async () => (await person.room.getMessage(early))?.text === 'came late', 'it')
  }
  t.pass('an early delete by a moderator counts for nothing')
})

test('should let an admin keep people out, but never the owner, an admin or their devices', async (t) => {
  const everyone = await people(t, 4)
  const [ana, bruno, cris, dani] = everyone
  await ana.room.people.setRole(bruno.identity.key, 'admin')
  await ana.room.people.setRole(cris.identity.key, 'moderator')
  await until(async () => (await roleOf(bruno, cris)) === 'moderator', 'the roles')
  const banOf = (by, target, writers) => {
    const data = { target: target.identity.key, banned: true, writers, at: Date.now() }
    data.key = by.identity.key
    data.proof = by.identity.sign(signable.ban(by.room.hex, data))
    return Dispatch.encode('@capy/set-ban', data)
  }
  t.absent(await cris.room.people.mayBan(dani.identity.key), 'a moderator keeps nobody out')
  t.ok(await bruno.room.people.mayBan(dani.identity.key))
  t.ok(await bruno.room.people.mayBan(cris.identity.key), 'an admin outranks a moderator')
  t.absent(await bruno.room.people.mayBan(ana.identity.key))
  // the moderator's ban, and the admin's of the owner (naming the owner's device)
  await append(cris, [banOf(cris, dani, [dani.room.base.local.key])])
  await append(bruno, [banOf(bruno, ana, [ana.room.base.local.key])])
  await reached(everyone, cris)
  await reached(everyone, bruno)
  for (const person of everyone) t.alike([...(await person.room.people.getBanned())], [])

  // bruno keeps dani out, and slips cris's writer into the list: only dani's go
  await cris.room.members.claim(cris.room.base.local.key, 1) // cris's device says it's cris's
  await reached(everyone, cris)
  await append(bruno, [banOf(bruno, dani, [dani.room.base.local.key, cris.room.base.local.key])])
  for (const person of everyone) {
    await until(
      async () => (await person.room.people.getBanned()).has(dani.identity.hex),
      'the ban'
    )
  }
  await until(() => !dani.room.base.writable, 'dani can’t write')
  t.ok(cris.room.base.writable, 'a writer another identity claimed stays')
  await reached(everyone, cris)
  t.is(await roleOf(ana, dani), 'member')
  // someone kept out has no role while they're out
  await ana.room.people.setRole(dani.identity.key, 'moderator')
  t.is(await roleOf(ana, dani), 'member', 'kept out: no role')
  t.alike(
    [...(await ana.room.people.getRoles())].sort(),
    [
      [bruno.identity.hex, 'admin'],
      [cris.identity.hex, 'moderator']
    ].sort()
  )
})

test('should keep roles out of a secure room', async (t) => {
  const owner = crypto.randomBytes(32)
  const view = {
    findOne: (name) =>
      Promise.resolve(name === '@capy/room-settings' ? { capacity: 2 } : { key: owner }),
    get: () => Promise.resolve(null),
    insert: () => Promise.resolve(t.fail('nothing is written'))
  }
  const signer = await newIdentity()
  const data = { key: signer.key, target: crypto.randomBytes(32), role: 'admin', at: 1 }
  data.proof = signer.sign(signable.role('aa', data))
  await roles.applyRole(data, { view }, 'aa')
  t.is(await roles.roleIn(view, crypto.randomBytes(32)), 'member', 'only its owner')
  t.is(await roles.roleIn(view, owner), 'owner')
  // and a room with no owner yet (before 2.3) takes no roles either
  const plain = { findOne: view.get, get: view.get, insert: view.insert }
  await roles.applyRole(data, { view: plain }, 'aa')
})

// Accounts, as main.js builds them -------------------------------------------------------

function replicate(swarm, store) {
  const onconnection = (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  }
  for (const connection of swarm.connections) onconnection(connection)
  swarm.on('connection', onconnection)
}

async function openAccount(t, swarm, { identity }) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  replicate(swarm, store)
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    keysDir: dir + '-keys',
    clearedDir: dir + '-cleared'
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return account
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
  const swarms = await createSwarms(t, 3)
  const ids = [await newIdentity(), await newIdentity(), await newIdentity()]
  const accounts = []
  for (let i = 0; i < 3; i++) accounts.push(await openAccount(t, swarms[i], { identity: ids[i] }))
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
  return { accounts, rooms, ids }
}

const memberOf = async (account, roomId, id) =>
  (await account.members.getMembers(roomId)).find((member) => member.key === id.hex)

test('should hand the view roles, what you may grant, and refuse the rest', async (t) => {
  const { accounts, rooms, ids } = await threeAccounts(t)
  const [ana, bruno, cris] = accounts
  const [roomA, roomB, roomC] = rooms
  const brunoForAna = await memberOf(ana, roomA, ids[1])
  t.is(brunoForAna.role, null)
  t.alike(brunoForAna.grants, ['admin', 'moderator'], 'the owner may make anyone either')
  t.ok(brunoForAna.runs)
  const anaForBruno = await memberOf(bruno, roomB, ids[0])
  t.is(anaForBruno.role, 'owner')
  t.alike(anaForBruno.grants, [], 'nobody changes the owner’s')
  t.absent(anaForBruno.runs)
  t.is((await memberOf(ana, roomA, ids[0])).role, 'owner', 'and the owner sees it')

  await t.exception(bruno.members.setRole(roomB, ids[2].hex, 'moderator'), /owner or an admin/)
  await t.exception(ana.members.setRole(roomA, 'nope', 'admin'), /identity key/)
  await t.exception(ana.members.setRole(roomA, ids[1].hex, 'owner'), /admin, moderator or member/)
  await t.exception(ana.members.setRole(roomA, ids[0].hex, 'admin'), /your own role/)
  const stranger = await newIdentity()
  await t.exception(ana.members.setRole(roomA, stranger.hex, 'admin'), /aren’t in this room/)
  await t.exception(ana.members.setRole('nope', ids[1].hex, 'admin'), /Room not found/)

  const shown = next(bruno, 'members', (id, list) =>
    list.some((m) => m.key === ids[1].hex && m.role === 'admin')
  )
  await ana.members.setRole(roomA, ids[1].hex, 'admin')
  await shown
  t.pass('bruno’s list says he’s an admin')
  t.alike((await memberOf(bruno, roomB, ids[2])).grants, ['moderator'], 'an admin: moderators')
  await t.exception(
    bruno.members.setRole(roomB, ids[2].hex, 'admin'),
    /Only the room’s owner can make/
  )
  await bruno.members.setRole(roomB, ids[2].hex, 'moderator')
  await until(async () => (await memberOf(cris, roomC, ids[2])).role === 'moderator', 'cris')
  t.alike((await memberOf(cris, roomC, ids[1])).grants, [], 'a moderator grants nothing')
  await ana.members.setRole(roomA, ids[2].hex, null) // null takes it back
  await until(async () => (await memberOf(ana, roomA, ids[2])).role === null, 'no role')
  await t.exception(bruno.members.setRole(roomB, ids[0].hex, 'member'), /your own role|owner/)

  // ipc: the view's set-role
  const sent = []
  const handle = createIPCHandler({
    session: { requireAccount: () => ana },
    write: (data) => sent.push(JSON.parse(data))
  })
  await handle(JSON.stringify({ type: 'set-role', roomId: roomA, key: ids[2].hex }))
  await handle(JSON.stringify({ type: 'set-role', roomId: roomA, key: ids[2].hex, role: 'boss' }))
  t.is(sent.length, 1)
  t.is(sent[0].type, 'error')
  t.is(sent[0].request, 'set-role')
})

test('should let an admin run the call for everyone but the owner and the admins', async (t) => {
  const { accounts, rooms, ids } = await threeAccounts(t)
  const [ana, bruno, cris] = accounts
  const [roomA, roomB, roomC] = rooms
  await ana.members.setRole(roomA, ids[1].hex, 'admin')
  for (let i = 0; i < 3; i++) {
    await until(async () => (await memberOf(accounts[i], rooms[i], ids[1])).role === 'admin', 'r')
  }
  for (let i = 0; i < 3; i++) accounts[i].calls.joinCall(rooms[i])
  for (let i = 0; i < 3; i++) {
    await until(() => accounts[i].calls.getCall(rooms[i]).length === 3, 'everyone in the call')
  }
  // an admin controls a member; cris obeys
  const muted = next(cris, 'call-control', (id) => id === roomC)
  t.is(await bruno.calls.controlCall(roomB, ids[2].hex, 'mute'), 1)
  t.alike((await muted)[1], { by: ids[1].hex, action: 'mute' })
  // not the owner, even sent by hand, and not as a moderator
  await t.exception(
    bruno.calls.controlCall(roomB, ids[0].hex, 'mute'),
    /owner can do that to an admin/
  )
  await t.exception(cris.calls.controlCall(roomC, ids[1].hex, 'mute'), /owner or an admin/)
  await t.exception(cris.calls.endCall(roomC), /owner or an admin/)
  const obeyed = []
  ana.on('call-control', (...args) => obeyed.push(args))
  bruno._live.get(roomB).presence.messages.sendControl(ids[0].hex, 'remove')
  await sleep(200)
  t.alike(obeyed, [], 'the owner doesn’t obey an admin')
  t.is(ana.calls.getCall(roomA).length, 3)
  // Nor does anyone take the owner out of the call on an admin's signed removal…
  bruno._live.get(roomB).presence.removals.removeFromCall(ids[0].hex)
  await sleep(200)
  t.absent(
    cris._live.get(roomC).presence.removals.isOut(ids[0].hex),
    'cris keeps the owner in the call'
  )
  t.absent(ana._live.get(roomA).presence.removals.isOut(ids[0].hex))
  // …while an admin takes a member out of it for everyone in it, the owner included
  const out = next(cris, 'call-control', (id, { action }) => id === roomC && action === 'remove')
  await bruno.calls.controlCall(roomB, ids[2].hex, 'remove')
  await out
  await until(
    () => ana._live.get(roomA).presence.removals.isOut(ids[2].hex),
    'ana holds the removal'
  )
  t.absent(ana._live.get(roomA).presence.call.has(ids[2].hex), 'cris is out on ana’s device')
  t.exception(() => cris.calls.joinCall(roomC), /taken out of this call/)

  // an admin ends the call for everyone, the owner included
  const ended = next(ana, 'call-ended', (id) => id === roomA)
  await bruno.calls.endCall(roomB)
  t.is((await ended)[1], ids[1].hex)
  await until(() => cris.calls.getCall(roomC).every((person) => !person.me), 'cris left')
})

test('should give a secure room no roles, and nobody without an identity any', async (t) => {
  const [swarm, other] = await createSwarms(t, 2)
  const dir = await t.tmp()
  const store = new Corestore(dir)
  const account = new Account(store.namespace('account'), swarm, {
    identity: await newIdentity(),
    secureDir: path.join(dir, 'secure-rooms')
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  const roomId = await account.roomList.addRoom('Cabinet', { at: 1 }, { secure: true })
  const someone = await newIdentity()
  await t.exception(account.members.setRole(roomId, someone.hex, 'moderator'), /only its owner/)
  t.absent(await account.roomOpen._room(roomId).people.mayBan(someone.key), 'nor bans there')

  const anonymous = await openAccount(t, other, { identity: null })
  const open = await anonymous.roomList.addRoom('Open', { at: 1 })
  await t.exception(anonymous.members.setRole(open, someone.hex, 'moderator'), /need an identity/)
  t.absent(await anonymous.roomOpen._room(open).people.mayBan(someone.key))
})
