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
  linkKeys(t, room)
  if (!invite) await room.details.addRoomInfo()
  return room
}

async function pair(t) {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = await openRoom(t, swarmA, { identity: idA })
  const b = await openRoom(t, swarmB, { invite: a.invite, identity: idB })
  return { a, b, idA, idB, swarmC }
}

let marks = 0

async function attack(evil, ...blocks) {
  for (const block of blocks) await evil.base.append(block)
  const text = 'still here ' + ++marks
  await evil.messages.addMessage(text, { at: marks })
  return text
}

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

async function until(room, check) {
  while (true) {
    const updated = new Promise((resolve) => room.once('update', resolve))
    if (await check()) return
    await updated
  }
}

module.exports = { CALL_ID, openRoom, pair, attack, untilText, until }
