const Corestore = require('corestore')
const Room = require('../../workers/lib/room')
const Dispatch = require('../../spec/dispatch')
const { signable } = require('../../workers/lib/identity')
const { KeyStore } = require('../../workers/lib/shred')
const { isLineInfo } = require('../../workers/lib/room-view')
const { linkKeys, storage } = require('./index')

const NO_SUCH = '001700000000000-00000000'

const id = (n) => String(1700000000000 + n).padStart(15, '0') + '-00000000'

async function openRoom(t, swarm, { dir, invite, name, info, identity, link = true } = {}) {
  dir = dir || (await storage(t))
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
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
    const messages = (await room.messages.getMessages()).filter((one) => !isLineInfo(one.info))
    if (messages.length >= count && !messages.some((message) => message.locked)) {
      return messages.map((message) => message.text)
    }
    await updated
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function textsAndMessages(room, count) {
  await textsOf(room, count)
  return (await room.messages.getMessages()).filter((one) => !isLineInfo(one.info))
}

function writer(room) {
  return (route, kind, identity, fields, signer = identity) => {
    const record = { ...fields, key: identity.key }
    record.proof = signer.sign(signable[kind](room.hex, record))
    return room.base.append(Dispatch.encode(route, record))
  }
}

module.exports = { NO_SUCH, id, openRoom, textsOf, sleep, textsAndMessages, writer }
