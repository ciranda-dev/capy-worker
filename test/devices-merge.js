const test = require('brittle')
const b4a = require('b4a')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const BlindPairing = require('blind-pairing')
const Dispatch = require('../spec/dispatch')
const { Identity, generateWords, signable } = require('../workers/lib/identity')
const { Answer, inviteOf, removalOf } = require('../workers/lib/devices')
const { createSwarms, waitFor, sleep } = require('./helpers')
const {
  Request,
  SLOW,
  openSession,
  openAccount,
  eventually,
  labelOf,
  textsOf,
  hasText,
  roomsOpen,
  requestFor
} = require('./helpers/devices')

// fn() until it doesn't throw, for up to ms
async function retry(fn, ms = 40000) {
  const start = Date.now()
  while (true) {
    try {
      return await fn()
    } catch (err) {
      if (Date.now() - start > ms) throw err
      await sleep(50)
    }
  }
}

test(
  'should start fresh with no other device around, and merge when one shows up',
  SLOW,
  async (t) => {
    const [swarmA, swarmB, swarmA2] = await createSwarms(t, 3)
    const first = await openSession(t, swarmA, { name: 'Desk' })
    first.session.newWords()
    await first.session.create({ name: 'lia', look: 2 })
    const words = await first.session.getWords()
    const design = await first.session.requireAccount().roomList.addRoom('Design', { at: 1 })
    await first.close() // A is off
    await swarmA.destroy()

    const sb = (await openSession(t, swarmB, { name: 'Laptop' })).session
    await sb.restore(words)
    t.is(sb.state, 'pairing')
    const started = waitFor(sb, 'identity', (me) => me && sb.state === 'ready')
    sb.startFresh()
    await started
    t.is(sb.me.name, null, 'nothing came from A')
    const garden = await sb.requireAccount().roomList.addRoom('Garden', { at: 2 })
    await sb.requireAccount().messages.addMessage(garden, 'made on B', { at: Date.now() })

    // A comes back: B moves into A's account, with its room
    const sa = (await openSession(t, swarmA2, { dir: first.dir, words: first.words })).session
    const a = sa.requireAccount()
    await eventually(async () => (await a.roomList.getRooms()).length === 2)
    const b = await eventually(() => {
      const account = sb.account
      return account.opened && b4a.equals(account.base.key, a.base.key) && account
    })
    await eventually(roomsOpen(b, 2))
    t.alike(
      (await b.roomList.getRooms()).map((room) => room.name),
      ['Design', 'Garden']
    )
    await eventually(roomsOpen(a, 2))
    await eventually(hasText(a, garden, 'made on B'))
    const devices = await eventually(async () => {
      const list = await a.devices.getDevices()
      return list.length === 2 && list
    })
    t.is(devices[1].name, labelOf(devices[1].key), 'B is on the list')
    t.is(sb.me.name, 'lia', "and has A's profile")
    await eventually(() => b.roomOpen._room(design).base.writable)
    await b.messages.addMessage(design, 'from B', { at: Date.now() })
    await eventually(hasText(a, design, 'from B'))
  }
)

test('should merge two fresh starts into the account with the smaller key', SLOW, async (t) => {
  const [swarmB, swarmD] = await createSwarms(t, 2)
  const words = generateWords()
  const sb = (await openSession(t, swarmB, { name: 'Laptop' })).session
  const sd = (await openSession(t, swarmD, { name: 'Phone' })).session
  await sb.restore(words)
  await swarmB.flush() // on the DHT before the other one looks
  await sd.restore(words)
  const both = Promise.all([
    waitFor(sb, 'identity', (me) => me && sb.state === 'ready'),
    waitFor(sd, 'identity', (me) => me && sd.state === 'ready')
  ])
  sb.startFresh()
  sd.startFresh()
  await both
  // They merge any moment now, and whatever either is doing then fails once: the view says so,
  // and you try again
  await retry(() => sb.setProfile({ name: 'ana', look: 1 }))
  await retry(() => sd.setProfile({ name: 'ana', look: 4 }))
  const one = await retry(() => sb.requireAccount().roomList.addRoom('One', { at: 1 }))
  const two = await retry(() => sd.requireAccount().roomList.addRoom('Two', { at: 2 }))

  const same = await eventually(() => {
    const [x, y] = [sb.account, sd.account]
    return x.opened && y.opened && b4a.equals(x.base.key, y.base.key) && x
  })
  await eventually(roomsOpen(sb.account, 2))
  await eventually(roomsOpen(sd.account, 2))
  t.ok(same.rooms.has(one) && same.rooms.has(two), 'both rooms on both')
  t.is(sd.me.look, sb.me.look, 'one profile')
})

