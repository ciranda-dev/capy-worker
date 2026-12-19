const test = require('brittle')
const b4a = require('b4a')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const Dispatch = require('../spec/dispatch')
const { Identity, generateWords, signable } = require('../workers/lib/identity')
const { removalOf } = require('../workers/lib/devices')
const { createSwarms, waitFor, sleep } = require('./helpers')
const {
  LATER,
  SLOW,
  openSession,
  openAccount,
  eventually,
  labelOf,
  textsOf,
  hasText,
  roomsOpen,
  noop
} = require('./helpers/devices')

test('should remove a device: it can write no more, and it logs out', SLOW, async (t) => {
  const [swarmA, swarmB, swarmB2, swarmB3] = await createSwarms(t, 4)
  const sa = (await openSession(t, swarmA)).session
  sa.newWords()
  await sa.create({ name: 'lia', look: 2 })
  const words = await sa.getWords()
  const a = sa.requireAccount()
  const room = await a.roomList.addRoom('Design', { at: 1 })

  const opened = await openSession(t, swarmB, { name: 'Laptop' })
  await opened.session.restore(words)
  await waitFor(opened.session, 'identity', (me) => me && opened.session.state === 'ready')
  const b = opened.session.requireAccount()
  await eventually(roomsOpen(b, 1))
  await eventually(() => b.roomOpen._room(room).base.writable)
  await b.messages.addMessage(room, 'before', { at: Date.now() })
  await eventually(hasText(a, room, 'before'))
  const { key: device, at: cameIn } = (await a.devices.getDevices()).find((d) => !d.me)
  await eventually(async () => {
    const claims = await a.roomOpen._room(room).base.view.find('@capy/claims', {}).toArray()
    return claims.length === 2
  })

  // B, cut off, writes; A removes it meanwhile. That write was made while B was still in, so
  // it may count: the two are concurrent, and Autobase may order either one first
  await swarmB.destroy()
  const writer = b.roomOpen._room(room).base.local.key
  await b.messages.addMessage(room, 'written offline', { at: Date.now() })
  const length = b.roomOpen._room(room).base.local.length
  await opened.close()
  await t.exception(a.devices.removeDevice('nope'), /device key/)
  await t.exception(
    a.devices.removeDevice(b4a.toString(a.base.local.key, 'hex')),
    /log out instead/
  )
  await t.exception(a.devices.removeDevice('ab'.repeat(32)), /No such device/)
  await a.devices.removeDevice(device)
  t.alike(
    (await a.devices.getDevices()).map((d) => d.name),
    [labelOf(a.base.local.key)],
    'off the list'
  )
  await t.exception(a.devices.removeDevice(device), /No such device/, 'already removed')
  const claims = await a.roomOpen._room(room).base.view.find('@capy/claims', {}).toArray()
  t.is(claims.length, 1, 'its writer in the room is gone too')

  // B comes back as it was (an account on its own, which doesn't log out): it learns it was
  // removed, from the account and from the room, and can write in neither
  const idB = await Identity.from(words)
  const storeB = new Corestore(opened.dir)
  swarmB2.on('connection', (connection) => {
    connection.on('error', noop)
    if (!storeB.closing) storeB.replicate(connection)
  })
  const raw = new Account(storeB.namespace('identities').namespace(idB.hex), swarmB2, {
    identity: idB
  })
  await raw.ready()
  const core = a.roomOpen._room(room).store.get({ key: writer })
  await core.ready()
  await eventually(() => core.length >= length)
  await core.close()
  await eventually(() => raw.removed)
  // (Autobase drops its local writer on its next update, maybe after the view says so)
  t.ok(await eventually(() => !raw.base.writable), 'no longer a writer of the account')
  const length0 = raw.base.local.length
  await raw.devices._seen()
  t.is(raw.base.local.length, length0, 'it notes nothing more on the list')
  // The race: removed while it read the list, so what it read still has it (the view answers
  // nothing here): it checks again before writing, instead of throwing out of its open
  const view = raw.view
  const get = view.get
  view.get = () => Promise.resolve(null)
  await raw.devices._seen()
  view.get = get
  t.is(raw.base.local.length, length0, 'nor when its removal lands while it reads the list')
  // Or while the append waits for the update that removes it: writable when asked, then not
  let asked = 0
  view.get = () => Promise.resolve(null)
  Object.defineProperty(raw.base, 'writable', { configurable: true, get: () => asked++ === 0 })
  await raw.devices._seen()
  t.is(raw.base.local.length, length0, 'nor when it lands while the append waits')
  // Still writable, as it says, an append that fails is an error
  Object.defineProperty(raw.base, 'writable', { configurable: true, get: () => true })
  await t.exception(raw.devices._seen(), /Not writable/)
  delete raw.base.writable
  view.get = get
  await eventually(() => !raw.roomOpen._room(room).base.writable)
  // Out of the room, it claims nothing there, and asks nobody to take it back: it's out of the
  // account too
  const writes = raw.roomOpen._room(room).base.local.length
  await raw.roomOpen._claim(raw.roomOpen._room(room))
  t.is(raw.roomOpen._room(room).base.local.length, writes, 'no claim written')
  t.is(raw.roomOpen._room(room)._asking, null, 'nobody asked')
  // Nor a read receipt, which would fail with nobody to tell (and take the worker down)
  raw.readState.markRead(room, '999999999999999-ffffffff')
  await sleep(1200)
  t.is(raw.roomOpen._room(room).base.local.length, writes, 'no receipt written')
  raw.roomOpen._room(room).waitToWrite = 0 // a write says why it can't, rather than Autobase's words
  await t.exception(
    raw.messages.addMessage(room, 'one more', { at: Date.now() }),
    /let this device in/
  )
  await t.exception(raw.roomList.addRoom('Mine', { at: 9 }), /writable/i)
  await raw.close()
  await storeB.close()
  await swarmB2.destroy()

  // Opened by the app with the words it kept, it logs out
  const again = await openSession(t, swarmB3, { dir: opened.dir, words: opened.words })
  t.is(again.session.state, 'none', 'logged out')
  t.is(again.words.saved, null, 'the words are gone from it')

  // The words typed again bring it back, as a new device
  await again.session.restore(words)
  await waitFor(again.session, 'identity', (me) => me && again.session.state === 'ready')
  const b3 = again.session.requireAccount()
  await eventually(roomsOpen(b3, 1))
  await eventually(() => b3.roomOpen._room(room).base.writable)
  await b3.messages.addMessage(room, 'back again', { at: Date.now() })
  await eventually(hasText(a, room, 'back again'))
  t.is((await a.devices.getDevices()).length, 2, 'listed again')

  // The removal, replayed in the room by anyone in it, removes B no more: it came back anew
  const ra = a.roomOpen._room(room)
  const replay = removalOf(sa.identity, ra.hex, b4a.from(device, 'hex'), cameIn)
  await ra.base.append(Dispatch.encode('@capy/remove-device', replay))
  await ra.base.update()
  await b3.messages.addMessage(room, 'still here', { at: Date.now() })
  await eventually(hasText(a, room, 'still here'))
})

