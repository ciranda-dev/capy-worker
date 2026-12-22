const test = require('brittle')
const b4a = require('b4a')
const path = require('path')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const { createSwarms, newIdentity, storage, until, sleep } = require('./helpers')

async function openAccount(t, swarm, admits = null) {
  const dir = await storage(t)
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const asked = []
  const extension = admits && {
    open: () => ({
      admits: (roomKey, identity) => {
        asked.push({ roomKey, identity })
        return admits(identity)
      },
      erasable: () => [],
      close: () => Promise.resolve()
    })
  }
  const account = new Account(store.namespace('account'), swarm, {
    identity: await newIdentity(),
    keysDir: dir + '-keys',
    secureDir: path.join(dir + '-secure', 'secure-rooms'),
    extension
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return { account, asked }
}

test('an extension says who a room lets in: refused, or left to another member', async (t) => {
  const swarms = await createSwarms(t, 3)
  let says = false
  const host = await openAccount(t, swarms[0], () => says)
  const first = await openAccount(t, swarms[1])
  const second = await openAccount(t, swarms[2])
  const roomId = await host.account.roomList.addRoom('Design', { at: Date.now() })
  const room = host.account.rooms.get(roomId)
  const invite = await room.getInvite()

  await t.exception(first.account.roomList.joinRoom(invite), /refused/, 'refused when it says no')
  t.ok(b4a.equals(host.asked[0].roomKey, room.base.key), 'asked with the room’s key')
  t.ok(b4a.equals(host.asked[0].identity, first.account.identity.key), 'and the joiner’s identity')

  says = null
  let answered = false
  const waiting = second.account.roomList.joinRoom(invite)
  waiting.then(
    () => (answered = true),
    () => (answered = true)
  )
  const asked = (id) => host.asked.some((a) => a.identity && b4a.equals(a.identity, id))
  while (!asked(second.account.identity.key)) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  await new Promise((resolve) => setTimeout(resolve, 500))
  t.absent(answered, 'no answer when it leaves it to another member')
  await second.account.roomList.cancelJoin(invite)

  says = true
  const joined = await first.account.roomList.joinRoom(invite)
  t.ok(first.account.rooms.has(joined), 'and let in once it says yes')
})

test('a room leaves its joins to another device while the extension isn’t open, or when it throws', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm, () => {
    throw new Error('broken')
  })
  const roomId = await account.roomList.addRoom('Shared', { at: Date.now() })
  const room = account.rooms.get(roomId)
  const error = console.error
  console.error = () => {}
  t.is(await room.members._admits(account.identity.key), null, 'one that throws')
  console.error = error
  const opened = account.extension
  account.extension = null
  t.is(await room.admits(account.identity.key), null, 'and one not open')
  account.extension = opened
})

test('a join the extension leaves to another device is answered by one without it', async (t) => {
  const swarms = await createSwarms(t, 3)
  let says = true
  const host = await openAccount(t, swarms[0], () => says)
  const other = await openAccount(t, swarms[1])
  const joiner = await openAccount(t, swarms[2])
  const roomId = await host.account.roomList.addRoom('Design', { at: Date.now() })
  const invite = await host.account.rooms.get(roomId).getInvite()
  await other.account.roomList.joinRoom(invite)
  says = null
  const joined = await joiner.account.roomList.joinRoom(invite)
  t.ok(joiner.account.rooms.has(joined), 'let in by the other device')
})

test('a secure room asks too, and a refusal adds no member', async (t) => {
  const swarms = await createSwarms(t, 2)
  const host = await openAccount(t, swarms[0], () => false)
  const joiner = await openAccount(t, swarms[1])
  const roomId = await host.account.roomList.addRoom('Call', { at: Date.now() }, { secure: true })
  const room = host.account.rooms.get(roomId)
  const invite = await room.getInvite()
  await t.exception(joiner.account.roomList.joinRoom(invite), /refused/)
  t.ok(
    b4a.equals(host.asked[0].identity, joiner.account.identity.key),
    'asked with the joiner’s key'
  )
  t.is((await room.members.getMembers()).length, 1, 'no member added')
})

test('a secure room leaves a join it has no answer for to another device', async (t) => {
  const swarms = await createSwarms(t, 2)
  const host = await openAccount(t, swarms[0], () => null)
  const joiner = await openAccount(t, swarms[1])
  const roomId = await host.account.roomList.addRoom('Call', { at: Date.now() }, { secure: true })
  const room = host.account.rooms.get(roomId)
  joiner.account.roomList.joinRoom(await room.getInvite()).catch(() => {})
  await until(() => host.asked.length > 0, 'asked')
  await sleep(500)
  t.is((await room.members.getMembers()).length, 1, 'nobody added, nobody turned away')
})

test('a device whose extension failed to open answers no joins', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const store = new Corestore(dir)
  const error = console.error
  console.error = () => {}
  const account = new Account(store.namespace('account'), swarm, {
    identity: await newIdentity(),
    keysDir: dir + '-keys',
    extension: { open: () => Promise.reject(new Error('broken')) }
  })
  t.teardown(async () => {
    console.error = error
    await account.close()
    await store.close()
  })
  await account.ready()
  const roomId = await account.roomList.addRoom('Shared', { at: Date.now() })
  t.is(await account.rooms.get(roomId).admits(account.identity.key), null)
})

test('a room with no extension, or one that has no say, lets in as before', async (t) => {
  const swarms = await createSwarms(t, 2)
  const host = await openAccount(t, swarms[0], () => undefined)
  const joiner = await openAccount(t, swarms[1])
  const roomId = await host.account.roomList.addRoom('Open', { at: Date.now() })
  const invite = await host.account.rooms.get(roomId).getInvite()
  const joined = await joiner.account.roomList.joinRoom(invite)
  t.ok(joiner.account.rooms.has(joined))
})
