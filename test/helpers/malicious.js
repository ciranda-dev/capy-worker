const Corestore = require('corestore')
const path = require('path')
const Room = require('../../workers/lib/room')
const { Refusals } = require('../../workers/lib/refusals')
const { KeyStore } = require('../../workers/lib/shred')
const { linkKeys } = require('.')

async function openRoom(t, swarm, { invite, name = 'Ours', identity, dir } = {}) {
  const store = new Corestore(dir || (await t.tmp()))
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.replicate || store.closing) return
    store.replicate(connection)
  })
  for (const connection of swarm.connections) store.replicate(connection) // a room opened again
  // the app keeps each room's message keys in a file (message-keys/); a room given a dir
  // (one that reopens) keeps them across the restart, as it does on disk, so it reads its own
  // history back with no peer online — the honest member's own device, not the attacker's
  const keys = dir ? new KeyStore(path.join(dir, 'message-keys.json')) : undefined
  // and, the same way, the writers it refused as a flood
  const refusals = dir ? new Refusals(path.join(dir, 'refused.json')) : undefined
  const room = new Room(store, swarm, {
    invite,
    name,
    identity,
    keys,
    refusals,
    filesLink: () => true
  })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  linkKeys(t, room)
  if (!invite) await room.details.addRoomInfo()
  return { room, store }
}

async function until(room, check) {
  while (!(await check())) await new Promise((resolve) => setTimeout(resolve, 100))
}

async function untilText(room, text) {
  await until(room, async () =>
    (await room.messages.getMessages()).some((one) => one.text === text)
  )
}

// Resolves once the room's device knows a member's core is as long as it is now: its length as
// the member announced it, so a block this device froze and cleared still counts as seen
async function seen(room, core) {
  const copy = room.store.get({ key: core.key })
  await copy.ready()
  await until(room, async () => copy.length >= core.length)
  await copy.close()
}

module.exports = { openRoom, until, untilText, seen }