test('should keep a removed device out until another one lets it back in', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await Identity.from(generateWords())
  const { account } = await openAccount(t, swarm, { identity, origin: 'created' })
  const record = {
    key: crypto.randomBytes(32),
    name: 'Phone',
    platform: 'ios',
    origin: 'paired',
    at: 10,
    seen: 10
  }
  record.proof = identity.sign(signable.device(record))
  await account.base.append(Dispatch.encode('@capy/set-device', record))
  const hex = b4a.toString(record.key, 'hex')
  const phantom = await eventually(async () =>
    (await account.devices.getDevices()).find((d) => d.key === hex)
  )
  t.absent(phantom.opened, 'let in, never opened here')
  const again = { ...record, box: crypto.randomBytes(32), account: null }
  t.alike(
    (await account.opener._letIn(again)).key,
    account.base.key,
    'its request again: same answer'
  )
  t.is(await account.opener._letIn({ ...again, at: 9 }), null, 'an older one: a replay')
  await account.devices.removeDevice(hex)
  t.absent((await account.devices.getDevices()).some((d) => d.key === hex))

  // Its last record, written again by anyone, doesn't bring it back
  await account.base.append(Dispatch.encode('@capy/set-device', record))
  await account.base.update()
  t.absent(
    (await account.devices.getDevices()).some((d) => d.key === hex),
    'a replayed record'
  )
  // The same request again is a replay: refused
  const asked = { ...record, box: crypto.randomBytes(32), account: null }
  t.is(await account.opener._letIn(asked), null, 'a request seen before')
  // A merge from this same account isn't taken (from another, it would be: this one began
  // with the identity)
  t.is(await account.opener._letIn({ ...asked, at: 11, account: account.base.key }), null)
  const back = await account.opener._letIn({ ...asked, at: 11 })
  t.alike(back.key, account.base.key, 'a newer request lets it back in')
  await eventually(async () => (await account.devices.getDevices()).some((d) => d.key === hex))
  // The removal, replayed, removes it no more: it names the device as it was before
  await account.base.append(
    Dispatch.encode('@capy/remove-device', removalOf(identity, account.hex, record.key, 10))
  )
  await account.base.update()
  t.ok(
    (await account.devices.getDevices()).some((d) => d.key === hex),
    'a replayed removal'
  )
})

