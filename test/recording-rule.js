// Who may record a room's calls: a signed record of its owner or an admin, checked in apply
// on every peer as Ask to join is (never in a secure room, the newest that counted wins, a line in
// the history); 'everyone' until one is set. Then, from the accounts as main.js builds them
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

async function openRoom(t, swarm, { invite, identity }) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  })
  const keys = new KeyStore(dir + '-keys.json')
  const room = new Room(store, swarm, { invite, identity, name: 'Team', keys })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  linkKeys(t, room)
  return { room, store }
}

// The first created the room (and owns it), the others joined
async function people(t, count) {
  const swarms = await createSwarms(t, count)
  const all = []
  for (let i = 0; i < count; i++) {
    const identity = await newIdentity()
    const invite = i === 0 ? null : await all[0].room.getInvite()
    const person = await openRoom(t, swarms[i], { invite, identity })
    if (i === 0) {
      await person.room.people.setOwner()
      await person.room.details.addRoomInfo()
    }
    all.push({ ...person, identity })
  }
  return all
}

// A set-recording-rule record signed by `signer`, as a modified app may write one
function ruleRecord(room, signer, fields, { key = signer.key, roomKey = room.hex } = {}) {
  const data = { at: Date.now(), ...fields, key }
  data.proof = signer.sign(signable.recordingRule(roomKey, data))
  return Dispatch.encode('@capy/set-recording-rule', data)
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
  (await person.room.messages.getMessages()).filter((message) => message.info.ruled !== undefined)

async function ruled(everyone, who) {
  for (const person of everyone) {
    await until(
      async () => (await person.room.details.getRecordingRule()) === who,
      'the rule ' + who
    )
  }
}

async function roleEverywhere(everyone, who, role) {
  for (const person of everyone) {
    await until(async () => (await person.room.people.roleOf(who.identity.key)) === role, role)
  }
}

test('should check the rule’s shape, and who may record under it', (t) => {
  const key = crypto.randomBytes(32)
  const proof = crypto.randomBytes(64)
  for (const who of ['everyone', 'admins', 'owner']) {
    t.ok(record.recordingRule({ key, who, at: 1, proof }))
  }
  t.absent(record.recordingRule({ key, who: 'nobody', at: 1, proof }), 'not a rule')
  t.absent(record.recordingRule({ key: crypto.randomBytes(31), who: 'owner', at: 1, proof }))
  t.absent(record.recordingRule({ key, who: 'owner', at: MAX_AT + 1, proof }))
  t.absent(record.recordingRule({ key, who: 'owner', at: 1, proof: crypto.randomBytes(5000) }))
  t.is(signable.recordingRule('aa', { who: 'admins', at: 5 }), 'capy/recording-rule\naa\nadmins\n5')
  t.ok(roles.may.ruleRecording('owner'))
  t.ok(roles.may.ruleRecording('admin'))
  t.absent(roles.may.ruleRecording('moderator'))
  t.absent(roles.may.ruleRecording('member'))
  const table = ['owner', 'admin', 'moderator', 'member'].map((role) =>
    ['everyone', 'admins', 'owner'].map((who) => roles.mayRecord(who, role))
  )
  t.alike(table, [
    [true, true, true],
    [true, true, false],
    [true, false, false],
    [true, false, false]
  ])
})

test('should change the rule only as the owner or an admin, the newest winning', async (t) => {
  const everyone = await people(t, 3)
  const [ana, bruno, cris] = everyone
  await ana.room.people.setRole(bruno.identity.key, 'admin')
  await roleEverywhere(everyone, bruno, 'admin')
  t.is(await cris.room.details.getRecordingRule(), 'everyone', 'everyone, until it is set')

  await ana.room.details.setRecordingRule('admins')
  await ruled(everyone, 'admins')
  for (const person of everyone) {
    const [line] = await lines(person)
    t.is(line.info.ruled, ana.identity.hex, 'the line names who changed it')
    t.is(line.info.who, 'admins')
    t.is(line.proof, null, 'a line only apply writes')
  }
  const first = await ana.room.base.view.find('@capy/recording-rules', {}).toArray()
  await bruno.room.details.setRecordingRule('owner')
  await ruled(everyone, 'owner')

  // What doesn't count: a member's, a forged one, one for another room, a bad signature, a line
  // from a modified app, the same rule again, an older one and a replay of the first
  await cris.room.details.setRecordingRule('everyone')
  const fake = await addLegacyMessage(cris.room, '', {
    at: Date.now(),
    ruled: cris.identity.hex,
    who: 'everyone'
  })
  await append(cris, [
    ruleRecord(cris.room, cris.identity, { who: 'everyone' }, { key: ana.identity.key }),
    ruleRecord(cris.room, ana.identity, { who: 'everyone' }, { roomKey: 'ff'.repeat(32) }),
    Dispatch.encode('@capy/set-recording-rule', {
      key: ana.identity.key,
      who: 'everyone',
      at: Date.now(),
      proof: crypto.randomBytes(64)
    })
  ])
  const newest = (await ana.room.base.view.find('@capy/recording-rules', {}).toArray()).pop()
  await append(ana, [
    ruleRecord(ana.room, ana.identity, { who: 'owner', at: newest.at + 1 }),
    ruleRecord(ana.room, ana.identity, { who: 'everyone', at: newest.at - 1 }),
    Dispatch.encode('@capy/set-recording-rule', first[0])
  ])
  for (const writer of [cris, ana]) await reached(everyone, writer)
  for (const person of everyone) {
    t.is(await person.room.details.getRecordingRule(), 'owner', 'still the owner only')
    t.alike(
      (await lines(person)).map((line) => [line.info.ruled, line.info.who]),
      [
        [ana.identity.hex, 'admins'],
        [bruno.identity.hex, 'owner']
      ]
    )
    t.is(await person.room.getMessage(fake), null, 'no line from a modified app')
    t.is((await person.room.base.view.find('@capy/recording-rules', {}).toArray()).length, 1)
  }

  // an admin who signs a time far ahead can't freeze it
  await append(bruno, [ruleRecord(bruno.room, bruno.identity, { who: 'admins', at: MAX_AT })])
  await ruled(everyone, 'admins')
  await ana.room.details.setRecordingRule('everyone')
  await ruled(everyone, 'everyone')
})

// Accounts, as main.js builds them -------------------------------------------------------

async function openAccount(t, swarm, identity, { secureDir = null } = {}) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  const onconnection = (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  }
  for (const connection of swarm.connections) onconnection(connection)
  swarm.on('connection', onconnection)
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    secureDir,
    keysDir: dir + '-keys',
    clearedDir: dir + '-cleared',
    recordingsDir: dir + '-recordings'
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

test('should say who may record, and refuse who may not', { timeout: 120000 }, async (t) => {
  const swarms = await createSwarms(t, 3)
  const ids = [await newIdentity(), await newIdentity(), await newIdentity()]
  const names = ['ana', 'bruno', 'cris']
  const accounts = []
  for (let i = 0; i < 3; i++) {
    accounts.push(await openAccount(t, swarms[i], ids[i]))
    await accounts[i].roomList.setProfile({ name: names[i], look: i, status: '' })
  }
  const [ana, bruno, cris] = accounts
  const roomA = await ana.roomList.addRoom('Team', { at: 1 })
  const invite = (await ana.roomList.getRooms())[0].invite
  const roomB = await bruno.roomList.joinRoom(invite)
  const roomC = await cris.roomList.joinRoom(invite)
  await until(() => cris._live.get(roomC).owner === ids[0].hex, 'the owner')
  await until(async () => (await ana.members.getMembers(roomA)).length === 3, 'the members')
  await ana.members.setRole(roomA, ids[1].hex, 'admin')
  await until(
    async () => (await cris.roomSettings.getRecordingRule(roomC)).mayChange === false,
    'roles'
  )
  await until(
    async () => (await bruno.roomSettings.getRecordingRule(roomB)).mayChange,
    'bruno, an admin'
  )

  t.alike(await ana.roomSettings.getRecordingRule(roomA), {
    who: 'everyone',
    mayRecord: true,
    mayChange: true
  })
  t.alike(await cris.roomSettings.getRecordingRule(roomC), {
    who: 'everyone',
    mayRecord: true,
    mayChange: false
  })
  await t.exception(
    cris.roomSettings.setRecordingRule(roomC, 'owner'),
    /Only the room's owner or an admin/
  )
  await t.exception(
    ana.roomSettings.setRecordingRule(roomA, 'nobody'),
    /who must be everyone, admins or owner/
  )

  // an admin changes it: every member's window hears it, unasked
  const heard = next(cris, 'recording-rule', (roomId, rule) => rule.who === 'admins')
  t.alike(await bruno.roomSettings.setRecordingRule(roomB, 'admins'), {
    who: 'admins',
    mayRecord: true,
    mayChange: true
  })
  const [roomId, rule] = await heard
  t.is(roomId, roomC)
  t.alike(rule, { who: 'admins', mayRecord: false, mayChange: false })
  const line = (await cris.messages.getOlder(roomC, 'z')).find((message) => message.recordingRule)
  t.is(line.recordingRule, 'admins')
  t.is(line.from, ids[1].hex)

  cris.calls.joinCall(roomC)
  await t.exception(cris.roomSettings.startRecording(roomC, 'x'), /rule doesn't let you record/)
  bruno.calls.joinCall(roomB)
  const recording = await bruno.roomSettings.startRecording(roomB, 'mine')
  await bruno.roomSettings.endRecording(roomB, recording.id)

  // ipc: what the window asks, and what it is told
  const sent = []
  const handle = (account) =>
    createIPCHandler({
      session: { requireAccount: () => account },
      write: (data) => sent.push(JSON.parse(data))
    })
  await handle(cris)(JSON.stringify({ type: 'get-recording-rule', roomId: roomC }))
  t.alike(sent.pop(), {
    type: 'recording-rule',
    roomId: roomC,
    who: 'admins',
    mayRecord: false,
    mayChange: false
  })
  await handle(ana)(JSON.stringify({ type: 'set-recording-rule', roomId: roomA, who: 'owner' }))
  t.alike(sent.pop(), {
    type: 'recording-rule',
    roomId: roomA,
    who: 'owner',
    mayRecord: true,
    mayChange: true
  })
  await handle(cris)(JSON.stringify({ type: 'set-recording-rule', roomId: roomC, who: 'owner' }))
  t.is(sent.pop().message, "Only the room's owner or an admin can do that")
  await handle(cris)(JSON.stringify({ type: 'recording-start', roomId: roomC, name: 'x' }))
  t.is(sent.pop().message, "The room's rule doesn't let you record its calls")
})

test('should never record a secure room', { timeout: 120000 }, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const ana = await newIdentity()
  const a = await openAccount(t, swarmA, ana, { secureDir: path.join(await t.tmp(), 'secure') })
  const b = await openAccount(t, swarmB, await newIdentity(), {
    secureDir: path.join(await t.tmp(), 'secure')
  })
  await a.roomList.setProfile({ name: 'ana', look: 0, status: '' })
  await b.roomList.setProfile({ name: 'bruno', look: 1, status: '' })
  const roomId = await a.roomList.addRoom('Cabinet', { at: 1 }, { secure: true })
  const invite = (await a.roomList.getRooms()).find((room) => room.id === roomId).invite
  const bId = await b.roomList.joinRoom(invite)
  await until(() => a._live.get(roomId).presence.online.size === 1, 'they meet')
  t.alike(await a.roomSettings.getRecordingRule(roomId), {
    who: null,
    mayRecord: false,
    mayChange: false
  })
  await t.exception(
    a.roomSettings.setRecordingRule(roomId, 'owner'),
    /A secure room is never recorded/
  )
  a.calls.joinCall(roomId)
  b.calls.joinCall(bId)
  await t.exception(a.roomSettings.startRecording(roomId, 'x'), /A secure room is never recorded/)
})
