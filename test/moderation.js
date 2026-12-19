const test = require('brittle')
const b4a = require('b4a')
const z32 = require('z32')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const BlindPairing = require('blind-pairing')
const Room = require('../workers/lib/room')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { record } = require('../workers/lib/checks')
const { addLegacyMessage, until } = require('./helpers')
const { noop, openRoom, people, append, reached } = require('./helpers/moderation')

function muteRecord(room, signer, fields, { key = signer.key, roomKey = room.hex } = {}) {
  const data = { at: Date.now(), ...fields, key }
  data.proof = signer.sign(signable.mute(roomKey, data))
  return Dispatch.encode('@capy/set-mute', data)
}

function leaveRecord(room, signer, { key = signer.key, roomKey = room.hex, at = Date.now() } = {}) {
  const data = { at, key }
  data.proof = signer.sign(signable.departure(roomKey, data))
  return data
}

const mutedIn = async (person, who) => (await person.room.people.getMuted()).has(who.identity.hex)

const goneFrom = async (person, who) =>
  (await person.room.people.getDepartures()).has(who.identity.hex)

async function signedBy(room, identity, text) {
  const id = String(Date.now()).padStart(15, '0') + '-' + b4a.toString(crypto.randomBytes(4), 'hex')
  const proof = identity.sign(signable.message(room.hex, id, text))
  await room.base.append(
    Dispatch.encode('@capy/add-message', { id, text, info: { at: Date.now() }, proof })
  )
  return id
}

test('should check the shape of mutes, leaves and forgotten rooms', (t) => {
  const key = crypto.randomBytes(32)
  const target = crypto.randomBytes(32)
  const proof = crypto.randomBytes(64)
  t.ok(record.mute({ key, target, at: 1 }))
  t.absent(record.mute({ key, target: key, at: 1 }), 'nobody mutes themselves')
  t.absent(record.mute({ key: crypto.randomBytes(31), target, at: 1 }))
  t.absent(record.mute({ key, target: crypto.randomBytes(31), at: 1 }))
  t.absent(record.mute({ key, target, at: -1 }))
  t.ok(record.departure({ key, at: 1, proof }))
  t.absent(record.departure({ key: crypto.randomBytes(31), at: 1, proof }))
  t.absent(record.departure({ key, at: 1.5, proof }))
  t.absent(record.departure({ key, at: 1, proof: crypto.randomBytes(5000) }))
  t.ok(record.forgottenRoom({ id: 'a'.repeat(32), at: 1 }))
  t.absent(record.forgottenRoom({ id: 7, at: 1 }))
  t.absent(record.forgottenRoom({ id: 'a'.repeat(65), at: 1 }))
  t.absent(record.forgottenRoom({ id: 'a', at: -1 }))
})

