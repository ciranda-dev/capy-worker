// Ask to join: the room's owner or an admin turns it on or off for the room's calls with a
// signed record checked in apply on every peer (never in a secure room); the newest change that
// counted is the switch, and the history says who turned it on or off. Then, from the accounts as
// main.js builds them: someone who isn't an owner or an admin asks, and is let in or not. Peers
// here may run a modified app and append what an honest one never would
const RoomInfo = require('../workers/lib/room-info')
const test = require('brittle')
const path = require('path')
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

// A room and the people in it: the first created it (and owns it), the others joined
async function people(t, count) {
  const swarms = await createSwarms(t, count)
  const all = []
  for (let i = 0; i < count; i++) {
    const identity = await newIdentity()
    const invite = i === 0 ? null : await all[0].room.getInvite()
    const person = await openRoom(t, swarms[i], { invite, identity, name: 'Team' })
    if (i === 0) {
      await person.room.people.setOwner()
      await person.room.details.addRoomInfo()
    }
    all.push({ ...person, identity, swarm: swarms[i] })
  }
  return all
}

// A set-ask-to-join record signed by `signer`, as a modified app may write one
function switchRecord(room, signer, fields, { key = signer.key, roomKey = room.hex } = {}) {
  const data = { at: Date.now(), ...fields, key }
  data.proof = signer.sign(signable.askToJoin(roomKey, data))
  return Dispatch.encode('@capy/set-ask-to-join', data)
}

async function append(person, blocks) {
  await person.room.base.append(blocks)
  await person.room.base.update()
}

async function reached(everyone, person) {
  const id = await person.room.messages.addMessage('marker', { at: Date.now() })
  for (const other of everyone) {
    await until(async () => !!(await other.room.getMessage(id)), 'the marker')
  }
}

const lines = async (person) =>
  (await person.room.messages.getMessages()).filter((message) => message.info.asking !== undefined)

async function switched(everyone, on) {
  for (const person of everyone) {
    await until(async () => (await person.room.details.getAskToJoin()) === on, 'the switch ' + on)
  }
}

async function roleEverywhere(everyone, who, role) {
  for (const person of everyone) {
    await until(async () => (await person.room.people.roleOf(who.identity.key)) === role, role)
  }
}

test('should check the shape of the switch and who may turn it', async (t) => {
  const key = crypto.randomBytes(32)
  const proof = crypto.randomBytes(64)
  t.ok(record.askToJoin({ key, on: true, at: 1, proof }))
  t.ok(record.askToJoin({ key, on: false, at: 1, proof }))
  t.absent(record.askToJoin({ key, on: 'yes', at: 1, proof }), 'not a flag')
  t.absent(record.askToJoin({ key: crypto.randomBytes(31), on: true, at: 1, proof }))
  t.absent(record.askToJoin({ key, on: true, at: MAX_AT + 1, proof }), 'a time out of bounds')
  t.absent(record.askToJoin({ key, on: true, at: 1, proof: crypto.randomBytes(5000) }))
  t.is(signable.askToJoin('aa', { on: true, at: 5 }), 'capy/ask-to-join\naa\ntrue\n5')
  t.ok(roles.may.admit('owner'))
  t.ok(roles.may.admit('admin'))
  t.absent(roles.may.admit('moderator'))
  t.absent(roles.may.admit('member'))
  t.absent(
    await RoomInfo.prototype.mayAdmit.call({ room: { identity: null } }),
    'nobody without an identity'
  )
  t.absent(
    await RoomInfo.prototype.mayAdmit.call({ room: { identity: {}, secure: true } }),
    'nor in a secure room'
  )
})

