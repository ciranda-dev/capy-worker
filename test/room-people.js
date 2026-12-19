const test = require('brittle')
const Room = require('../workers/lib/room')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { createSwarms, newIdentity } = require('./helpers')
const { id, openRoom, textsOf } = require('./helpers/room')

test('should keep the newest profile its signer wrote', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const other = await newIdentity()
  const { room } = await openRoom(t, swarm, { identity })

  await room.setProfile({ name: 'lia', look: 2, status: 'hi', at: 2 })
  await room.setProfile({ name: 'older', look: 1, status: '', at: 1 })
  const forged = Room.signProfile(identity, { name: 'evil', look: 0, status: '', at: 9 })
  await room.base.append(Dispatch.encode('@capy/set-profile', { ...forged, key: other.key }))
  await room.base.update()

  const profile = await room.people.getProfile(identity.key)
  t.is(profile.name, 'lia', 'an older profile does not replace a newer one')
  t.is(profile.look, 2)
  t.is(profile.status, 'hi')
  t.absent(await room.people.getProfile(other.key), 'nobody can set a profile for someone else')
  t.is((await room.getProfiles()).length, 1)
})

test('should move a receipt only forward, and only for its signer', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const other = await newIdentity()
  const { room } = await openRoom(t, swarm, { identity })

  await room.people.setReceipt('0002')
  await room.people.setReceipt('0001')
  const forged = { key: other.key, until: '0009', at: 1, proof: identity.sign('anything') }
  await room.base.append(Dispatch.encode('@capy/set-receipt', forged))
  // Really signed by them, but for another room
  const elsewhere = { key: other.key, until: '0009', at: 2 }
  elsewhere.proof = other.sign(signable.receipt('ff'.repeat(32), elsewhere))
  await room.base.append(Dispatch.encode('@capy/set-receipt', elsewhere))
  await room.base.update()

  t.is((await room.people.getReceipt(identity.key)).until, '0002', 'never back')
  t.absent(
    await room.people.getReceipt(other.key),
    'nobody can read for someone else, or from another room'
  )
  t.is((await room.people.getReceipts()).length, 1)
})

test('should move a delivered marker only forward, and only for its signer', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const other = await newIdentity()
  const { room } = await openRoom(t, swarm, { identity })
  const id = (n) => String(n).padStart(15, '0') + '-aaaaaaaa'

  await room.people.setDelivered(id(2))
  await room.people.setDelivered(id(1))
  const forged = { key: other.key, until: id(9), at: 0, proof: identity.sign('anything') }
  await room.base.append(Dispatch.encode('@capy/set-delivered', forged))
  const elsewhere = { key: other.key, until: id(9), at: 0 }
  elsewhere.proof = other.sign(signable.delivered('ff'.repeat(32), elsewhere))
  await room.base.append(Dispatch.encode('@capy/set-delivered', elsewhere))
  await room.base.update()

  t.is((await room.people.getDelivered(identity.key)).until, id(2), 'never back')
  t.absent(
    await room.people.getDelivered(other.key),
    'nobody can deliver for someone else, or from another room'
  )
  t.is((await room.people.getDelivereds()).length, 1)

  // A made-up string that sorts above every id would hold the marker there for good
  const word = { key: identity.key, until: '~~~~', at: 3 }
  word.proof = identity.sign(signable.delivered(room.hex, word))
  await room.base.append(Dispatch.encode('@capy/set-delivered', word))
  await room.base.update()
  t.is((await room.people.getDelivered(identity.key)).until, id(2), 'not a message id: dropped')
})

test('should keep no time in a delivered marker', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const { room } = await openRoom(t, swarm, { identity })
  const id = (n) => String(n).padStart(15, '0') + '-aaaaaaaa'

  await room.people.setDelivered(id(1))
  const kept = await room.people.getDelivered(identity.key)
  t.is(kept.at, 0, 'the record carries no time: `at` is always 0')
  t.is(
    signable.delivered(room.hex, kept),
    'capy/delivered\n' + room.hex + '\n' + id(1),
    'and the signature covers the room and the message, nothing else'
  )

  const timed = { key: identity.key, until: id(5), at: Date.now() }
  timed.proof = identity.sign(signable.delivered(room.hex, timed))
  await room.base.append(Dispatch.encode('@capy/set-delivered', timed))
  const odd = { key: identity.key, until: 'not a message', at: 0 }
  odd.proof = identity.sign(signable.delivered(room.hex, odd))
  await room.base.append(Dispatch.encode('@capy/set-delivered', odd))
  await room.base.update()
  t.is((await room.people.getDelivered(identity.key)).until, id(1), 'neither moved it')
})

test('should name its owner from the device that created it, and nobody else', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = await openRoom(t, swarmA, { identity: idA })
  t.ok(a.room.isCreator, 'the room comes from this device')
  t.is(await a.room.getOwner(), null, 'no owner until the creator names one')

  const b = await openRoom(t, swarmB, { invite: await a.room.getInvite(), identity: idB })
  t.absent(b.room.isCreator, 'joined, not created')
  await b.room.people.setOwner() // from a writer that didn't create the room
  const forged = { key: idB.key, at: Date.now() }
  forged.proof = idA.sign(signable.owner(a.room.hex, forged))
  await a.room.base.append(Dispatch.encode('@capy/set-owner', forged))
  await a.room.people.setOwner()
  await a.room.messages.addMessage('owner named', { at: 1 })
  await textsOf(b.room, 1)

  t.is(await a.room.getOwner(), idA.hex)
  t.is(await b.room.getOwner(), idA.hex, 'the joiner sees the same owner')
  t.is((await b.room.base.view.find('@capy/owners', {}).toArray()).length, 1, 'only that one')
})