test('should mute only as the room allows, and skip what someone muted posts', async (t) => {
  const { all: everyone, spare, invite } = await people(t, 4, 1)
  const [ana, bruno, cris, dani] = everyone
  await ana.room.people.setRole(bruno.identity.key, 'admin')
  await until(
    async () => (await bruno.room.people.roleOf(bruno.identity.key)) === 'admin',
    'the admin'
  )
  const before = await dani.room.messages.addMessage('before the mute', { at: Date.now() })
  await dani.room.messages.setReaction(before, '👍', true)
  for (const person of everyone) {
    await until(
      async () => (await person.room.messages.getReactions()).length === 1,
      'dani’s reaction'
    )
  }
  const eve = await openRoom(t, spare[0], { invite, identity: null })
  const all = [...everyone, eve]

  await append(cris, [
    muteRecord(cris.room, cris.identity, { target: dani.identity.key, muted: true })
  ])
  await append(bruno, [
    muteRecord(bruno.room, bruno.identity, { target: ana.identity.key, muted: true }),
    muteRecord(
      bruno.room,
      bruno.identity,
      { target: dani.identity.key, muted: true },
      { roomKey: 'ff'.repeat(32) }
    ),
    muteRecord(
      cris.room,
      cris.identity,
      { target: dani.identity.key, muted: true },
      { key: bruno.identity.key }
    ),
    Dispatch.encode('@capy/set-mute', {
      key: bruno.identity.key,
      target: dani.identity.key,
      muted: true,
      at: 1,
      proof: crypto.randomBytes(64)
    }),
    Dispatch.encode('@capy/set-mute', {
      key: bruno.identity.key,
      target: bruno.identity.key,
      muted: true,
      at: 1,
      proof: crypto.randomBytes(64)
    })
  ])
  await reached(everyone, cris)
  await reached(everyone, bruno)
  for (const person of everyone) {
    t.alike([...(await person.room.people.getMuted())], [], 'nobody muted')
  }

  await bruno.room.people.setMute(dani.identity.key, true)
  for (const person of everyone) await until(() => mutedIn(person, dani), 'dani is muted')
  t.ok(await ana.room.people.isMuted(dani.identity.key))
  t.absent(await ana.room.people.isMuted(cris.identity.key))
  const hidden = await dani.room.messages.addMessage('while muted', { at: Date.now() })
  await dani.room.messages.setReaction(before, '🎉', true)
  await dani.room.messages.setReaction(before, '👍', false)
  await dani.room.calls.setPoll({
    callId: '001760000300000-0b1c2d3e',
    id: '00112233aabbccdd',
    kind: 'poll',
    question: 'Ship on Friday?',
    options: ['Yes', 'No'],
    anon: false,
    ref: '',
    starter: dani.identity.hex,
    momentMs: 1000,
    tally: [1, 0],
    votes: [[dani.identity.hex, 0]]
  })
  const forDani = await signedBy(eve.room, dani.identity, 'dani through eve')
  const unsigned = await addLegacyMessage(eve.room, 'from nobody', { at: Date.now() })
  const forCris = await signedBy(eve.room, cris.identity, 'cris through eve')
  const fake = await addLegacyMessage(cris.room, 'gone', {
    at: Date.now(),
    left: dani.identity.hex
  })
  await reached(everyone, dani)
  for (const person of all) {
    await until(async () => !!(await person.room.getMessage(forCris)), 'cris’s message')
    await until(async () => !!(await person.room.getMessage(unsigned)), 'the unsigned one')
  }
  await reached(everyone, cris)
  for (const person of all) {
    for (const id of [hidden, forDani, fake]) {
      t.is(await person.room.getMessage(id), null, 'skipped on every device')
    }
    const reactions = (await person.room.messages.getReactions()).filter((one) => one.on)
    t.alike(reactions, [], 'no reaction from dani, and the one taken back is off')
    t.alike(await person.room.calls.getPolls(), [], 'and no poll result')
  }

  const mute = await ana.room.base.view.get('@capy/mutes', { target: dani.identity.key })
  await bruno.room.people.setMute(dani.identity.key, false)
  for (const person of everyone) await until(async () => !(await mutedIn(person, dani)), 'unmuted')
  await append(cris, [Dispatch.encode('@capy/set-mute', mute)])
  await reached(everyone, cris)
  for (const person of everyone) t.absent(await mutedIn(person, dani), 'the replay changes nothing')
  const after = await dani.room.messages.addMessage('unmuted', { at: Date.now() })
  for (const person of everyone) {
    await until(async () => (await person.room.getMessage(after))?.text === 'unmuted', 'it lands')
  }

  const view = {
    findOne: (name) => Promise.resolve(name === '@capy/room-settings' ? { capacity: 2 } : null),
    get: () => Promise.resolve(null),
    insert: () => Promise.resolve(t.fail('a secure room keeps none'))
  }
  const context = { view, base: null, from: ana.room.base.local.key }
  await ana.room.router.dispatch(
    muteRecord(ana.room, ana.identity, { target: dani.identity.key, muted: true }),
    context
  )
  await ana.room.router.dispatch(
    Dispatch.encode('@capy/leave-room', leaveRecord(ana.room, ana.identity)),
    context
  )
  await ana.room.router.dispatch(Dispatch.encode('@capy/forget-room', { id: 'x', at: 1 }), context)
})

