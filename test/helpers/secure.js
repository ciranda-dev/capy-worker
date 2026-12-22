const { performance } = require('perf_hooks')
const fs = require('fs')
const path = require('path')
const Corestore = require('corestore')
const Account = require('../../workers/lib/account')
const { createSwarms, newIdentity } = require('.')

const MINUTE = 60 * 1000

async function openAccount(
  t,
  swarm,
  { identity, secureDir, unbackup = null, sealer = null, myNotesDir = null } = {}
) {
  const store = new Corestore(await t.tmp())
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  identity = identity || (await newIdentity())
  secureDir = secureDir || path.join(await t.tmp(), 'secure-rooms')
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    secureDir,
    unbackup,
    sealer,
    myNotesDir
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  await account.roomList.setProfile({ name: identity.tag, look: 0, status: '' })
  return { account, store, identity, secureDir }
}

async function restart(t, side, { unbackup = null, sealer = null } = {}) {
  await side.account.close()
  const account = new Account(side.store.namespace('account'), side.account.swarm, {
    identity: side.identity,
    secureDir: side.secureDir,
    unbackup,
    sealer
  })
  t.teardown(() => account.close(), { order: -1 })
  await account.ready()
  side.account = account
  return account
}

function stateFile(dir, id) {
  return path.join(dir, id, 'room.json')
}

function filesWith(dir, needle) {
  if (!fs.existsSync(dir)) return []
  const hits = []
  for (const name of fs.readdirSync(dir, { recursive: true })) {
    const file = path.join(dir, name)
    if (fs.statSync(file).isFile() && fs.readFileSync(file).indexOf(needle) !== -1) hits.push(name)
  }
  return hits
}

async function until(fn, timeout = 30000) {
  const start = performance.now()
  while (performance.now() - start < timeout) {
    const value = await fn()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('timed out')
}

async function securePair(t, settings = {}) {
  const [swarmA, swarmB, swarmC, ...more] = await createSwarms(t, 5)
  const a = await openAccount(t, swarmA)
  const b = await openAccount(t, swarmB)
  const roomId = await a.account.roomList.addRoom(
    'Cabinet',
    { at: 1 },
    { secure: true, ...settings }
  )
  const listed = (await a.account.roomList.getRooms()).find((room) => room.id === roomId)
  const bId = await b.account.roomList.joinRoom(listed.invite)
  return { a, b, swarmC, more, roomId, bId, invite: listed.invite }
}

module.exports = { MINUTE, openAccount, restart, stateFile, filesWith, until, securePair }