test('should start anew where a removed device comes back and nobody lets it in', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const words = generateWords()
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const identity = await Identity.from(words)
  const first = new Account(store.namespace('me'), swarm, { identity, origin: 'created' })
  await first.ready()
  const [mine] = await first.devices.getDevices()
  const self = removalOf(identity, first.hex, first.base.local.key, mine.at)
  await first.base.append(Dispatch.encode('@capy/remove-device', self))
  await eventually(() => first.removed)
  const before = first.base.key
  await first.close()

  const again = new Account(store.namespace('me'), swarm, {
    identity: await Identity.from(words),
    pair: true,
    rejoin: true
  })
  const opening = again.ready()
  await eventually(() => again.pairing)
  again.opener.startFresh()
  await opening
  t.ok(again.location.startsWith('account-'), 'in a new place of the store')
  t.unlike(again.base.key, before, 'a new account')
  t.ok(again.base.writable)
  t.ok((await again.devices.getDevices())[0].opened, 'started here: opened')
  await again.close()
})

test(
  'should erase a removed device, which starts over when the words are typed again',
  SLOW,
  async (t) => {
    const [swarmA, swarmB, swarmC, swarmA2, swarmA3] = await createSwarms(t, 5)
    const first = await openSession(t, swarmA)
    const sa = first.session
    sa.newWords()
    await sa.create({ name: 'lia', look: 2 })
    const words = await sa.getWords()
    const a = sa.requireAccount()
    const design = await a.roomList.addRoom('Design', { at: 1 })
    const notes = await a.roomList.addRoom('Notes', { at: 2 }) // only lia is in it
    await a.messages.addMessage(notes, 'just me', { at: Date.now() })
    const sc = (await openSession(t, swarmC)).session
    sc.newWords()
    await sc.create({ name: 'victor', look: 1 })
    const c = sc.requireAccount()
    const designC = await c.roomList.joinRoom(
      (await a.roomList.getRooms()).find((r) => r.id === design).invite
    )
    await a.messages.addMessage(design, 'hello victor', { at: Date.now() })
    await eventually(hasText(c, designC, 'hello victor'))
    // and victor's own room, which he keeps going
    const team = await c.roomList.addRoom('Team', { at: 3 })
    const teamInvite = (await c.roomList.getRooms()).find((r) => r.id === team).invite
    const teamA = await a.roomList.joinRoom(teamInvite)
    await c.messages.addMessage(team, 'hello lia', { at: Date.now() })
    await eventually(hasText(a, teamA, 'hello lia'))

    // Her laptop comes in, removes the desk, and is never seen again
    const second = await openSession(t, swarmB, { name: 'Laptop' })
    await second.session.restore(words)
    await waitFor(second.session, 'identity', (me) => me && second.session.state === 'ready')
    const b = second.session.requireAccount()
    await eventually(roomsOpen(b, 3))
    await eventually(() => b.roomOpen._room(design).base.writable)
    const desk = (await b.devices.getDevices()).find((device) => !device.me)
    const removed = waitFor(sa, 'removed')
    await b.devices.removeDevice(desk.key)
    const info = await removed
    t.is(sa.state, 'none', 'the desk heard')
    t.ok(info.erased, 'and erased what it kept of the account (1.0.12)')
    t.is(info.by, labelOf(b.base.local.key), 'it knows who removed it, by its label')
    t.is(first.words.saved, null, 'its words too')
    await second.close()
    await swarmB.destroy()
    await first.close()
    await swarmA.destroy()

    // The words typed again on the desk: with nobody to ask it goes on here, with nothing: what it
    // had is gone, and it starts over in a new generation of the identity's namespace
    const back = await openSession(t, swarmA2, { dir: first.dir, words: first.words })
    const s2 = back.session
    t.is(s2.state, 'none')
    await s2.restore(words)
    t.is(s2.state, 'pairing', 'it looks for your other devices first')
    const ready = waitFor(s2, 'identity', (me) => me && s2.state === 'ready')
    s2.startFresh()
    await ready
    const a2 = s2.requireAccount()
    t.ok(a2.base.writable, 'an account it writes in')
    t.is(s2.me.name, null, 'no profile here any more')
    t.alike(await a2.roomList.getRooms(), [], 'no rooms either')
    t.alike(
      (await a2.devices.getDevices()).map((device) => device.me),
      [true],
      'on its own list'
    )
    // An invite brings a room back, from the people in it (victor's, which he keeps going: the
    // rooms her devices kept going wait for one of them to be online again, or a blind peer)
    const rejoined = await a2.roomList.joinRoom(teamInvite)
    await eventually(hasText(a2, rejoined, 'hello lia'))

    // From now on it opens as any device does
    await back.close()
    await swarmA2.destroy()
    const third = await openSession(t, swarmA3, { dir: first.dir, words: first.words })
    t.is(third.session.state, 'ready', 'no asking at the next start')
    t.is((await third.session.requireAccount().roomList.getRooms()).length, 1)
  }
)