test('should let someone leave: their writers go, the history says so, an invite brings them back', async (t) => {
  const { all: everyone, spare, invite } = await people(t, 3, 1)
  const [ana, bruno, cris] = everyone
  const said = await bruno.room.messages.addMessage('bruno was here', { at: Date.now() })
  for (const person of everyone) {
    await until(async () => !!(await person.room.getMessage(said)), 'bruno’s message')
  }
  t.absent(await bruno.room.space.leftHere())

  await bruno.room.people.leave()
  for (const person of everyone) await until(() => goneFrom(person, bruno), 'bruno left')
  await until(() => !bruno.room.base.writable, 'bruno’s writer went')
  t.ok(await bruno.room.space.leftHere())
  for (const person of [ana, cris]) {
    const line = (await person.room.messages.getMessages()).find(
      (message) => message.info.left === bruno.identity.hex
    )
    t.ok(line, 'the history says bruno left')
    t.is(line.text, '')
    t.is(line.proof, null, 'a line apply wrote')
    t.is((await person.room.getMessage(said)).text, 'bruno was here', 'what he said stays')
  }
  bruno.room.askAgain()
  await bruno.room._asking
  t.absent(bruno.room.base.writable)

  const join = await ana.room.base.view.get('@capy/writers', { key: bruno.room.base.local.key })
  const gone = await ana.room.base.view.get('@capy/departures', { key: bruno.identity.key })
  await append(cris, [
    Dispatch.encode('@capy/add-writer', {
      key: join.key,
      identity: join.identity,
      proof: join.proof
    }),
    Dispatch.encode(
      '@capy/leave-room',
      leaveRecord(cris.room, cris.identity, { key: ana.identity.key })
    ),
    Dispatch.encode(
      '@capy/leave-room',
      leaveRecord(cris.room, cris.identity, { roomKey: 'ff'.repeat(32) })
    ),
    Dispatch.encode('@capy/leave-room', { key: gone.key, at: gone.at, proof: gone.proof })
  ])
  await reached(everyone, cris)
  t.absent(bruno.room.base.writable, 'his old writer stays out')
  for (const person of everyone) {
    t.ok(await goneFrom(person, bruno), 'bruno is still gone')
    t.absent(await goneFrom(person, ana), 'nobody leaves for someone else')
    t.absent(await goneFrom(person, cris), 'nor in another room')
  }

  const back = await openRoom(t, spare[0], { invite, identity: bruno.identity })
  for (const person of [ana, cris]) {
    await until(async () => !(await goneFrom(person, bruno)), 'back')
  }
  t.ok(back.room.base.writable)
  await append(cris, [
    Dispatch.encode('@capy/leave-room', { key: gone.key, at: gone.at, proof: gone.proof })
  ])
  await reached([ana, cris], cris)
  t.absent(await goneFrom(ana, bruno), 'an old leave can’t take him out again')
  await back.room.people.leave()
  await until(() => goneFrom(ana, bruno), 'bruno left again')
  t.ok((await ana.room.base.view.get('@capy/departures', { key: bruno.identity.key })).at > gone.at)

  await ana.room.members.claim(ana.room.base.local.key, 1)
  await ana.room.people.leave()
  await until(() => goneFrom(cris, ana), 'ana left')
  t.ok(ana.room.base.writable, 'never the last indexer')

  const leave = leaveRecord(cris.room, cris.identity)
  const id =
    String(leave.at).padStart(15, '0') +
    '-' +
    b4a.toString(crypto.hash(leave.proof), 'hex').slice(0, 8)
  const proof = cris.identity.sign(signable.message(cris.room.hex, id, 'mine first'))
  await append(cris, [
    Dispatch.encode('@capy/add-message', { id, text: 'mine first', info: { at: leave.at }, proof }),
    Dispatch.encode('@capy/leave-room', leave)
  ])
  await until(() => goneFrom(ana, cris), 'cris left')
  t.is((await ana.room.getMessage(id)).text, 'mine first')
})

test('should close a room it forgets, leave its topics, and name the cores it had', async (t) => {
  const { all, spare } = await people(t, 2, 1)
  const [ana, bruno] = all
  const id = await ana.room.messages.addMessage('hello', { at: Date.now() })
  await until(async () => !!(await bruno.room.getMessage(id)), 'the message')
  const cores = (await bruno.room.space.forget()).map((key) => b4a.toString(key, 'hex'))
  const hex = (key) => b4a.toString(crypto.discoveryKey(key), 'hex')
  t.ok(bruno.room.closed)
  t.ok(cores.includes(hex(bruno.room.base.key)), 'its bootstrap')
  t.ok(cores.includes(hex(bruno.room.base.local.key)), 'its own writer')
  t.ok(cores.includes(hex(bruno.room.blobs.core.key)), 'its files')
  t.is(new Set(cores).size, cores.length, 'each once')

  const { invite: nowhere } = BlindPairing.createInvite(crypto.randomBytes(32))
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const pairing = new Room(store, spare[0], { invite: z32.encode(nowhere) })
  pairing.ready().catch(noop)
  t.alike(await pairing.space.erasable(), { cores: [], namespaces: [store.ns] }, 'nor any to erase')
  t.alike(await pairing.space.forget(), [])
  t.ok(pairing.closed)
})
