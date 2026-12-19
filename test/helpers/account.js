const Corestore = require('corestore')
const Account = require('../../workers/lib/account')
const Dispatch = require('../../spec/dispatch')
const { localDateOf, localTimeOf } = require('../../workers/lib/schedule')
const { signable } = require('../../workers/lib/identity')
const { createSwarms, newIdentity, next } = require('.')

// An account the way main.js builds one; listeners go on before ready, since an account
// that reopens its rooms pushes their messages while opening
async function openAccount(t, swarm, { dir, ready = true, identity = null, privacy } = {}) {
  dir = dir || (await t.tmp())
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const keysDir = dir + '-keys' // message keys, next to the store as main.js keeps them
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

// Resolves with the texts of the next messages the account pushes for a room
const nextTexts = (account, roomId) =>
  next(account, 'messages', (id) => id === roomId).then(([, messages]) =>
    messages.map((message) => message.text)
  )

// Two people with identities in one room: A made it, B joined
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

// Resolves once `check` passes on the notes of a call, as A sees them (records replicate)
async function notesWhen(account, roomId, callId, check) {
  while (true) {
    const notes = await account.history.getNotes(roomId, callId)
    if (check(notes)) return notes
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

// Scheduled meetings
const DAY = 86400000

// A daily standup in UTC that began a minute ago (or `offset` from now), half an hour long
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

async function until(check) {
  while (!(await check())) await new Promise((resolve) => setTimeout(resolve, 50))
}

// Appends a record to a room signed by `identity`, as another app would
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