test('should turn Ask to join on and off only as the owner or an admin, the newest winning', async (t) => {
  const everyone = await people(t, 4)
  const [ana, bruno, cris, dani] = everyone
  await ana.room.people.setRole(bruno.identity.key, 'admin')
  await roleEverywhere(everyone, bruno, 'admin')
  await ana.room.people.setRole(cris.identity.key, 'moderator')
  await roleEverywhere(everyone, cris, 'moderator')
  t.ok(await ana.room.details.mayAdmit())
  t.ok(await bruno.room.details.mayAdmit())
  t.absent(await cris.room.details.mayAdmit())
  t.absent(await dani.room.details.mayAdmit())
  t.absent(await ana.room.details.getAskToJoin(), 'off at first')

  // The owner turns it on: every device says so, and its history has a line apply wrote
  await ana.room.details.setAskToJoin(true)
  await switched(everyone, true)
  for (const person of everyone) {
    const [line] = await lines(person)
    t.is(line.info.asking, ana.identity.hex, 'the line names who turned it on')
    t.is(line.info.on, true)
    t.is(line.proof, null, 'a line only apply writes')
  }
  const first = await ana.room.base.view.find('@capy/asks-to-join', {}).toArray()

  // An admin turns it off
  await bruno.room.details.setAskToJoin(false)
  await switched(everyone, false)

  // What doesn't count: a moderator's and a member's, a forged one, one for another room, an
  // unsigned one, a line from a modified app, and the owner's that changes nothing, is older or
  // replays the first
  await cris.room.details.setAskToJoin(true)
  await dani.room.details.setAskToJoin(true)
  const fake = await addLegacyMessage(dani.room, '', {
    at: Date.now(),
    asking: dani.identity.hex,
    on: true
  })
  await append(dani, [
    switchRecord(dani.room, dani.identity, { on: true }, { key: ana.identity.key }),
    switchRecord(dani.room, ana.identity, { on: true }, { roomKey: 'ff'.repeat(32) }),
    Dispatch.encode('@capy/set-ask-to-join', {
      key: ana.identity.key,
      on: true,
      at: Date.now(),
      proof: crypto.randomBytes(64)
    })
  ])
  const newest = (await ana.room.base.view.find('@capy/asks-to-join', {}).toArray()).pop()
  await append(ana, [
    switchRecord(ana.room, ana.identity, { on: false, at: newest.at + 1 }),
    switchRecord(ana.room, ana.identity, { on: true, at: newest.at - 1 }),
    Dispatch.encode('@capy/set-ask-to-join', first[0])
  ])
  for (const writer of [cris, dani, ana]) await reached(everyone, writer)
  for (const person of everyone) {
    t.absent(await person.room.details.getAskToJoin(), 'still off')
    t.alike(
      (await lines(person)).map((line) => [line.info.asking, line.info.on]),
      [
        [ana.identity.hex, true],
        [bruno.identity.hex, false]
      ],
      'a line for each change that counted'
    )
    t.is(await person.room.getMessage(fake), null, 'no line from a modified app')
    t.is((await person.room.base.view.find('@capy/asks-to-join', {}).toArray()).length, 1)
  }

  // An admin who signs a time far ahead can't freeze it: the next change comes after it
  await append(bruno, [switchRecord(bruno.room, bruno.identity, { on: true, at: MAX_AT })])
  await switched(everyone, true)
  await ana.room.details.setAskToJoin(false)
  await switched(everyone, false)
  t.pass('the owner turns it off again')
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

// ana owns the room; bruno, cris and dani joined
async function fourAccounts(t) {
  const swarms = await createSwarms(t, 5)
  const ids = []
  for (let i = 0; i < 4; i++) ids.push(await newIdentity())
  const opened = []
  for (let i = 0; i < 4; i++) opened.push(await openAccount(t, swarms[i], { identity: ids[i] }))
  const accounts = opened.map((one) => one.account)
  const names = ['ana', 'bruno', 'cris', 'dani']
  for (let i = 0; i < 4; i++) {
    await accounts[i].roomList.setProfile({ name: names[i], look: i, status: '' })
  }
  const roomA = await accounts[0].roomList.addRoom('Team', { at: 1 })
  const invite = (await accounts[0].roomList.getRooms())[0].invite
  const rooms = [roomA]
  for (let i = 1; i < 4; i++) rooms.push(await accounts[i].roomList.joinRoom(invite))
  for (let i = 0; i < 4; i++) {
    await until(
      async () => (await accounts[i].members.getMembers(rooms[i])).length === 4,
      'members'
    )
    await until(() => accounts[i]._live.get(rooms[i]).owner === ids[0].hex, 'the owner')
  }
  // everyone online to everyone
  for (let i = 0; i < 4; i++) {
    await until(() => accounts[i]._live.get(rooms[i]).presence.online.size === 3, 'online')
  }
  return { accounts, rooms, ids, opened, spare: swarms[4] }
}

const listed = async (account, roomId) =>
  (await account.roomList.getRooms()).find((room) => room.id === roomId)

test('should let people into a room’s calls from the owner’s and admins’ apps', async (t) => {
  const { accounts, rooms, ids, spare } = await fourAccounts(t)
  const [ana, bruno, cris, dani] = accounts
  const [roomA, roomB, roomC, roomD] = rooms
  const [idA, idB, idC, idD] = ids

  await t.exception(ana.roomSettings.setAskToJoin(roomA, 'yes'), /on must be true or false/)
  await t.exception(ana.roomSettings.setAskToJoin('nope', true), /Room not found/)
  await t.exception(
    bruno.roomSettings.setAskToJoin(roomB, true),
    /Only the room's owner or an admin/
  )
  await ana.roomSettings.setAskToJoin(roomA, false) // off already: nothing to write
  t.alike(await ana.roomOpen._room(roomA).base.view.find('@capy/asks-to-join', {}).toArray(), [])

  // ana and cris are in a call when ana turns it on: cris is let in first, and keeps her seat
  ana.calls.joinCall(roomA, null, true)
  cris.calls.joinCall(roomC, null, true)
  await until(() => ana._live.get(roomA).presence.call.has(idC.hex), 'cris in ana’s call')
  // someone in the call ana's device has no link to, whom the others seat: let in too
  const away = 'ab'.repeat(32)
  Object.defineProperty(ana._live.get(roomA).presence, 'unlinked', {
    configurable: true,
    get: () => new Set([away])
  })
  await ana.roomSettings.setAskToJoin(roomA, true)
  delete ana._live.get(roomA).presence.unlinked
  t.ok(
    ana._live.get(roomA).presence.joinAsks.letIn(away, ana._live.get(roomA).call.id),
    'unlinked: let in'
  )
  t.ok((await listed(ana, roomA)).askToJoin, 'her list says so at once')
  for (const [account, roomId] of [
    [bruno, roomB],
    [cris, roomC],
    [dani, roomD]
  ]) {
    await until(async () => (await listed(account, roomId)).askToJoin === true, 'on, everywhere')
    const line = (await account.messages.getOlder(roomId, 'z')).find((message) => message.asking)
    t.is(line.asking, 'on')
    t.is(line.from, idA.hex, 'by ana')
    t.absent(line.mine)
  }
  t.ok((await ana.messages.getOlder(roomA, 'z')).find((message) => message.asking).mine, 'hers')
  await sleep(300)
  t.ok(ana._live.get(roomA).presence.call.has(idC.hex), 'cris keeps her seat')

  // bruno can't join before he asks; his ask reaches ana, who sees it and says so
  t.exception(() => bruno.calls.joinCall(roomB, null, true), /Ask to join first/)
  const asked = next(ana, 'call-asks', (roomId, asks) => asks.some((one) => one.key === idB.hex))
  const heard = next(bruno, 'call-ask', (roomId, ask) => ask.heard)
  const quiet = []
  cris.on('call-asks', (roomId, asks) => quiet.push(asks))
  bruno.roomSettings.askToJoin(roomB)
  const [, asks] = await asked
  t.is(asks[0].call, ana._live.get(roomA).call.id)
  t.ok(asks[0].ms >= 0)
  const [, ask] = await heard
  t.is(ask.asking, ana._live.get(roomA).call.id)
  t.is(ask.answer, null)
  t.ok(
    quiet.every((list) => list.length === 0),
    'cris, no host, is told of no ask'
  )

  // ana lets him in: his window joins, on every device
  const admitted = next(bruno, 'call-ask', (roomId, ask) => ask.answer === 'admit')
  t.ok((await ana.roomSettings.answerAsks(roomA, [idB.hex], true)) >= 1)
  await admitted
  // a window that forgot it asks again: the worker says at once that he was let in
  const again = next(bruno, 'call-ask', (roomId, ask) => ask.answer === 'admit')
  bruno.roomSettings.askToJoin(roomB)
  await again
  t.pass('let in, at once')
  bruno.calls.joinCall(roomB, null, true)
  await until(() => cris._live.get(roomC).presence.call.has(idB.hex), 'bruno in the call')

  // dani asks and ana doesn't let her in: dani asks again only after a minute
  const denied = next(dani, 'call-ask', (roomId, ask) => ask.answer === 'deny')
  dani.roomSettings.askToJoin(roomD)
  await until(() => ana._live.get(roomA).presence.asks.has(idD.hex), 'dani asks')
  await ana.roomSettings.answerAsks(roomA, [idD.hex], false)
  const [, no] = await denied
  t.is(no.asking, null, 'her ask is over')
  t.exception(() => dani.roomSettings.askToJoin(roomD), /You can ask again in a minute/)
  dani._live.get(roomD).deniedAt -= 60 * 1000
  dani.roomSettings.askToJoin(roomD)
  t.is(dani._live.get(roomD).presence.asking, ana._live.get(roomA).call.id, 'asks again')
  dani.roomSettings.cancelAsk(roomD)
  t.is(dani._live.get(roomD).presence.asking, null, 'withdrawn')

  // A phone's app (no Ask to join) joins as it always did: nobody seats it, and ana's card lists
  // it as waiting, to let in or not
  const waits = next(ana, 'call-asks', (roomId, asks) =>
    asks.some((one) => one.key === idD.hex && one.older)
  )
  ana._live.get(roomA).presence.denyFor = 0 // (dani's denial a moment ago holds no more)
  dani.calls.joinCall(roomD)
  await waits
  t.absent(ana._live.get(roomA).presence.call.has(idD.hex), 'no seat for it')
  await ana.roomSettings.answerAsks(roomA, [idD.hex], true)
  await until(() => ana._live.get(roomA).presence.call.has(idD.hex), 'let in, it has one')

  // What answering refuses
  await t.exception(
    bruno.roomSettings.answerAsks(roomB, [idD.hex], true),
    /Only the room's owner or an admin/
  )
  await t.exception(ana.roomSettings.answerAsks(roomA, ['D'], true), /keys must be identity keys/)
  await t.exception(ana.roomSettings.answerAsks(roomA, 'all', true), /keys must be identity keys/)
  t.is(await ana.roomSettings.answerAsks(roomA, [idA.hex], true), 0, 'nobody lets themselves in')
  bruno.roomSettings.askToJoin(roomB) // in the call: nothing to ask
  t.is(bruno._live.get(roomB).presence.asking, null, 'nothing to ask in a call he is in')
  for (const account of accounts) await account.calls.leaveCall(rooms[accounts.indexOf(account)])
  await until(() => ana.callState._callIdOf(ana._live.get(roomA)) === null, 'the call is over')
  await t.exception(ana.roomSettings.answerAsks(roomA, [idD.hex], true), /Nobody is in the call/)

  // ipc: the view's messages, and what they answer
  const sent = []
  const fromBruno = createIPCHandler({
    session: { requireAccount: () => bruno },
    write: (data) => sent.push(JSON.parse(data))
  })
  await fromBruno(JSON.stringify({ type: 'set-ask-to-join', roomId: roomB, on: false }))
  t.is(sent[0].request, 'set-ask-to-join')
  t.is(sent[0].message, "Only the room's owner or an admin can do that")
  await fromBruno(JSON.stringify({ type: 'ask-to-join', roomId: roomB }))
  t.is(bruno._live.get(roomB).presence.asking, 'new', 'an ask to start a call')
  await fromBruno(JSON.stringify({ type: 'cancel-ask', roomId: roomB }))
  t.is(bruno._live.get(roomB).presence.asking, null)
  await fromBruno(JSON.stringify({ type: 'answer-asks', roomId: roomB, keys: [], admit: true }))
  t.is(sent[1].message, "Only the room's owner or an admin can do that")
  await fromBruno(JSON.stringify({ type: 'join-call', roomId: roomB, askToJoin: true }))
  t.ok(/Ask to join first/.test(sent[2].message))
  const fromAna = createIPCHandler({
    session: { requireAccount: () => ana },
    write: (data) => sent.push(JSON.parse(data))
  })
  await fromAna(JSON.stringify({ type: 'set-ask-to-join', roomId: roomA, on: false }))
  t.is(sent.length, 3, 'turned off, with nothing to answer')
  await until(async () => (await listed(bruno, roomB)).askToJoin === false, 'off for bruno')

  const answering = createIPCHandler({
    session: { requireAccount: () => ({ roomSettings: { answerAsks: async () => 0 } }) },
    write: (data) => sent.push(JSON.parse(data))
  })
  const before = sent.length
  await answering(JSON.stringify({ type: 'answer-asks', roomId: roomA, keys: [], admit: false }))
  t.is(sent.length, before, 'answered, with nothing to say')

  // A window that opens again holds no lobby: an ask is withdrawn
  bruno.roomSettings.askToJoin(roomB)
  bruno.refresher.resend()
  t.is(bruno._live.get(roomB).presence.asking, null)

  // No identity, no ask
  const anonymous = await openAccount(t, spare, { identity: null })
  const open = await anonymous.account.roomList.addRoom('Open', { at: 1 })
  await t.exception(anonymous.account.roomSettings.setAskToJoin(open, true), /needs an identity/)
  t.exception(() => anonymous.account.roomSettings.askToJoin(open), /Calls need an identity/)
  await t.exception(
    anonymous.account.roomSettings.answerAsks(open, [], true),
    /Only the room's owner/
  )
})

test(
  'should ask nothing in a secure room, nor when kept out or taken out',
  { timeout: 120000 },
  async (t) => {
    const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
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
    await t.exception(
      a.account.roomSettings.setAskToJoin(roomId, true),
      /A secure room has no Ask to join/
    )
    t.exception(() => b.account.roomSettings.askToJoin(bId), /A secure room has no Ask to join/)
    await t.exception(
      a.account.roomSettings.answerAsks(roomId, [], true),
      /A secure room has no Ask to join/
    )
    t.absent((await listed(a.account, roomId)).askToJoin, 'never on')

    // An open room: someone kept out asks nothing, someone taken out of the call neither
    const c = await openAccount(t, swarmC, { identity: await newIdentity() })
    await c.account.roomList.setProfile({ name: 'cris', look: 2, status: '' })
    const open = await a.account.roomList.addRoom('Open', { at: 1 })
    const openInvite = (await listed(a.account, open)).invite
    const bOpen = await b.account.roomList.joinRoom(openInvite)
    const cOpen = await c.account.roomList.joinRoom(openInvite)
    await until(async () => (await a.account.members.getMembers(open)).length === 3, 'members')
    await until(() => b.account._live.get(bOpen).owner === ana.hex, 'bruno knows the owner')
    await a.account.roomSettings.setAskToJoin(open, true)
    a.account.calls.joinCall(open, null, true)
    await until(async () => (await listed(b.account, bOpen)).askToJoin, 'on for bruno')
    b.account.roomSettings.askToJoin(bOpen)
    await until(() => a.account._live.get(open).presence.asks.has(bruno.hex), 'bruno asks')
    await a.account.roomSettings.answerAsks(open, [bruno.hex], true)
    await until(() => {
      const call = a.account._live.get(open).presence
      return b.account._live.get(bOpen).presence.joinAsks.letIn(bruno.hex, call.callId)
    }, 'let in')
    b.account.calls.joinCall(bOpen, null, true)
    await until(() => a.account._live.get(open).presence.call.has(bruno.hex), 'bruno in')
    await a.account.calls.controlCall(open, bruno.hex, 'remove')
    await until(() => !b.account._live.get(bOpen).call, 'bruno taken out')
    t.exception(() => b.account.roomSettings.askToJoin(bOpen), /taken out of this call/)
    await a.account.members.setBanned(open, c.account.me, true)
    await until(() => c.account._live.get(cOpen).banned.has(c.account.me), 'cris kept out')
    t.exception(() => c.account.roomSettings.askToJoin(cOpen), /./)
  }
)
