const Corestore = require('corestore')
const Room = require('../../workers/lib/room')
const { KeyStore } = require('../../workers/lib/shred')
const { createSwarms, newIdentity, linkKeys, until } = require('.')

const noop = () => {}

async function openRoom(t, swarm, { invite, identity } = {}) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  })
  const room = new Room(store, swarm, { invite, identity, keys: new KeyStore(dir + '-keys.json') })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  linkKeys(t, room)
  return { room, store, identity }
}

// The room's owner (the first) and the people who joined it, one swarm each, and a spare swarm
async function people(t, count, spare = 0) {
  const swarms = await createSwarms(t, count + spare)
  const all = []
  for (let i = 0; i < count; i++) {
    const identity = await newIdentity()
    const invite = i === 0 ? null : await all[0].room.getInvite()
    const person = await openRoom(t, swarms[i], { invite, identity })
    if (i === 0) await person.room.people.setOwner()
    all.push({ ...person, swarm: swarms[i] })
  }
  return { all, spare: swarms.slice(count), invite: await all[0].room.getInvite() }
}

async function append(person, blocks) {
  await person.room.base.append(blocks)
  await person.room.base.update()
}

// Everyone has what `person` wrote so far: a read receipt it moves after the rest reached them
// (a receipt is no post, so it lands from someone muted too)
let marks = 0

async function reached(everyone, person) {
  const until_ = String(Date.now()).padStart(15, '0') + '-' + String(++marks).padStart(8, '0')
  await person.room.people.setReceipt(until_)
  for (const other of everyone) {
    await until(
      async () => (await other.room.people.getReceipt(person.identity.key))?.until === until_,
      'the receipt'
    )
  }
}

module.exports = { noop, openRoom, people, append, reached }
