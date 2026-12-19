// Invisible, your online status hidden for as long as the status lasts, on every device
// of yours and after a restart too. Two people in a room on a testnet: what B sees of A while A
// is Invisible, what A's device sends meanwhile (nothing that says it's here), and what it says
// once A shows again
const test = require('brittle')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const PresenceHello = require('../workers/lib/presence-hello')
const { createSwarms, newIdentity } = require('./helpers')

const noop = () => {}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const READ_DELAY = 1000 // account-status.js: ms a read receipt waits before it's written

async function openAccount(t, swarm, { dir, identity, privacy } = {}) {
  dir = dir || (await t.tmp())
  const store = new Corestore(dir)
  const replicate = (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  }
  swarm.on('connection', replicate)
  for (const connection of swarm.connections) replicate(connection) // a restart, on the same swarm
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    privacy,
    keysDir: dir + '-keys'
  })
  const close = async () => {
    swarm.removeListener('connection', replicate)
    await account.close()
    await store.close()
  }
  t.teardown(close)
  await account.ready()
  return { account, dir, close }
}

// Resolves with the arguments of the next `name` event that passes `filter`
function next(emitter, name, filter = () => true) {
  return new Promise((resolve) => {
    emitter.on(name, function onevent(...args) {
      if (!filter(...args)) return
      emitter.removeListener(name, onevent)
      resolve(args)
    })
  })
}

async function until(fn, ms = 30000) {
  const start = Date.now()
  while (true) {
    const value = await fn()
    if (value) return value
    if (Date.now() - start > ms) throw new Error('Still not true after ' + ms + ' ms')
    await sleep(20)
  }
}

// A made a room and B is in it, each seeing the other online
async function twoPeople(t) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const first = await openAccount(t, swarmA, { identity: idA })
  const a = first.account
  const b = (await openAccount(t, swarmB, { identity: idB })).account
  await a.roomList.setProfile({ name: 'lia', look: 2, status: '' })
  await b.roomList.setProfile({ name: 'victor', look: 1, status: '' })
  const roomA = await a.roomList.addRoom('Design', { at: 1 })
  const roomB = await b.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  await until(() => onlineTo(b, roomB, idA.hex))
  await until(() => onlineTo(a, roomA, idB.hex))
  return { a, b, idA, idB, roomA, roomB, swarmA, swarmB, first }
}

const memberIn = async (account, roomId, key) =>
  (await account.members.getMembers(roomId)).find((member) => member.key === key)
const onlineTo = async (account, roomId, key) => (await memberIn(account, roomId, key))?.online
const hiddenFrom = async (account, roomId, key) => (await onlineTo(account, roomId, key)) === false

// Every hello B's presence takes in this room, as it came
function hellosTo(account, roomId) {
  const hellos = account._live.get(roomId).presence.hellos
  const said = []
  const take = hellos._applyHello.bind(hellos)
  hellos._applyHello = (hello, channel) => {
    said.push(hello)
    return take(hello, channel)
  }
  return said
}

// The message with this text once the account pushes it to its view (listening from now): with
// the message, or once its key came after it (messages-changed)
function arrives(account, roomId, text) {
  return new Promise((resolve) => {
    const look = (id, messages) => {
      const message = id === roomId && messages.find((one) => one.text === text)
      if (!message) return
      account.removeListener('messages', look)
      account.removeListener('messages-changed', look)
      resolve(message)
    }
    account.on('messages', look)
    account.on('messages-changed', look)
  })
}

test('should hide you from the room while Invisible, and say nothing that shows you', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  const hellos = hellosTo(b, roomB)
  let typing = 0
  b.on('typing', (id, keys) => id === roomB && keys.includes(idA.hex) && typing++)

  // A reads B's first message and goes Invisible before its receipt's moment comes
  const coming = arrives(a, roomA, 'first')
  await b.messages.addMessage(roomB, 'first', { at: 2 })
  const first = await coming
  a.readState.markRead(roomA, first.id)
  const picked = next(a, 'status', (state) => state.now === 'invisible')
  await a.readState.setStatus({ status: 'invisible' })
  const [state] = await picked
  t.alike(state, { status: 'invisible', until: 0, now: 'invisible' }, 'until you change it')
  t.is(a.showsOnline, false)
  await until(() => hiddenFrom(b, roomB, idA.hex))
  t.pass('B sees A as not connected')

  const mine = await memberIn(a, roomA, idA.hex)
  t.is(mine.online, false, 'your own row says hidden')
  t.is(mine.presence, 'invisible', 'and Invisible')
  t.absent(b._live.get(roomB).presence.statuses.has(idA.hex), 'no status shows for A')
  t.ok(hellos.length > 0)
  t.alike(hellos.at(-1), { key: null, proof: null }, 'the hello names nobody')
  t.absent(
    hellos.some((hello) => hello.status === 'invisible'),
    'and no word an older app would not know ever goes'
  )

  // No typing, no Seen, no "has it", while the messages still go
  a.transfers.typing(roomA)
  const toA = arrives(a, roomA, 'second')
  await b.messages.addMessage(roomB, 'second', { at: 3 })
  const second = await toA
  a.readState.markRead(roomA, second.id)
  const toB = arrives(b, roomB, 'still here, quietly')
  await a.messages.addMessage(roomA, 'still here, quietly', { at: 4 })
  const fromA = await toB
  t.is(fromA.from, idA.hex, 'what A sends arrives, signed by A')
  await sleep(READ_DELAY + 800)
  t.is(typing, 0, 'no typing')
  t.absent(await a.roomOpen._room(roomA).people.getReceipt(idA.key), 'no read receipt written')
  t.alike(await b.messages.getReceipts(roomB), {}, 'so B sees no Seen')
  t.ok(
    !((await b.messages.getDelivered(roomB))[idA.hex] >= second.id),
    'nor that A’s device has what came while hidden'
  )
  t.absent(a._live.get(roomA).presence.shown, 'named nowhere')

  // Active again: named, and what A read meanwhile is said now
  const back = next(
    b,
    'receipts',
    (id, receipts) => id === roomB && receipts[idA.hex] === second.id
  )
  const has = next(b, 'delivered', (id, map) => id === roomB && map[idA.hex] >= second.id)
  await a.readState.setStatus({ status: 'active' })
  await until(() => onlineTo(b, roomB, idA.hex))
  await back
  await has
  t.pass('B sees A again, A’s Seen of the newest it read and that it has them')
  t.is(hellos.at(-1).key, idA.hex)
  t.is(hellos.at(-1).status, 'active')
})

