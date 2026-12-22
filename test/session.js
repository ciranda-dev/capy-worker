const test = require('brittle')
const fs = require('fs')
const path = require('path')
const Corestore = require('corestore')
const Session = require('../workers/lib/session')
const { generateWords } = require('../workers/lib/identity')
const { createSwarms, waitFor, memoryWords } = require('./helpers')
const request = globalThis.fetch || require('bare-fetch')

async function openSession(
  t,
  swarm,
  { dir, words = memoryWords(), ready = true, calendarsDir = null } = {}
) {
  const store = new Corestore(dir || (await t.tmp()))
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const session = new Session(store, swarm, words, { calendarsDir })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  if (ready) await session.ready()
  return { session, store, words }
}

test('should start with nobody on a new device', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session } = await openSession(t, swarm)
  t.is(session.me, null)
  t.is(session.account, null)
  t.exception(() => session.requireAccount(), /Log in first/)
  await t.exception(session.getWords(), /No identity on this device/)
  await t.execution(session.logout(), 'logging out with nobody in does nothing')
  t.is(session.wordlist.length, 2048)
})

test('should let a phone’s blob server go quiet in the background and listen again after', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session } = await openSession(t, swarm)
  await t.execution(session.suspend(), 'nobody signed in: nothing to suspend')
  t.is(await session.resume(), false, 'nor a blob server to move')
  session.newWords()
  await session.create({ name: 'lia', look: 0 })
  const server = session.account.blobServer
  const before = server.origin
  const answers = (origin) =>
    request(origin + '/?token=x').then(
      (res) => res.status,
      () => 'closed'
    )
  t.is(await answers(before), 403, 'it answers while Capy is in front')
  await session.suspend()
  const moved = await session.resume()
  t.is(moved, server.origin !== before, 'and it says whether it listens somewhere else now')
  t.is(await answers(server.origin), 403, 'it answers again')
})

test('should say the account is busy while a calendar on this device has an event now', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const { session } = await openSession(t, swarm, { calendarsDir: path.join(dir, 'calendars') })
  session.newWords()
  await session.create({ name: 'lia', look: 0 })
  const account = session.requireAccount()
  const at = (ms) => new Date(ms).toISOString().replace(/[-:]|\.\d+/g, '')
  const file = path.join(dir, 'work.ics')
  const event = [
    'BEGIN:VEVENT',
    'DTSTART:' + at(Date.now() - 3600000),
    'DURATION:PT2H',
    'END:VEVENT'
  ]
  await fs.promises.writeFile(file, ['BEGIN:VCALENDAR', ...event, 'END:VCALENDAR'].join('\r\n'))
  await session.calendars().add(file, 'Europe/Lisbon')
  t.is(account.calendarBusy, false)
  session.checkCalendar()
  while (!account.calendarBusy) await new Promise((resolve) => setTimeout(resolve, 50))
  t.pass('busy once it checks the calendar')
})

test('should create an identity from the words it showed', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session, words } = await openSession(t, swarm)
  await t.exception(session.create({ name: 'lia', look: 0 }), /No words to save yet/)

  const shown = session.newWords()
  t.is(shown.length, 24)
  t.not(session.newWords().join(' '), shown.join(' '), 'asking again gives new words')
  const latest = session.newWords()

  const identity = waitFor(session, 'identity')
  await session.create({ name: '  lia ', look: 2 })
  const me = await identity
  t.is(me.name, 'lia', 'trimmed')
  t.is(me.look, 2)
  t.is(me.status, '')
  t.is(me.tag, me.key.slice(0, 4))
  t.is(words.saved, latest.join(' '), 'the words are saved only now')
  t.alike(await session.getWords(), latest)
  await t.exception(session.create({ name: 'lia', look: 0 }), /No words to save yet/)
  session.newWords()
  await t.exception(session.create({ name: 'lia', look: 0 }), /Already logged in/)
})

test('should refuse a profile that breaks the rules', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session } = await openSession(t, swarm)
  session.newWords()
  await t.exception(session.create({ name: 'li', look: 0 }), /at least 3 characters/)
  await t.exception(session.create({ name: 'x'.repeat(25), look: 0 }), /at most 24/)
  await t.exception(session.create({ name: 'lia', look: 7 }), /one of the five looks/)
  await t.exception(session.setProfile({ name: 'lia', look: 0 }), /Log in first/)

  await session.create({ name: 'lia', look: 0 })
  await t.exception(
    session.setProfile({ name: 'lia', look: 0, status: 'x'.repeat(81) }),
    /at most 80 characters/
  )
  const changed = waitFor(session, 'identity')
  await session.setProfile({ name: 'lia ', look: 3, status: 'building capy' })
  const me = await changed
  t.is(me.name, 'lia')
  t.is(me.look, 3)
  t.is(me.status, 'building capy')
  t.is(me.clears, 0, 'a status with no time stays')

  await t.exception(
    session.setProfile({ name: 'lia', look: 3, status: 'lunch', clears: Date.now() - 1 }),
    /time still to come/
  )
  const clears = Date.now() + 60 * 60 * 1000
  const timed = waitFor(session, 'identity')
  await session.setProfile({ name: 'lia', look: 3, status: '🍜 Lunch', clears })
  t.alike([(await timed).status, session.me.clears], ['🍜 Lunch', clears], 'a status that clears')
  await session.setProfile({ name: 'lia2', look: 3, status: '🍜 Lunch' })
  t.is(session.account.profile.clears, clears, 'a rename keeps when the status clears')
  await session.setProfile({ name: 'lia', look: 3, status: '', clears: Date.now() - 1 })
  t.is(session.account.profile.clears, 0, 'no status, nothing to clear')
})

