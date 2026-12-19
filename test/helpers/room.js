const Corestore = require('corestore')
const Room = require('../../workers/lib/room')
const Dispatch = require('../../spec/dispatch')
const { signable } = require('../../workers/lib/identity')
const { KeyStore } = require('../../workers/lib/shred')
const { linkKeys } = require('./index')

// Well formed, so a record naming it gets as far as the lookup
const NO_SUCH = '001700000000000-00000000'

const id = (n) => String(1700000000000 + n).padStart(15, '0') + '-00000000'

// Unless `link` is false, message keys pass between rooms the way presence carries them
async function openRoom(t, swarm, { dir, invite, name, info, identity, link = true } = {}) {
  dir = dir || (await t.tmp())
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    // Hyperswarm can still hand over a connection after the store has closed
    if (!store.closing) store.replicate(connection)
  })
  const keys = new KeyStore(dir + '-keys.json')
  const room = new Room(store, swarm, { invite, name, info, identity, keys })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  if (link) linkKeys(t, room)
  return { room, store, keys }
}

async function textsOf(room, count) {
  while (true) {
    const updated = new Promise((resolve) => {
      room.once('update', resolve)
      room.once('unlocked', resolve)
    })
    const messages = await room.messages.getMessages()
    if (messages.length >= count && !messages.some((message) => message.locked)) {
      return messages.map((message) => message.text)
    }
    await updated
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function textsAndMessages(room, count) {
  await textsOf(room, count)
  return await room.messages.getMessages()
}

function writer(room) {
  return (route, kind, identity, fields, signer = identity) => {
    const record = { ...fields, key: identity.key }
    record.proof = signer.sign(signable[kind](room.hex, record))
    return room.base.append(Dispatch.encode(route, record))
  }
}

module.exports = { NO_SUCH, id, openRoom, textsOf, sleep, textsAndMessages, writer }
