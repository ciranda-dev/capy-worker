const Corestore = require('corestore')
const Room = require('../../workers/lib/room')
const { createSwarms, newIdentity, linkKeys } = require('.')

const CALL_ID = '001760000300000-0b1c2d3e'

async function openRoom(t, swarm, { invite, name = 'Ours', identity } = {}) {
  const store = new Corestore(await t.tmp())
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const room = new Room(store, swarm, { invite, name, identity })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  linkKeys(t, room) // message keys between the test's rooms, as presence carries them
  if (!invite) await room.details.addRoomInfo()
  return room
}

// A room A created and B (the attacker) joined, both with identities
async function pair(t) {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = await openRoom(t, swarmA, { identity: idA })
  const b = await openRoom(t, swarmB, { invite: a.invite, identity: idB })
  return { a, b, idA, idB, swarmC }
}

// Writes a block to B's core, as a modified app would; then an honest message after it,
// which A must still get: the room's view went on past the attack
let marks = 0

async function attack(evil, ...blocks) {
  for (const block of blocks) await evil.base.append(block)
  const text = 'still here ' + ++marks
  await evil.messages.addMessage(text, { at: marks })
  return text
}

// A message's text reads once both it and its key are here, in either order: its key can come
// after the update that applied it ('unlocked')
async function untilText(room, text) {
  while (true) {
    const updated = new Promise((resolve) => {
      const done = () => {
        room.off('update', done)
        room.off('unlocked', done)
        resolve()
      }
      room.on('update', done)
      room.on('unlocked', done)
    })
    if ((await room.messages.getMessages()).some((message) => message.text === text)) return
    await updated
  }
}

// Resolves once `check` holds on the room, looking again on each update
async function until(room, check) {
  while (true) {
    const updated = new Promise((resolve) => room.once('update', resolve))
    if (await check()) return
    await updated
  }
}

module.exports = { CALL_ID, openRoom, pair, attack, untilText, until }
