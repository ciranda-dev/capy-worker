const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Session = require('../workers/lib/session')
const Account = require('../workers/lib/account')
const Dispatch = require('../spec/dispatch')
const { Identity, generateWords, signable } = require('../workers/lib/identity')
const { Ask, WITHDRAW_FOR } = require('../workers/lib/devices')
const { createSwarms, waitFor, memoryWords, sleep } = require('./helpers')
const { SLOW, openSession, openAccount, eventually, labelOf, noop } = require('./helpers/devices')

// The writer a store gets in the account's place that has the name, as the ask used
async function localKey(store) {
  const Autobase = require('autobase')
  const local = Autobase.getLocalCore(store)
  await local.ready()
  const key = local.key
  await local.close()
  await store.close()
  return key
}

// An ask that nobody answers stays on the DHT after the device that made it is gone, and
// whoever answers it later wrote a device down that would never write
test('should not list as devices the asks this computer left behind', SLOW, async (t) => {
  const swarms = await createSwarms(t, 8)
  const first = await openSession(t, swarms[0], { name: 'Mac' })
  first.session.newWords()
  await first.session.create({ name: 'lia', look: 2 })
  const words = await first.session.getWords()
  await first.close()
  await swarms[0].destroy()

  // This computer, with nobody around: the words typed, then "Continue without my other
  // devices", and the app started again a few times
  let mac = await openSession(t, swarms[1], { name: 'Mac' })
  await mac.session.restore(words)
  const started = waitFor(mac.session, 'identity', (me) => me && mac.session.state === 'ready')
  mac.session.startFresh()
  await started
  const place = mac.session.account.location
  const places = new Set()
  for (let i = 2; i < 6; i++) {
    places.add(await mac.session.account.opener._mergeAt())
    await mac.close()
    await swarms[i - 1].destroy()
    mac = await openSession(t, swarms[i], { dir: mac.dir, words: mac.words, name: 'Mac' })
    await eventually(() => mac.session.state === 'ready')
  }
  t.is(places.size, 1, 'a merge asks from the same place at every start')
  t.is(mac.session.account.location, place)
  // Its own old writer asks, in the place it left: this device, not another one
  const account = mac.session.account
  t.ok(await account.opener._mine(account.base.local.key), 'the writer it has')
  t.ok(
    await account.opener._mine(await localKey(account.opener._storeAt(''))),
    'the one it asked with first'
  )
  t.absent(await account.opener._mine(crypto.randomBytes(32)), "and not someone else's")
  t.is((await account.devices.getDevices()).length, 1, 'one device, this one')

  // The first device comes back and takes the merge in: this device is on its list once
  const back = await openSession(t, swarms[6], {
    dir: first.dir,
    words: first.words,
    name: 'Mac'
  })
  const a = back.session.account
  await eventually(async () => (await a.devices.getDevices()).length >= 2)
  await eventually(() => b4a.equals(mac.session.account.base.key, a.base.key))
  const devices = await eventually(async () => {
    const list = await a.devices.getDevices()
    return list.length === 2 && list.every((device) => device.opened) && list
  })
  await sleep(8000) // the stale asks are heard by now
  t.is((await a.devices.getDevices()).length, 2, 'no copy of it that never opened')
  t.alike(
    devices.map((device) => device.name),
    devices.map((device) => labelOf(device.key))
  )
  // The merge place is a new one once a merge is done
  t.is(await mac.session.account.opener._mergeAt(), 'account-merge-1')
})

test('should remove the devices that never opened, and never this one', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await Identity.from(generateWords())
  const { account } = await openAccount(t, swarm, { identity, origin: 'created' })
  const letIn = (name, at, seen) => {
    const record = {
      key: crypto.randomBytes(32),
      name,
      platform: 'darwin',
      origin: 'paired',
      at,
      seen
    }
    record.proof = identity.sign(signable.device(record))
    return record
  }
  const ghosts = [letIn('Mac', 10, 10), letIn('Mac', 20, 20)]
  const phone = letIn('Phone', 30, 40) // let in, and wrote since
  await account.base.append(
    [...ghosts, phone].map((record) => Dispatch.encode('@capy/set-device', record))
  )
  const listed = await eventually(async () => {
    const list = await account.devices.getDevices()
    return list.length === 4 && list
  })
  t.is(listed.filter((device) => !device.opened).length, 2)

  t.is(await account.devices.removeUnopened(), 2, 'the two')
  const left = await account.devices.getDevices()
  t.alike(
    left.map((device) => [device.name, device.opened]),
    [
      [labelOf(phone.key), true],
      [labelOf(account.base.local.key, ''), true]
    ]
  )
  t.ok(
    left.some((device) => device.me),
    'this device stays'
  )
  t.is(await account.devices.removeUnopened(), 0, 'nothing left to remove')
})

