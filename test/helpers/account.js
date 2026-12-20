const Corestore = require('corestore')
const Account = require('../../workers/lib/account')
const Dispatch = require('../../spec/dispatch')
const { localDateOf, localTimeOf } = require('../../workers/lib/schedule')
const { signable } = require('../../workers/lib/identity')
const { createSwarms, newIdentity, next, storage } = require('.')

async function openAccount(t, swarm, { dir, ready = true, identity = null, privacy } = {}) {
  dir = dir || (await storage(t))
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const keysDir = dir + '-keys'
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    privacy,
    keysDir
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  if (ready) await account.ready()
  return { account, store }
}

const once = (emitter, name) => new Promise((resolve) => emitter.once(name, resolve))

const nextTexts = (account, roomId) =>
  next(account, 'messages', (id) => id === roomId).then(([, messages]) =>
    messages.map((message) => message.text)
  )

async function twoPeople(t, { privacyA, privacyB } = {}) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = (await openAccount(t, swarmA, { identity: idA, privacy: privacyA })).account
  const b = (await openAccount(t, swarmB, { identity: idB, privacy: privacyB })).account
  await a.roomList.setProfile({ name: 'lia', look: 2, status: 'here' })
  await b.roomList.setProfile({ name: 'victor', look: 1, status: '' })
  const roomA = await a.roomList.addRoom('Design', { at: 1 })
  const roomB = await b.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  return { a, b, idA, idB, roomA, roomB, swarmA, swarmB }
}

const findKey = (members, key) => members.find((member) => member.key === key)

const callWith = (roomId, test) => (id, people) => id === roomId && test(people)

const findPerson = (people, key) => people.find((person) => person.key === key)

async function notesWhen(account, roomId, callId, check) {
  while (true) {
    const notes = await account.history.getNotes(roomId, callId)
    if (check(notes)) return notes
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const DAY = 86400000

function onNow(fields = {}, offset = -60000) {
  const at = Date.now() + offset
  return {
    title: 'Standup',
    date: localDateOf(at, 'UTC'),
    time: localTimeOf(at, 'UTC'),
    tz: 'UTC',
    minutes: 30,
    repeat: { freq: 'daily' },
    agenda: [
      { id: 'a', title: 'Yesterday', minutes: 5 },
      { id: 'b', title: 'Today', minutes: 5 },
      { id: 'c', title: 'Blockers', minutes: 5 }
    ],
    ...fields
  }
}

async function until(check, what = check.toString(), ms = 60000) {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

async function signedInto(room, route, kind, identity, fields) {
  const record = { ...fields, key: identity.key }
  record.proof = identity.sign(signable[kind](room.hex, record))
  await room.base.append(Dispatch.encode(route, record))
  await room.base.update()
}

const soon = (account) => {
  const now = Date.now()
  return account.meetings.getUpcoming({ from: now, to: now + 3 * DAY })
}

module.exports = {
  openAccount,
  once,
  nextTexts,
  twoPeople,
  findKey,
  callWith,
  findPerson,
  notesWhen,
  DAY,
  onNow,
  until,
  signedInto,
  soon
}
