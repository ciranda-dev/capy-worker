const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Session = require('../../workers/lib/session')
const Account = require('../../workers/lib/account')
const { getEncoding } = require('../../spec/schema')
const { signable } = require('../../workers/lib/identity')
const { deviceLabel } = require('../../workers/lib/devices')
const { memoryWords, sleep } = require('.')

const Request = getEncoding('@capy/pairing-request')

const LATER = 'z' // sorts after every message id, so getOlder(roomId, LATER) is the whole room

// Tests where devices find each other through the DHT more than once: each lookup takes a few
// seconds on the testnet
const SLOW = { timeout: 120000 }

// A session the way main.js builds one, on a store that opens again from the same dir
async function openSession(t, swarm, { dir, words = memoryWords(), hostNames = [] } = {}) {
  dir = dir || (await t.tmp())
  const store = new Corestore(dir)
  const onconnection = (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  }
  swarm.on('connection', onconnection)
  // Message keys in files next to the store, as main.js keeps them: they outlive the
  // account reopening (a merge) and the app restarting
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

// An account the way the session builds one, for the tests that write to it directly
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

// Resolves with check()'s value once it's truthy, checking every 50 ms
async function eventually(check, ms = 40000) {
  const start = Date.now()
  while (true) {
    const value = await check()
    if (value) return value
    if (Date.now() - start > ms) throw new Error('Still not true after ' + ms + ' ms')
    await sleep(50)
  }
}

// What every device calls the account's device with this writer (hex or a buffer)
const labelOf = (key, platform = 'darwin') =>
  deviceLabel({ key: typeof key === 'string' ? b4a.from(key, 'hex') : key, platform })

const textsOf = async (account, roomId) =>
  (await account.messages.getOlder(roomId, LATER)).map((message) => message.text)

// Once the room is open on that device: it is on the account's list while it opens (`syncing`), and
// its messages can't be asked for until it is
const hasText = (account, roomId, text) => async () =>
  account._live.has(roomId) && (await textsOf(account, roomId)).includes(text)

const roomsOpen = (account, n) => async () => {
  const rooms = await account.roomList.getRooms()
  return rooms.length === n && rooms.every((room) => !room.syncing) && rooms
}

// A signed pairing request for `invite`, as Ask makes one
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