test('should log out, keep the rooms, and bring them back with the same words', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session, words } = await openSession(t, swarm)
  const mine = session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const room = await session.requireAccount().roomList.addRoom('Design', { at: 1 })
  const key = session.me.key

  const out = waitFor(session, 'identity')
  await session.logout()
  t.is(await out, null)
  t.is(words.saved, null, 'the words are gone from this device')
  t.is(session.account, null)

  session.newWords()
  await session.create({ name: 'victor', look: 0 })
  t.alike(await session.requireAccount().roomList.getRooms(), [], 'other words, no rooms')
  await session.logout()

  await t.exception(session.restore(mine.slice(1)), /Type all 24 words/)
  const back = waitFor(session, 'identity')
  await session.restore(mine)
  const me = await back
  t.is(me.key, key, 'the same identity')
  t.is(me.name, 'lia', 'its profile was still on this device')
  t.is((await session.requireAccount().roomList.getRooms())[0].id, room, 'and so were its rooms')
  await t.exception(session.restore(mine), /Already logged in/)
})

test('should log out once a room’s refresh ends with the room', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session } = await openSession(t, swarm)
  session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const account = session.requireAccount()
  const live = account._live.get(await account.roomList.addRoom('Design', { at: 1 }))
  let refreshed = false
  account.refresher._refresh = () =>
    new Promise((resolve) => live.room.once('close', () => setTimeout(resolve, 100))).then(() => {
      refreshed = true
    })
  live.push()
  await session.logout()
  t.ok(refreshed, 'it waited for the refresh the room’s close ended')
})

test('should open an account this device has at once, with no other device (12.14)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session, store } = await openSession(t, swarm)
  const mine = session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const room = await session.requireAccount().roomList.addRoom('Design', { at: 1 })
  await session.logout()

  let waited = 0
  session.on('identity', () => {
    if (session.state === 'pairing') waited++
  })
  await session.restore(mine)
  t.is(session.state, 'ready', 'open as soon as the words are in')
  t.is(waited, 0, 'it never waited for another device')
  t.is(session.account._ask, null, 'nor asked one')
  t.is((await session.requireAccount().roomList.getRooms())[0].id, room, 'its rooms are there')
  await session.logout()

  const other = generateWords()
  const { Identity } = require('../workers/lib/identity')
  const Account = require('../workers/lib/account')
  const ns = (identity) => store.namespace('identities').namespace(identity.hex)
  t.is(await Account.hasAccount(ns(await Identity.from(other))), false, 'nothing of it here')
  t.is(await Account.hasAccount(ns(await Identity.from(mine))), true, 'the one logged out is')
  await session.restore(other)
  t.is(session.state, 'pairing', 'a device with nothing of the account looks for the others')

  const ready = waitFor(session, 'identity', (me) => me && session.state === 'ready')
  session.startFresh()
  await ready
  await session.setProfile({ name: 'victor', look: 0 })
  await session.logout()
  await session.restore(other)
  t.is(session.state, 'ready', 'a fresh start opens again with no wait')
  t.is(session.me.name, 'victor')
})

test('should not know the name of an identity new to this device', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session } = await openSession(t, swarm)
  await session.restore(generateWords())
  t.is(session.state, 'pairing', 'it waits for another device of yours')
  const ready = waitFor(session, 'identity', (me) => me && session.state === 'ready')
  session.startFresh()
  await ready
  t.is(session.me.name, null, 'onboarding asks for one')
  t.is(session.me.look, 0)
  t.is(session.me.status, '')
})

test('should open with the words this device saved', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const words = generateWords()
  const { session } = await openSession(t, swarm, {
    words: memoryWords(' ' + words.join(' ') + '\n')
  })
  t.ok(session.me, 'logged in at start')
  t.alike(await session.getWords(), words)
})

test('should check nicknames against the people in my rooms', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = (await openSession(t, swarmA)).session
  const b = (await openSession(t, swarmB)).session
  t.alike(await b.checkName('lia'), { available: true, reason: null }, 'nobody to clash with yet')

  a.newWords()
  await a.create({ name: 'lia', look: 0 })
  b.newWords()
  await b.create({ name: 'victor', look: 1 })
  const room = await a.requireAccount().roomList.addRoom('Design', { at: 1 })
  await b
    .requireAccount()
    .roomList.joinRoom((await a.requireAccount().roomList.getRooms())[0].invite)
  t.ok(room)

  t.alike(await b.checkName('Lia'), { available: true, reason: null }, 'names are not unique')
  t.alike(await b.checkName('li'), { available: false, reason: 'short' })
  t.alike(await b.checkName('x'.repeat(25)), { available: false, reason: 'long' })
  t.alike(await b.checkName('victor'), { available: true, reason: null }, 'my own')
})

test('should pass the privacy switches to the account, now and after a login', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session } = await openSession(t, swarm)
  session.setPrivacy({ readReceipts: false, typing: true })
  session.newWords()
  await session.create({ name: 'lia', look: 0 })
  t.alike(session.account.privacy, {
    readReceipts: false,
    typing: true,
    online: true,
    linkPreviews: false,
    downloads: true
  })
  session.setPrivacy({ online: false, linkPreviews: true, downloads: false })
  t.alike(session.account.privacy, {
    readReceipts: true,
    typing: true,
    online: false,
    linkPreviews: true,
    downloads: false
  })
})

test('should pass on what its account says', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session } = await openSession(t, swarm)
  session.newWords()
  await session.create({ name: 'lia', look: 0 })
  const members = waitFor(session, 'members')
  const update = waitFor(session, 'update')
  const room = await session.requireAccount().roomList.addRoom('Design', { at: 1 })
  t.is(await members, room, 'members of the new room')
  await update
  t.pass('room events reach whoever listens to the session')
})
