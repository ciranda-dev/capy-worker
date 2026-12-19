const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const BlindPairing = require('blind-pairing')
const Room = require('../workers/lib/room')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { KeyStore } = require('../workers/lib/shred')
const { createSwarms, newIdentity } = require('./helpers')
const { id, openRoom, textsOf, textsAndMessages, writer } = require('./helpers/room')

test('should list messages in the order they were sent', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { room } = await openRoom(t, swarm)
  let updates = 0
  room.on('update', () => updates++)

  await room.messages.addMessage('second', { at: 2 })
  await room.messages.addMessage('first', { at: 1 })

  t.alike(await textsOf(room, 2), ['first', 'second'])
  t.ok(updates > 0, 'the room emits update when its view changes')
  const [newest] = await room.messages.getMessages({ limit: 1 })
  t.is(newest.text, 'second', 'limit keeps the newest')
})

test('should page back through older messages', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { room } = await openRoom(t, swarm)
  for (const at of [1, 2, 3]) await room.messages.addMessage('message ' + at, { at })
  await textsOf(room, 3)

  const [, , third] = await room.messages.getMessages()
  const page = await room.messages.getMessages({ before: third.id, limit: 1 })
  t.alike(
    page.map((message) => message.text),
    ['message 2'],
    'the newest one before the given id'
  )
})

test('should keep its name and invite for the peers that join', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { room } = await openRoom(t, swarm, { name: 'Weekly sync', info: { at: 1 } })
  t.is(await room.getRoomInfo(), null, 'nothing before the info is added')

  await room.details.addRoomInfo()
  const info = await room.getRoomInfo()

  t.is(info.name, 'Weekly sync')
  t.is(info.invite, await room.getInvite(), 'the room keeps one invite')
  t.is(room.invite, info.invite)
  t.alike(info.info, { at: 1 })
})

test('should keep messages after the room is closed and opened again', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const first = await openRoom(t, swarm, { dir })
  await first.room.messages.addMessage('still here?', { at: 1 })
  await textsOf(first.room, 1)
  const key = first.room.base.key
  await first.room.close()
  await first.store.close()

  const again = await openRoom(t, swarm, { dir })

  t.alike(again.room.base.key, key, 'the same room, found without passing its key')
  t.alike(await textsOf(again.room, 1), ['still here?'])
})

test('should apply invites and writers from the room log', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { room } = await openRoom(t, swarm)
  const invite = {
    id: crypto.randomBytes(32),
    invite: crypto.randomBytes(32),
    publicKey: crypto.randomBytes(32),
    expires: 0
  }
  const writer = crypto.randomBytes(32)

  await room.base.append(Dispatch.encode('@capy/add-invite', invite))
  await room.members.addWriter(writer)
  await room.base.update()

  const stored = await room.base.view.get('@capy/invites', { id: invite.id })
  t.ok(b4a.equals(stored.publicKey, invite.publicKey), 'the invite is in the view')
  t.ok(await room.base.system.has(writer), 'the writer was added')
})

test('should let a peer join by invite and become a writer', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openRoom(t, swarmA)
  const invite = await a.room.getInvite()
  t.is(await a.room.getInvite(), invite, 'the room keeps one invite')

  const b = await openRoom(t, swarmB, { invite })
  t.alike(b.room.base.key, a.room.base.key, 'the same room')
  t.ok(b.room.base.writable, 'the new peer can write')

  await b.room.messages.addMessage('hi from B', { at: 2 })
  await a.room.messages.addMessage('hi from A', { at: 1 })
  t.alike(await textsOf(a.room, 2), ['hi from A', 'hi from B'])
  t.alike(await textsOf(b.room, 2), ['hi from A', 'hi from B'])

  const senders = (await a.room.messages.getMessages()).map((message) => message.info.from)
  const keyOf = (room) => b4a.toString(room.base.local.key, 'hex')
  t.alike(senders, [keyOf(a.room), keyOf(b.room)], 'each message names the log it came from')
})

test('should close the pairing when an invite cannot be used', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const room = new Room(store, swarm, { invite: 'y'.repeat(106) })

  await t.exception(room.ready(), /Unknown invite version/)
  t.ok(room.pairing.closed, 'nothing is left looking for the room')
})

test('should reopen a joined room without the invite', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openRoom(t, swarmA)
  const invite = await a.room.getInvite()
  const dir = await t.tmp()
  const b = await openRoom(t, swarmB, { dir, invite })
  await b.room.messages.addMessage('before closing', { at: 1 })
  const key = b.room.base.key
  await b.room.close()
  await b.store.close()

  const again = await openRoom(t, swarmB, { dir })

  t.alike(again.room.base.key, key, 'back in the same room')
  t.ok(again.room.base.writable, 'still a writer')
  t.alike(await textsOf(again.room, 1), ['before closing'])
})

