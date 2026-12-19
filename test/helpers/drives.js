const fs = require('fs')
const path = require('path')
const Corestore = require('corestore')
const Room = require('../../workers/lib/room')
const { createSwarms, newIdentity, linkKeys } = require('.')

async function openRoom(t, swarm, opts = {}) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const room = new Room(store, swarm, opts)
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  if (opts.link !== false) linkKeys(t, room) // keys go between members as presence carries them
  return room
}

async function twoMembers(t, opts = {}) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = await openRoom(t, swarmA, { identity: idA, ...opts.a })
  const b = await openRoom(t, swarmB, { invite: await a.getInvite(), identity: idB, ...opts.b })
  return { a, b, idA, idB, swarmA, swarmB }
}

async function until(fn, ms = 20) {
  while (true) {
    const value = await fn()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, ms))
  }
}

async function fileOf(t, name, bytes) {
  const dir = await t.tmp()
  const file = path.join(dir, name)
  await fs.promises.writeFile(file, bytes)
  return file
}

module.exports = { openRoom, twoMembers, until, fileOf }
