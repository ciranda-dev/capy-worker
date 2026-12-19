const b4a = require('b4a')
const Corestore = require('corestore')
const Room = require('../../workers/lib/room')
const Mirror = require('../../workers/lib/blind')
const { KeyStore } = require('../../workers/lib/shred')
const { PreKeys } = require('../../workers/lib/keybox')
const { createSwarms, newIdentity, sleep } = require('.')

const DAY = 24 * 60 * 60 * 1000

const hex = (buffer) => b4a.toString(buffer, 'hex')

const idAt = (at) => String(at).padStart(15, '0') + '-0a0b0c0d'

async function until(fn, what = 'it', ms = 30000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await sleep(25)
  }
}

// One person's device in one room, as the account builds it: its message keys and prekeys in
// files next to its store, and (with blind peer keys) a mirror on the swarm's DHT
// before(room), if given, runs before the room is ready
async function openDevice(t, swarm, { dir, invite, identity, keys = null, before = null } = {}) {
  dir = dir || (await t.tmp())
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const room = new Room(store.namespace('room'), swarm, {
    invite,
    identity,
    keys: new KeyStore(dir + '-keys.json'),
    prekeys: new PreKeys(dir + '-prekeys.json')
  })
  const mirror = keys ? new Mirror(swarm.dht, store.namespace('blind-peering'), { keys }) : null
  let closing = null
  const close = () => {
    closing =
      closing ||
      (async () => {
        if (mirror) await mirror.close()
        await room.close()
        await store.close()
        await swarm.destroy()
      })()
    return closing
  }
  t.teardown(close)
  if (before) before(room)
  await room.ready()
  if (mirror) await mirror.addRoom(room)
  return { dir, store, room, mirror, identity, close }
}

// A room A created and owns, and the others who joined it
async function people(t, count, { keys = null, swarms = null } = {}) {
  swarms = swarms || (await createSwarms(t, count))
  const all = []
  for (let i = 0; i < count; i++) {
    const identity = await newIdentity()
    const invite = i === 0 ? undefined : await all[0].room.getInvite()
    all.push(await openDevice(t, swarms[i], { invite, identity, keys }))
    if (i === 0) await all[0].room.people.setOwner()
  }
  all.bootstrap = swarms.bootstrap
  return all
}

const prekeyOf = (device, of = device) =>
  device.room.base.view.get('@capy/prekeys', { writer: of.room.base.local.key })

module.exports = { DAY, hex, idAt, until, openDevice, people, prekeyOf }