test('should ignore a request with an invite the room never stored', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openRoom(t, swarmA)

  // Watch the member look the invite up, so the test knows the request arrived
  const view = a.room.base.view
  const get = view.get.bind(view)
  const lookedUp = new Promise((resolve) => {
    view.get = (collection, ...args) =>
      get(collection, ...args).then((found) => {
        if (collection === '@capy/invites') resolve(found)
        return found
      })
  })

  const { invite } = BlindPairing.createInvite(a.room.base.key)
  const candidate = crypto.randomBytes(32)
  const pairing = new BlindPairing(swarmB)
  t.teardown(() => pairing.close())
  let paired = false
  pairing.addCandidate({ invite, userData: candidate, onadd: () => (paired = true) })

  t.is(await lookedUp, null, 'the room has no such invite')
  t.absent(await a.room.base.system.has(candidate), 'no writer was added')
  t.absent(paired, 'the candidate got no keys')
})

test('should sign messages with the identity that writes them', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const { room } = await openRoom(t, swarm, { identity })
  await room.messages.addMessage('signed', { at: 1 })
  const [message] = await textsAndMessages(room, 1)

  t.ok(message.proof, 'the message carries a proof')
  t.ok(message.sealed && message.box, 'what it says is sealed (9.2)')
  t.is(room.messages.verifyMessage(message), identity.hex, 'it names its author')
  const changed = b4a.from(message.box)
  changed[20] ^= 1
  t.is(room.messages.verifyMessage({ ...message, box: changed }), null, 'not for another box')
  t.is(
    room.messages.verifyMessage({ ...message, info: { ...message.info, at: 2 } }),
    null,
    'nor other info'
  )
  const legacy = { id: message.id, text: 'old', info: {} }
  legacy.proof = identity.sign(signable.message(room.hex, legacy.id, legacy.text))
  t.is(
    room.messages.verifyMessage(legacy),
    identity.hex,
    'a message from before 9.2 signs its text'
  )
  t.is(room.messages.verifyMessage({ ...legacy, text: 'changed' }), null, 'not for other text')
  t.is(room.hex, b4a.toString(room.base.key, 'hex'))

  const plain = await openRoom(t, swarm)
  await plain.room.messages.addMessage('unsigned', { at: 2 })
  const [unsigned] = await textsAndMessages(plain.room, 1)
  t.is(unsigned.proof, null, 'a room without an identity writes as before 1.6')
  t.is(plain.room.messages.verifyMessage(unsigned), null)
})

test('should check a message’s signature once a run, and a copy under its id on its own', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const dir = await t.tmp()
  const store = new Corestore(dir)
  const room = new Room(store, swarm, {
    identity,
    keys: new KeyStore(dir + '-keys.json'),
    signers: 2
  })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  const legacy = (n, text = 'hello ' + n) => {
    const message = { id: id(n), text, info: {} }
    message.proof = identity.sign(signable.message(room.hex, message.id, message.text))
    return message
  }
  const first = legacy(1)
  t.is(room.messages.verifyMessage(first), identity.hex, 'checked')
  t.is(room.messages.verifyMessage(first), identity.hex, 'and the same again, as kept')
  t.is(room._signers.size, 1, 'kept once')
  t.is(
    room.messages.verifyMessage({ ...first, text: 'changed' }),
    null,
    'a copy with other text proves nobody'
  )
  const other = legacy(1, 'another')
  t.is(
    room.messages.verifyMessage(other),
    identity.hex,
    'another signed copy under the same id stands alone'
  )
  t.is(
    room.messages.verifyMessage(first),
    identity.hex,
    'and the first is checked again, still its author’s'
  )
  t.is(
    room.messages.verifyMessage({ ...first, proof: null }),
    null,
    'no proof proves nobody, and isn’t kept'
  )
  room.messages.verifyMessage(legacy(2))
  room.messages.verifyMessage(legacy(3))
  t.is(room._signers.size, 2, 'only the newest are kept')
  t.absent(room._signers.has(id(1)), 'the oldest went first')
  t.is(room.messages.verifyMessage(first), identity.hex, 'and is checked again when asked')
})

test("should keep the first message with an id, not a member's copy of it", async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const identity = await newIdentity()
  const a = await openRoom(t, swarmA, { identity })
  const b = await openRoom(t, swarmB, { invite: await a.room.getInvite() })
  const id = await a.room.messages.addMessage('the real one', { at: 1 })
  await textsOf(b.room, 1)

  // A modified app on b reuses a's id, with text and a proof of its own
  const attacker = await newIdentity()
  const text = 'replaced'
  const proof = attacker.sign(signable.message(b.room.hex, id, text))
  await b.room.base.append(
    Dispatch.encode('@capy/add-message', { id, text, info: { at: 1 }, proof })
  )
  await b.room.messages.addMessage('after the attempt', { at: 2 })

  for (const room of [a.room, b.room]) {
    const [first, second] = await textsAndMessages(room, 2)
    t.is(first.text, 'the real one', 'the first message stays')
    t.is(room.messages.verifyMessage(first), identity.hex, 'still signed by its author')
    t.is(second.text, 'after the attempt')
  }
})

test('should leave out what does not decode as a record, and keep applying', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { room } = await openRoom(t, swarm, { identity: await newIdentity() })
  await room.base.append(b4a.from('not a record at all'))
  await room.base.append(b4a.from([13, 1, 2])) // a task, cut short
  await room.messages.addMessage('still here', { at: 1 })
  t.alike(await textsOf(room, 1), ['still here'])
})