test(
  'should go on with its rooms where a removed device that could not erase comes back and none of yours is around',
  SLOW,
  async (t) => {
    const [swarmA, swarmB, swarmC, swarmA2, swarmA3] = await createSwarms(t, 5)
    const first = await openSession(t, swarmA)
    const sa = first.session
    sa.newWords()
    await sa.create({ name: 'lia', look: 2 })
    const words = await sa.getWords()
    const a = sa.requireAccount()
    const design = await a.roomList.addRoom('Design', { at: 1 })
    const notes = await a.roomList.addRoom('Notes', { at: 2 }) // only lia is in it
    await a.messages.addMessage(notes, 'just me', { at: Date.now() })
    const sc = (await openSession(t, swarmC)).session
    sc.newWords()
    await sc.create({ name: 'victor', look: 1 })
    const c = sc.requireAccount()
    const designC = await c.roomList.joinRoom(
      (await a.roomList.getRooms()).find((r) => r.id === design).invite
    )
    await a.messages.addMessage(design, 'hello victor', { at: Date.now() })
    await eventually(hasText(c, designC, 'hello victor'))
    await a.contactBook.setContact(sc.me.key, { verified: true })

    // Her laptop comes in, removes the desk, and is never seen again
    const second = await openSession(t, swarmB, { name: 'Laptop' })
    await second.session.restore(words)
    await waitFor(second.session, 'identity', (me) => me && second.session.state === 'ready')
    const b = second.session.requireAccount()
    await eventually(roomsOpen(b, 2))
    await eventually(() => b.roomOpen._room(design).base.writable)
    const desk = (await b.devices.getDevices()).find((device) => !device.me)
    // An erase that can't run on the desk: it logs out as before, the data staying
    const logout = sa.logout.bind(sa)
    sa.logout = (opts) => (opts?.erase ? Promise.reject(new Error('no erase here')) : logout(opts))
    const removed = waitFor(sa, 'removed')
    await b.devices.removeDevice(desk.key)
    const info = await removed
    t.is(info.erased, false, 'the erase did not run')
    t.is(sa.state, 'none', 'the desk heard, and forgot the words')
    await second.close()
    await swarmB.destroy()
    await first.close()
    await swarmA.destroy()

    // The words typed again on the desk: it asks to come back, and with nobody to ask it goes
    // on here, with what it has
    const back = await openSession(t, swarmA2, { dir: first.dir, words: first.words })
    const s2 = back.session
    t.is(s2.state, 'none')
    await s2.restore(words)
    t.is(s2.state, 'pairing', 'it looks for your other devices first')
    const leaving = s2.account.location
    const ready = waitFor(s2, 'identity', (me) => me && s2.state === 'ready')
    s2.startFresh()
    await ready
    const a2 = s2.requireAccount()
    t.ok(a2.base.writable, 'an account it writes in')
    t.not(a2.location, leaving, 'in a new place of the store')
    t.is(s2.me.name, 'lia', 'its profile')
    t.alike(
      (await a2.roomList.getRooms()).map((room) => room.name),
      ['Design', 'Notes'],
      'its rooms'
    )
    t.alike(await textsOf(a2, notes), ['just me'], 'with their messages')
    t.ok(a2.contacts.get(sc.me.key)?.verified, 'and who it verified')
    t.alike(
      (await a2.devices.getDevices()).map((device) => device.me),
      [true],
      'on its own list'
    )
    // Where the laptop took its writer out, the room's members let it back in
    await eventually(() => a2.roomOpen._room(design).base.writable)
    await a2.messages.addMessage(design, 'back on the desk', { at: Date.now() })
    await eventually(hasText(c, designC, 'back on the desk'))
    const onC = (await c.messages.getOlder(designC, LATER)).find(
      (m) => m.text === 'back on the desk'
    )
    t.is(onC.from, s2.me.key, 'as lia')
    // What it already brought isn't brought again
    const length = a2.base.local.length
    await a2.opener._import(leaving)
    t.is(a2.base.local.length, length, 'nothing new to bring')

    // From now on it opens as any device does
    await back.close()
    await swarmA2.destroy()
    const third = await openSession(t, swarmA3, { dir: first.dir, words: first.words })
    t.is(third.session.state, 'ready', 'no asking at the next start')
    t.is((await third.session.requireAccount().roomList.getRooms()).length, 2)
  }
)