// A second Capy on this computer (the same words, a store of its own) asks to merge and quits
// while the app is off: its ask must leave the DHT with it, or the app lets in a device that's gone
test(
  'should not list a second Capy on this computer that asked and quit before',
  SLOW,
  async (t) => {
    const swarms = await createSwarms(t, 4)
    const first = await openSession(t, swarms[0], { name: 'Mac' })
    first.session.newWords()
    await first.session.create({ name: 'lia', look: 2 })
    const words = await first.session.getWords()
    const own = first.session.account.base.local.key
    await first.close()
    await swarms[0].destroy()

    // The other Capy, on a store of its own, while the app is off: the words typed, on without
    // the other devices, so a fresh account that asks to merge into the app's; then it quits
    const dev = await openSession(t, swarms[1], { name: 'Mac' })
    await dev.session.restore(words)
    const started = waitFor(dev.session, 'identity', (me) => me && dev.session.state === 'ready')
    dev.session.startFresh()
    await started
    const merge = dev.session.account._merge
    await eventually(() => merge.candidates.every((candidate) => candidate.announced))
    await sleep(2000) // the ask is on the DHT
    await dev.close()
    await swarms[1].destroy()

    // The app comes up: it hears no ask, and lists only itself
    const back = await openSession(t, swarms[2], {
      dir: first.dir,
      words: first.words,
      name: 'Mac'
    })
    const a = back.session.account
    await sleep(8000) // what was left on the DHT is heard by now
    const devices = await a.devices.getDevices()
    t.is(devices.length, 1, 'one device: this one')
    t.ok(b4a.equals(b4a.from(devices[0].key, 'hex'), own))
    t.ok(devices[0].me)
  }
)

test('should take an unanswered ask off the DHT as it closes, and not wait long for it', async (t) => {
  const identity = await Identity.from(generateWords())
  const made = []
  const blind = {
    addCandidate() {
      const candidate = {
        paired: null,
        announced: false,
        withdrawn: 0,
        close: () => Promise.resolve(),
        _gc: () => {
          candidate.withdrawn++
          return made.length > 1 ? new Promise(noop) : Promise.resolve() // the second never ends
        }
      }
      made.push(candidate)
      return candidate
    }
  }
  const key = crypto.randomBytes(32)
  const quiet = new Ask(blind, identity, { key, name: 'Mac', platform: 'darwin' })
  await quiet.close()
  t.is(made[0].withdrawn, 0, 'never announced: nothing to take off')

  const asked = new Ask(blind, identity, { key, name: 'Mac', platform: 'darwin' })
  made[1].announced = true
  const start = Date.now()
  await asked.close()
  t.is(made[1].withdrawn, 1, 'announced and unanswered: taken off')
  const took = Date.now() - start
  t.ok(
    took >= WITHDRAW_FOR - 50 && took < WITHDRAW_FOR + 1000,
    'and a slow DHT holds the close up only so long'
  )

  const answered = new Ask(blind, identity, { key, name: 'Mac', platform: 'darwin' })
  made[2].announced = true
  made[2].paired = {}
  await answered.close()
  t.is(made[2].withdrawn, 0, 'answered: blind-pairing took it off already')
})

