const Corestore = require('corestore')
const Room = require('../../workers/lib/room')
const Dispatch = require('../../spec/dispatch')
const { signable } = require('../../workers/lib/identity')
const { KeyStore } = require('../../workers/lib/shred')
const { createSwarms, newIdentity, linkKeys } = require('.')

// box: false leaves the key box out, so a secret goes only over presence
async function openRoom(t, swarm, { dir, invite, identity, link = true, box = true } = {}) {
  dir = dir || (await t.tmp())
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const keys = new KeyStore(dir + '-keys.json')
  const room = new Room(store, swarm, { invite, identity, keys, prekeys: box ? undefined : null })
  const close = async () => {
    await room.close()
    await store.close()
  }
  t.teardown(close)
  await room.ready()
  if (link) linkKeys(t, room)
  return { room, store, keys, dir, close }
}

// A room and the people in it: A created it (and owns it), the others joined
async function people(t, count, { link = true, box = true } = {}) {
  const swarms = await createSwarms(t, count)
  const identities = []
  for (let i = 0; i < count; i++) identities.push(await newIdentity())
  const first = await openRoom(t, swarms[0], { identity: identities[0], link, box })
  await first.room.people.setOwner()
  const invite = await first.room.getInvite()
  const all = [first]
  for (let i = 1; i < count; i++) {
    all.push(await openRoom(t, swarms[i], { invite, identity: identities[i], link, box }))
  }
  all.forEach((person, i) => {
    person.identity = identities[i]
    person.swarm = swarms[i]
  })
  return all
}

const messageOf = (person, id) => person.room.getMessage(id)

// What an app before 9.2 wrote: a message in the clear, signed over its text, with an id of
// the writer's choosing
function plainRecord(room, identity, id, text, info = { at: 1 }) {
  const proof = identity.sign(signable.message(room.hex, id, text))
  return Dispatch.encode('@capy/add-message', { id, text, info, proof })
}

module.exports = { openRoom, people, messageOf, plainRecord }