test('should refuse a device without the words, even with your invite', async (t) => {
  const [swarmA, swarmX, swarmY] = await createSwarms(t, 3)
  const sa = (await openSession(t, swarmA)).session
  sa.newWords()
  await sa.create({ name: 'lia', look: 2 })
  const a = sa.requireAccount()
  const invite = inviteOf(sa.identity.pairingSecret) // as if it leaked

  // Someone with other words asks on your invite, signing as themselves
  const stranger = await Identity.from(generateWords())
  const blind = new BlindPairing(swarmX)
  t.teardown(() => blind.close())
  const { request } = requestFor(stranger, invite)
  blind.addCandidate({
    invite: invite.invite,
    userData: c.encode(Request, request),
    onadd: () => t.fail('a stranger was answered')
  })
  // And someone with other words restores them: nobody answers them either
  const sx = (await openSession(t, swarmY)).session
  await sx.restore(generateWords())
  await sleep(3000)
  t.is(sx.state, 'pairing', 'still waiting, alone')
  t.is((await a.devices.getDevices()).length, 1, 'nobody was let in')
})

test('should not let a member of a room pass for your device or remove it', async (t) => {
  const [swarmA, swarmC] = await createSwarms(t, 2)
  const [idA, idC] = [await Identity.from(generateWords()), await Identity.from(generateWords())]
  const a = (await openAccount(t, swarmA, { identity: idA, origin: 'created' })).account
  const c = (await openAccount(t, swarmC, { identity: idC, origin: 'created' })).account
  const roomA = await a.roomList.addRoom('Design', { at: 1 })
  const roomC = await c.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  const rc = c.roomOpen._room(roomC)
  await eventually(async () => (await rc.base.view.find('@capy/claims', {}).toArray()).length === 2)
  const deviceA = a.base.local.key
  const writerA = a.roomOpen._room(roomA).base.local.key
  const hex = rc.hex

  const claim = (fields, signer) => {
    const record = {
      key: rc.base.local.key,
      identity: idC.key,
      device: c.base.local.key,
      since: 1,
      ...fields
    }
    record.proof = signer.sign(signable.claim(hex, record))
    return Dispatch.encode('@capy/claim-writer', record)
  }
  await rc.base.append([
    // C's writer claims to be A's device, signed by C
    claim({ identity: idA.key, device: deviceA }, idC),
    // C claims A's writer as C's
    claim({ key: writerA }, idC),
    // C's writer, which came in with C's signed join, claims to be A's device with a
    // claim A signed (as if C held A's identity too): its join says otherwise
    claim({ identity: idA.key, device: deviceA }, idA),
    // A removal that isn't even shaped as one
    Dispatch.encode('@capy/remove-device', {
      ...removalOf(idC, hex, deviceA, Date.now()),
      device: b4a.alloc(3)
    }),
    // C removes A's device, as C and as A
    Dispatch.encode('@capy/remove-device', removalOf(idC, hex, deviceA, Date.now())),
    Dispatch.encode('@capy/remove-device', {
      ...removalOf(idC, hex, deviceA, Date.now()),
      key: idA.key
    }),
    // A device record, which only an account takes, and plain garbage
    Dispatch.encode('@capy/set-device', {
      key: deviceA,
      name: 'x',
      platform: '',
      origin: 'paired',
      at: 1,
      seen: 1,
      proof: b4a.alloc(64)
    }),
    b4a.from('garbage')
  ])
  await rc.base.update()
  const claims = await rc.base.view.find('@capy/claims', {}).toArray()
  t.alike(
    claims.map((record) => b4a.toString(record.identity, 'hex')).sort(),
    [idA.hex, idC.hex].sort(),
    'one claim each, as they wrote them'
  )
  const mine = claims.find((record) => b4a.equals(record.key, writerA))
  t.alike(mine.device, deviceA, "A's writer is still A's device")

  await a.messages.addMessage(roomA, 'still writing', { at: Date.now() })
  await eventually(hasText(c, roomC, 'still writing'))
  await c.messages.addMessage(roomC, 'and C too', { at: Date.now() })
  await eventually(hasText(a, roomA, 'and C too'))
  t.pass('nobody was removed')

  // A removing a device it has no writer for in the room writes nothing there
  const before = a.roomOpen._room(roomA).base.local.length
  await a.roomOpen._room(roomA).members.removeDevice(crypto.randomBytes(32), Date.now())
  t.is(a.roomOpen._room(roomA).base.local.length, before)
})