test('should show you in a call you join while Invisible, as Active, and hide you after', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  await a.readState.setStatus({ status: 'busy' })
  await until(async () => (await memberIn(b, roomB, idA.hex)).presence === 'busy')
  await a.readState.setStatus({ status: 'invisible', until: Date.now() + 60 * 60 * 1000 })
  await until(() => hiddenFrom(b, roomB, idA.hex))
  const hellos = hellosTo(b, roomB)

  const inCall = next(
    b,
    'call',
    (id, people) => id === roomB && people.some((p) => p.key === idA.hex)
  )
  a.calls.joinCall(roomA)
  await inCall
  t.pass('B has A in the call')
  t.ok(await onlineTo(b, roomB, idA.hex), 'joining shows A to the room while A is in it')
  t.is(
    (await memberIn(b, roomB, idA.hex)).presence,
    'active',
    'said Active, never Busy or a new word'
  )
  t.ok((await memberIn(a, roomA, idA.hex)).online, 'and A’s own row says so')
  t.ok(
    hellos.every((hello) => hello.status !== 'invisible' && hello.status !== 'busy'),
    'no hello said Invisible, nor the Busy it left'
  )

  let typing = 0
  b.on('typing', (id, keys) => id === roomB && keys.includes(idA.hex) && typing++)
  a.transfers.typing(roomA)
  await sleep(300)
  t.is(typing, 0, 'still no typing')

  await a.calls.leaveCall(roomA)
  await until(() => hiddenFrom(b, roomB, idA.hex))
  t.pass('out of the call, A is hidden again')
})

test('should end a timed Invisible by itself and show you again', async (t) => {
  const { a, b, idA, roomB } = await twoPeople(t)
  await a.readState.setStatus({ status: 'invisible', until: Date.now() + 3000 })
  t.is(a.statusNow, 'invisible')
  await until(() => hiddenFrom(b, roomB, idA.hex))
  const [state] = await next(a, 'status', (said) => said.now === 'active')
  t.alike(state, { status: 'active', until: 0, now: 'active' }, 'the picker checks Active again')
  t.ok(a.showsOnline)
  await until(() => onlineTo(b, roomB, idA.hex))
  t.pass('B sees A again once the hour (here a moment) is over')
})

test('should stay Invisible after a restart, hidden from the very first hello', async (t) => {
  const { a, b, idA, roomA, roomB, swarmA, first } = await twoPeople(t)
  await a.readState.setStatus({ status: 'invisible' })
  await until(() => hiddenFrom(b, roomB, idA.hex))

  // Every hello A's presences send from here on, and whether B ever names A
  const sent = []
  const hello = PresenceHello.prototype._hello
  PresenceHello.prototype._hello = function (channel) {
    if (this.presence.identity?.hex === idA.hex) sent.push(this.presence._shown)
    return hello.call(this, channel)
  }
  t.teardown(() => {
    PresenceHello.prototype._hello = hello
  })
  const presenceB = b._live.get(roomB).presence
  let named = 0
  presenceB.on('online', (online) => online.has(idA.hex) && named++)

  // Capy quits and starts again: the same store, the same swarm, B still there
  const gone = presenceB.peers === 0 ? null : next(presenceB, 'peers', (count) => count === 0)
  await first.close()
  await gone
  const again = (await openAccount(t, swarmA, { dir: first.dir, identity: idA })).account
  t.is(again.statusNow, 'invisible', 'the account kept Invisible')
  t.is(again._live.get(roomA).presence.visible, false, 'the room opened hidden')
  if (presenceB.peers === 0) await next(presenceB, 'peers', (count) => count > 0)
  await until(() => sent.length > 0)
  await sleep(1000)
  t.is(named, 0, 'B never named A, not for a moment')
  t.ok(
    sent.every((shown) => shown === false),
    'no hello of A’s named it (' + sent.length + ' sent)'
  )

  // And it is a pick like any other: Active shows A again
  await again.readState.setStatus({ status: 'active' })
  await until(() => onlineTo(b, roomB, idA.hex))
  t.pass('B sees A once A picks Active')
})
