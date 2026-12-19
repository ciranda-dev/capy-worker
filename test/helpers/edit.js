const b4a = require('b4a')
const fs = require('fs')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const DHT = require('hyperdht')
const Room = require('../../workers/lib/room')
const Dispatch = require('../../spec/dispatch')
const { signable } = require('../../workers/lib/identity')
const { KeyStore, seal, newSecret, editKeyId } = require('../../workers/lib/shred')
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
  return { room, store, keys, dir, close, swarm, identity }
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
  all.invite = invite
  all.swarms = swarms
  return all
}

const textOf = async (person, id) => (await person.room.getMessage(id))?.text

// A device that went away comes back on a swarm of its own (the one it had went with it)
function newSwarm(t, bootstrap) {
  const swarm = new Hyperswarm({ dht: new DHT({ bootstrap, host: '127.0.0.1' }) })
  swarm.on('connection', (connection) => connection.on('error', () => {}))
  t.teardown(() => swarm.destroy(), { order: 1 })
  return swarm
}

const keysFile = (person) => JSON.parse(fs.readFileSync(person.dir + '-keys.json', 'utf8'))

// An edit as a modified app might write it: any fields, signed by `identity` over this room
function editRecord(room, identity, fields) {
  const record = { wrapped: -1, ...fields, key: fields.key || identity.key }
  record.proof = identity.sign(signable.edit(fields.roomKey || room.hex, record))
  delete record.roomKey
  return record
}

function sealedEdit(room, identity, id, n, text, { at = Date.now(), secret = newSecret() } = {}) {
  const box = seal({ text }, secret, `capy/edit\n${room.hex}\n${id}\n${n}`)
  const record = editRecord(room, identity, { id, n, at, box })
  return { record, secret, text, keyId: editKeyId(record) }
}

// A sealed message as a modified app might write one: signed by `identity` over its box
function sealedMessage(room, identity, text, { at = Date.now(), secret = newSecret(), info } = {}) {
  const id = String(at).padStart(15, '0') + '-' + b4a.toString(crypto.randomBytes(4), 'hex')
  const clear = info || { at }
  const box = seal({ text }, secret, `capy/box\n${room.hex}\n${id}`)
  const proof = identity.sign(signable.sealed(room.hex, id, clear, box))
  const record = { id, text: '', info: clear, proof, box }
  return { id, secret, block: Dispatch.encode('@capy/add-message', record) }
}

const editBlock = (record) => Dispatch.encode('@capy/edit-message', record)

module.exports = {
  openRoom,
  people,
  textOf,
  newSwarm,
  keysFile,
  editRecord,
  sealedEdit,
  sealedMessage,
  editBlock
}