test('should skip what breaks the rules in the account, and never stop on it', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await Identity.from(generateWords())
  const other = await Identity.from(generateWords())
  const { account } = await openAccount(t, swarm, { identity, origin: 'created' })
  const hex = account.hex
  const device = (fields, signer = identity) => {
    const record = {
      key: crypto.randomBytes(32),
      name: 'x',
      platform: '',
      origin: 'paired',
      at: 1,
      seen: 1,
      ...fields
    }
    record.proof = signer.sign(signable.device(record))
    return record
  }
  const stranger = device({}, other)
  await account.base.append([
    b4a.from('garbage'),
    Dispatch.encode('@capy/add-message', { id: 'x', text: 'not here' }),
    Dispatch.encode('@capy/set-device', stranger), // another identity's device
    Dispatch.encode('@capy/set-device', { ...device({}), proof: b4a.alloc(64) }),
    // Signed, but a name of two lines: two signed records could be cut from one
    Dispatch.encode('@capy/set-device', device({ name: 'Desk\nPhone' })),
    Dispatch.encode('@capy/remove-device', removalOf(other, hex, account.base.local.key, 5)),
    Dispatch.encode('@capy/remove-device', removalOf(identity, hex, crypto.randomBytes(32), 5)),
    Dispatch.encode('@capy/remove-device', {
      ...removalOf(identity, hex, account.base.local.key, 5),
      key: other.key
    }),
    Dispatch.encode('@capy/remove-device', {
      ...removalOf(identity, 'ab'.repeat(32), account.base.local.key, 5)
    })
  ])
  await account.base.update()
  t.alike(
    (await account.devices.getDevices()).map((d) => d.me),
    [true],
    'only this device, untouched'
  )
  t.ok(account.base.writable)
  const room = await account.roomList.addRoom('Still works', { at: 1 })
  t.ok(room, 'and the account goes on')

  // A device that removes itself while it's the only one stays a writer: Autobase never
  // removes the last indexer
  const [mine] = await account.devices.getDevices()
  const self = account.base.local.key
  const removed = waitFor(account, 'removed')
  await account.base.append(
    Dispatch.encode('@capy/remove-device', removalOf(identity, hex, self, mine.at))
  )
  await removed
  t.ok(account.base.writable, 'still a writer')
  await account.devices._seen()
  t.ok(account.removed, 'off the list, so it says no more when it was last open')
  // In a room the same: its last writer stays one
  const r = account.roomOpen._room(room)
  await r.base.append(
    Dispatch.encode('@capy/remove-device', removalOf(identity, r.hex, self, mine.at))
  )
  await r.base.update()
  t.ok(r.base.writable)
  t.is((await r.base.view.find('@capy/claims', {}).toArray()).length, 0, 'its claim is gone')
})