test('should take off the list by itself a device let in long ago that never opened', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await Identity.from(generateWords())
  const dir = await t.tmp()
  const letIn = (name, at, seen = at, origin = 'merged') => {
    const record = { key: crypto.randomBytes(32), name, platform: 'darwin', origin, at, seen }
    record.proof = identity.sign(signable.device(record))
    return record
  }
  const again0 = () => ({
    name: 'Mac',
    platform: 'darwin',
    at: Date.now(),
    box: crypto.randomBytes(32),
    account: null
  })
  const day = 24 * 60 * 60 * 1000
  const now = Date.now()
  const ghost = letIn('Mac', now - 2 * day) // asked, answered, never came
  const coming = letIn('Phone', now - 60 * 1000, now - 60 * 1000, 'paired') // just let in
  const laptop = letIn('Laptop', now - 3 * day, now - 2 * day) // let in, and opened since
  let store = new Corestore(dir)
  let account = new Account(store, swarm, { identity, origin: 'created', device: { name: 'Mac' } })
  await account.ready()
  await account.base.append(
    [ghost, coming, laptop].map((record) => Dispatch.encode('@capy/set-device', record))
  )
  await eventually(async () => (await account.devices.getDevices()).length === 4)
  await account.close()
  await store.close()

  // The next start (an upgrade to 1.0.8 too) tidies the list
  store = new Corestore(dir)
  account = new Account(store, swarm, { identity, origin: 'created', device: { name: 'Mac' } })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  const listed = await account.devices.getDevices()
  t.alike(
    listed.map((device) => [device.name, device.opened, device.me]),
    [
      [labelOf(laptop.key), true, false],
      [labelOf(coming.key), false, false],
      [labelOf(account.base.local.key, ''), true, true]
    ],
    'the one let in two days ago that never opened is gone; the one just let in stays'
  )
  const gone = await account.view.get('@capy/devices', { key: ghost.key })
  t.ok(gone.removed, 'removed, signed, as a removal from Settings is')

  // An ask of this store's own writer is never another device
  const own = { ...again0(), key: account.base.local.key }
  t.is(await account.opener._letIn(own), null, 'this device asking: not listed')

  // If that store asks again, it's let in anew
  const again = {
    ...ghost,
    at: Date.now(),
    box: crypto.randomBytes(32),
    account: crypto.randomBytes(32)
  }
  again.account[0] = 0xff // a fresh account, merging into this one
  t.ok(await account.opener._letIn(again), 'let in again')
  await eventually(async () => (await account.devices.getDevices()).length === 4)
})

// The maintainer asks: Settings → Devices lists only the devices of the identity signed in. Two
// identities on one computer, one after the other on the same storage, never see each other's
test("should never list another identity's devices, on the same storage", async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const store = new Corestore(dir)
  const words = memoryWords()
  const session = new Session(store, swarm, words, { device: { name: 'Mac', platform: 'darwin' } })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()

  // A signs up, and has a phone on its list
  session.newWords()
  await session.create({ name: 'ana', look: 1 })
  const wordsA = await session.getWords()
  const a = session.requireAccount()
  const identityA = a.identity
  const phone = {
    key: crypto.randomBytes(32),
    name: 'Phone',
    platform: 'ios',
    origin: 'paired',
    at: Date.now(),
    seen: Date.now() + 1
  }
  phone.proof = identityA.sign(signable.device(phone))
  await a.base.append(Dispatch.encode('@capy/set-device', phone))
  await eventually(async () => (await a.devices.getDevices()).length === 2)
  const macA = (await a.devices.getDevices()).find((device) => device.me).key
  await session.logout()

  // B signs up on the same storage
  session.newWords()
  await session.create({ name: 'bia', look: 2 })
  const wordsB = await session.getWords()
  const b = session.requireAccount()
  const listB = await b.devices.getDevices()
  t.is(listB.length, 1, "B's list: this computer, once")
  t.ok(listB[0].me)
  t.not(listB[0].key, macA, "this computer as B's device is not A's")
  t.absent(
    listB.some((device) => device.key === b4a.toString(phone.key, 'hex')),
    "and none of A's devices"
  )
  // A's records, even signed and written into B's account, are not B's: apply refuses them
  await b.base.append(Dispatch.encode('@capy/set-device', phone))
  await b.base.update()
  t.is((await b.devices.getDevices()).length, 1, "A's signature doesn't pass in B's account")
  t.absent(b4a.equals(b.base.key, a.base.key), 'two accounts')
  await session.logout()

  // A again, with its words: its own list, nothing of B
  await session.restore(wordsA)
  await eventually(() => session.state === 'ready')
  const again = session.requireAccount()
  const listA = await again.devices.getDevices()
  t.alike(
    listA.map((device) => [device.name, device.me]),
    [
      [labelOf(macA), true],
      [labelOf(phone.key, 'ios'), false]
    ],
    "A's list: this computer and A's phone"
  )
  t.is(listA.find((device) => device.me).key, macA, 'the same device of A as before')
  t.absent(
    listA.some((device) => device.key === listB[0].key),
    "and not this computer as B's device"
  )
  t.not(wordsA.join(' '), wordsB.join(' '))
})
