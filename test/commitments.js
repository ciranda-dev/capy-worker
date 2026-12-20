const { performance } = require('perf_hooks')
const test = require('brittle')
const path = require('path')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const createIPCHandler = require('../workers/lib/ipc')
const { createSwarms, newIdentity, storage } = require('./helpers')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, what = 'it') {
  const start = performance.now()
  while (!(await fn())) {
    if (performance.now() - start > 60000) throw new Error('timed out waiting for ' + what)
    await sleep(20)
  }
}

async function openAccount(t, swarm, identity) {
  const dir = await storage(t)
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    keysDir: dir + '-keys',
    secureDir: path.join(dir, 'secure')
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return account
}

test('should say what you owe and what is owed to you, across your rooms', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = await openAccount(t, swarmA, idA)
  const b = await openAccount(t, swarmB, idB)
  await a.roomList.setProfile({ name: 'ana', look: 0, status: '' })
  await b.roomList.setProfile({ name: 'bruno', look: 1, status: '' })
  const design = await a.addRoom('Design', { at: 1 })
  const sales = await a.addRoom('Sales', { at: 2 })
  const designB = await b.joinRoom((await a.getRooms()).find((r) => r.id === design).invite)
  const salesB = await b.joinRoom((await a.getRooms()).find((r) => r.id === sales).invite)
  await a.addRoom('Cabinet', { at: 3 }, { secure: true })
  await until(async () => (await a.getMembers(sales)).length === 2, 'bruno in sales')
  await until(async () => (await a.getMembers(design)).length === 2, 'bruno in design')

  await a.tasks.setTask(design, { title: 'Send the deck', owner: idA.hex })
  await a.tasks.setTask(sales, { title: 'Write the notes', owner: idA.hex })
  await a.tasks.setTask(design, { title: 'Review the API', owner: idB.hex })
  await b.tasks.setTask(salesB, { title: 'Call the bank', owner: idA.hex, due: '2027-01-10' })
  const done = await b.tasks.setTask(designB, { title: 'Done already', owner: idA.hex })
  await b.tasks.setTask(designB, { id: done, done: true })
  await until(async () => (await a.tasks.getCommitments()).owe.length === 3, 'the tasks')

  const { owe, owed } = await a.tasks.getCommitments()
  t.alike(
    owe.map((one) => [one.title, one.roomId, one.with, one.name]),
    [
      ['Call the bank', sales, idB.hex, 'bruno'],
      ['Send the deck', design, null, ''],
      ['Write the notes', sales, null, '']
    ],
    'the soonest due first, a task of your own to nobody'
  )
  t.alike(
    owed.map((one) => [one.title, one.with, one.name]),
    [['Review the API', idB.hex, 'bruno']]
  )

  const sent = []
  const handle = createIPCHandler({
    session: { requireAccount: () => b },
    write: (data) => sent.push(JSON.parse(data))
  })
  await until(async () => (await b.tasks.getCommitments()).owe.length === 1, 'his')
  await handle(JSON.stringify({ type: 'get-commitments' }))
  const reply = sent.pop()
  t.is(reply.type, 'commitments')
  t.alike(
    reply.owe.map((one) => [one.title, one.name]),
    [['Review the API', 'ana']]
  )
  t.alike(
    reply.owed.map((one) => one.title),
    ['Call the bank']
  )

  await b.leaveRoom(designB)
  await until(
    async () => (await a.tasks.getCommitments()).owed.length === 0,
    'bruno gone from design'
  )
})