test('should go on here when the device that let it in went away first', SLOW, async (t) => {
  const [swarmA, swarmF, swarmB, swarmB2] = await createSwarms(t, 4)
  const first = await openSession(t, swarmA)
  first.session.newWords()
  await first.session.create({ name: 'lia', look: 1 })
  const words = await first.session.getWords()
  const a = first.session.requireAccount()
  const theirs = { key: a.base.key, encryptionKey: a.base.encryptionKey }
  await first.close()
  await swarmA.destroy()
  // A device of yours that answers with the account and goes away before it adds this one
  const blind = new BlindPairing(swarmF)
  t.teardown(() => blind.close())
  const answer = new Answer(blind, await Identity.from(words), () => theirs)
  t.teardown(() => answer.close())

  const opened = await openSession(t, swarmB, { name: 'Laptop' })
  const sb = opened.session
  await sb.restore(words)
  t.is(sb.state, 'pairing')
  await eventually(() => sb.account.base && b4a.equals(sb.account.base.key, theirs.key))
  t.ok(sb.account.pairing, 'let in, never made a writer')
  await answer.close()
  await opened.close()
  await swarmB.destroy()

  // At the next start it still can't write there, and goes on here instead
  const again = await openSession(t, swarmB2, { dir: opened.dir, words: opened.words })
  const s2 = again.session
  t.is(s2.state, 'pairing', 'waiting to write')
  const ready = waitFor(s2, 'identity', (me) => me && s2.state === 'ready')
  s2.startFresh()
  await ready
  const b = s2.requireAccount()
  t.ok(b.base.writable)
  t.unlike(b.base.key, theirs.key, 'an account of its own')
  t.ok(await b.roomList.addRoom('Mine', { at: 1 }), 'that takes rooms')
})

test('should go on here when a merge was let in and its device went away', SLOW, async (t) => {
  const [swarmA, swarmB, swarmF] = await createSwarms(t, 3)
  const first = await openSession(t, swarmA)
  first.session.newWords()
  await first.session.create({ name: 'lia', look: 1 })
  const words = await first.session.getWords()
  const a = first.session.requireAccount()
  const theirs = { key: a.base.key, encryptionKey: a.base.encryptionKey }
  await first.close()
  await swarmA.destroy()

  // B starts fresh with nobody around, and makes a room
  const sb = (await openSession(t, swarmB, { name: 'Laptop' })).session
  await sb.restore(words)
  const started = waitFor(sb, 'identity', (me) => me && sb.state === 'ready')
  sb.startFresh()
  await started
  const fresh = sb.requireAccount()
  const garden = await fresh.roomList.addRoom('Garden', { at: 1 })
  await fresh.messages.addMessage(garden, 'made on B', { at: Date.now() })
  const left = fresh.location

  // A device of yours lets the merge in, and goes away before B can write in the account
  const blind = new BlindPairing(swarmF)
  t.teardown(() => blind.close())
  const answer = new Answer(blind, await Identity.from(words), () => theirs)
  t.teardown(() => answer.close())
  const moved = await eventually(() => sb.account !== fresh && sb.account.pairing && sb.account)
  t.ok(b4a.equals(moved.base.key, theirs.key), 'moved into theirs, waiting to write')
  t.exception(() => sb.requireAccount(), /Still waiting/)
  await answer.close()

  const ready = waitFor(sb, 'identity', (me) => me && sb.state === 'ready')
  sb.startFresh()
  await ready
  const b = sb.requireAccount()
  t.ok(b.base.writable)
  t.not(b.location, left, 'a new place of the store')
  t.alike(
    (await b.roomList.getRooms()).map((room) => room.name),
    ['Garden'],
    'with the room it had'
  )
  t.alike(await textsOf(b, garden), ['made on B'])
})
