const { performance } = require('perf_hooks')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Session = require('../../workers/lib/session')
const Account = require('../../workers/lib/account')
const { getEncoding } = require('../../spec/schema')
const { signable } = require('../../workers/lib/identity')
const { deviceLabel } = require('../../workers/lib/devices')
const { memoryWords, sleep, storage } = require('.')

const Request = getEncoding('@capy/pairing-request')

const LATER = 'z'

const SLOW = { timeout: 120000 }

async function openSession(t, swarm, { dir, words = memoryWords(), hostNames = [] } = {}) {
  dir = dir || (await storage(t))
  const store = new Corestore(dir)
  const onconnection = (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  }
  swarm.on('connection', onconnection)
  const keysDir = dir + '-keys'
  const session = new Session(store, swarm, words, {
    device: { platform: 'darwin' },
    keysDir,
    hostNames
  })
  const close = async () => {
    swarm.removeListener('connection', onconnection)
    await session.close()
    await store.close()
  }
  t.teardown(close)
  await session.ready()
  return { session, store, words, dir, close }
}

async function openAccount(t, swarm, opts = {}) {
  const store = new Corestore(await t.tmp())
  swarm.on('connection', (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  })
  const account = new Account(store, swarm, opts)
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  if (opts.ready !== false) await account.ready()
  return { account, store }
}

async function eventually(check, ms = 40000) {
  const start = performance.now()
  while (true) {
    const value = await check()
    if (value) return value
    if (performance.now() - start > ms) throw new Error('Still not true after ' + ms + ' ms')
    await sleep(50)
  }
}

const labelOf = (key, platform = 'darwin') =>
  deviceLabel({ key: typeof key === 'string' ? b4a.from(key, 'hex') : key, platform })

const textsOf = async (account, roomId) =>
  (await account.messages.getOlder(roomId, LATER))
    .filter((message) => !message.joined)
    .map((message) => message.text)

const hasText = (account, roomId, text) => async () =>
  account._live.has(roomId) && (await textsOf(account, roomId)).includes(text)

const roomsOpen = (account, n) => async () => {
  const rooms = await account.roomList.getRooms()
  return rooms.length === n && rooms.every((room) => !room.syncing) && rooms
}

function requestFor(identity, invite, fields = {}) {
  const box = crypto.encryptionKeyPair()
  const request = {
    key: crypto.randomBytes(32),
    box: box.publicKey,
    name: 'Phone',
    platform: 'ios',
    at: Date.now(),
    ...fields
  }
  request.proof = identity.sign(signable.pairing(invite.id, request))
  return { request, box }
}

function noop() {}

module.exports = {
  Request,
  LATER,
  SLOW,
  openSession,
  openAccount,
  eventually,
  labelOf,
  textsOf,
  hasText,
  roomsOpen,
  requestFor,
  noop
}
