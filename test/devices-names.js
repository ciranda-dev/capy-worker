const test = require('brittle')
const b4a = require('b4a')
const z32 = require('z32')
const crypto = require('hypercore-crypto')
const Dispatch = require('../spec/dispatch')
const { Identity, generateWords, signable, verify } = require('../workers/lib/identity')
const { record: shapes } = require('../workers/lib/checks')
const { redact } = require('../workers/lib/redact')
const { deviceCode, deviceLabel, typeOf, entryName, nicknameOf } = require('../workers/lib/devices')
const { createSwarms, waitFor } = require('./helpers')
const { secretsOf } = require('../workers/lib/feedback')
const { openSession, openAccount, eventually, labelOf } = require('./helpers/devices')

const RLO = String.fromCharCode(0x202e) // a right-to-left override, by its code point

// Every device is its type and a code from its writer key in the account, or the name the
// person gave it there, with the code; never the computer's or the phone's own name
test('should call a device by its type and a code from its key, never by a host name', (t) => {
  const key = b4a.alloc(32, 1)
  const code = z32.encode(key).slice(0, 6)
  t.is(deviceCode(key), code, 'z32, its first six characters')
  t.is(deviceCode(null), '')
  t.alike(
    ['darwin', 'win32', 'linux', 'ios', 'iossimulator', 'android', '', 'freebsd', null].map(typeOf),
    ['Mac', 'Windows', 'Linux', 'iPhone', 'iPhone', 'Android', 'Device', 'Device', 'Device']
  )
  // An Apple Watch, its simulator too
  t.alike(['watchos', 'watchossimulator', 'watch'].map(typeOf), ['Watch', 'Watch', 'Device'])
  t.is(deviceLabel({ key, platform: 'watchos' }), 'Watch · ' + code)
  t.is(deviceLabel({ key, platform: 'darwin' }), 'Mac · ' + code)
  t.is(deviceLabel({ key, platform: 'ios', nickname: 'Work phone' }), 'Work phone · ' + code)
  t.is(deviceLabel({ code: 'ybndrf', platform: 'win32' }), 'Windows · ybndrf', 'by its code')
  t.is(entryName({ key, platform: 'linux' }), 'Linux · ' + code, 'what an app before 1.0.12 shows')
  t.is(entryName({ key, platform: 'linux', nickname: 'Den' }), 'Den')
  const entry = { key, platform: 'android', origin: 'paired', at: 1, seen: 1 }
  t.ok(shapes.device({ ...entry, name: entryName(entry) }), 'which a 1.0.11 device takes')
  t.ok(shapes.device({ ...entry, name: entryName({ ...entry, nickname: 'x'.repeat(40) }) }))
  // A name the person gives: cleaned as every name, '' for none, never cut
  t.is(nicknameOf('  Work' + RLO + ' laptop\t'), 'Work laptop')
  t.is(nicknameOf(''), '', 'none')
  t.is(nicknameOf(' \n '), '')
  t.is(nicknameOf('x'.repeat(40)), 'x'.repeat(40))
  t.exception(() => nicknameOf('x'.repeat(41)), /at most 40 characters/)
  t.exception(() => nicknameOf(5), /must be text/)
})

test('should give its own entry from before 1.0.12 its label, once', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await Identity.from(generateWords())
  const { account } = await openAccount(t, swarm, {
    identity,
    origin: 'created',
    device: { platform: 'darwin' }
  })
  const key = account.base.local.key
  const entry = () => account.view.get('@capy/devices', { key })
  t.is((await entry()).name, labelOf(key), 'a new entry has its label')
  // As 1.0.11 wrote it: the computer's own name, from its host name
  const { removed, ...fields } = await entry()
  const old = { ...fields, name: 'Lias MacBook Pro' }
  old.proof = identity.sign(signable.device(old))
  await account.base.append(Dispatch.encode('@capy/set-device', old))
  await account.base.update()
  t.is((await entry()).name, 'Lias MacBook Pro', 'an entry from before 1.0.12')
  t.is(
    (await account.devices.getDevices())[0].name,
    labelOf(key),
    'never shown, even before it changes'
  )
  await account.devices._seen()
  const now = await entry()
  t.is(now.name, labelOf(key), 'written again with its label')
  t.is(now.at, old.at, 'as it came in')
  t.is(verify(now.proof, signable.device(now)), identity.hex, 'signed as ever')
  await account.devices._seen()
  const later = await entry()
  t.alike(later.proof, now.proof, 'once: then only `seen` changes')
  t.ok(later.seen >= now.seen)
  // One the person gave a name: its entry carries that name, and keeps it
  await account.devices.renameDevice(b4a.toString(key, 'hex'), 'Desk')
  t.is((await entry()).name, 'Desk')
  await account.base.append(Dispatch.encode('@capy/set-device', old)) // a replay of the old one
  await account.base.update()
  await account.devices._seen()
  t.is((await entry()).name, 'Desk', 'the name the person gave it, not the label')
  t.is((await account.devices.getDevices())[0].name, 'Desk · ' + deviceCode(key))
  // And one from 1.0.11 that said no platform gets this device's own
  const bare = { ...fields, name: 'Lias MacBook Pro', platform: '' }
  bare.proof = identity.sign(signable.device(bare))
  await account.base.append(Dispatch.encode('@capy/set-device', bare))
  await account.base.update()
  await account.devices._seen()
  t.alike([(await entry()).name, (await entry()).platform], ['Desk', 'darwin'])
})

test('should list a device let in by its label, whatever name its request gives', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await Identity.from(generateWords())
  const { account } = await openAccount(t, swarm, { identity, origin: 'created' })
  const key = crypto.randomBytes(32)
  const asked = {
    key,
    name: 'Lias-MacBook-Pro', // what an app before 1.0.12 sends: its host name
    platform: 'win-32!',
    at: 5,
    box: crypto.randomBytes(32),
    account: null
  }
  t.alike((await account.opener._letIn(asked)).key, account.base.key)
  const entry = await eventually(() => account.view.get('@capy/devices', { key }))
  t.is(entry.name, 'Windows · ' + deviceCode(key), 'its label, never the name it sent')
  t.is(entry.platform, 'win32')
  // What this device asks with: its label too, which an app before 1.0.12 keeps as it comes
  t.alike(account.opener._askingAs(key), { name: 'Device · ' + deviceCode(key), platform: '' })
})

test('should let the identity’s devices give a device a name, and nobody else', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await Identity.from(generateWords())
  const other = await Identity.from(generateWords())
  const { account } = await openAccount(t, swarm, {
    identity,
    origin: 'created',
    device: { platform: 'darwin' }
  })
  const hex = account.hex
  // A phone as 1.0.11 listed it: by the name it gave, from its host name
  const phone = {
    key: crypto.randomBytes(32),
    name: 'Lias iPhone',
    platform: 'ios',
    origin: 'paired',
    at: 10,
    seen: 10
  }
  phone.proof = identity.sign(signable.device(phone))
  await account.base.append(Dispatch.encode('@capy/set-device', phone))
  await account.base.update()
  const phoneHex = b4a.toString(phone.key, 'hex')
  const listed = async () => (await account.devices.getDevices()).find((d) => d.key === phoneHex)
  const code = deviceCode(phone.key)
  const shown = (device) => [device.name, device.code, device.nickname]
  t.alike(shown(await listed()), [labelOf(phone.key, 'ios'), code, ''], 'read: its label')
  t.ok(
    (await account.devices.deviceNames()).includes('Lias iPhone'),
    'which a bug report leaves out'
  )

  const changed = waitFor(account, 'devices', (list) => list.some((d) => d.nickname))
  await account.devices.renameDevice(phoneHex, '  Work' + RLO + ' phone ')
  await changed
  t.alike(shown(await listed()), ['Work phone · ' + code, code, 'Work phone'], 'cleaned')
  const entry = () => account.view.get('@capy/devices', { key: phone.key })
  t.is((await entry()).name, 'Work phone', 'its entry carries it, for an app before 1.0.12')
  t.is((await entry()).at, 10, 'as it came in')
  t.is(verify((await entry()).proof, signable.device(await entry())), identity.hex)
  t.ok((await account.devices.deviceNames()).includes('Work phone'))

  // Refused before anything is written
  await t.exception(account.devices.renameDevice(phoneHex, 'x'.repeat(41)), /at most 40/)
  await t.exception(account.devices.renameDevice('nope', 'x'), /device key/)
  await t.exception(account.devices.renameDevice('ab'.repeat(32), 'x'), /No such device/)
  await t.exception(account.devices.renameDevice(phoneHex, 7), /must be text/)
  const length = account.base.local.length
  await account.devices.renameDevice(phoneHex, 'Work phone')
  t.is(account.base.local.length, length, 'the same name again writes nothing')
  await account.devices.renameDevice(phoneHex, 'x'.repeat(40))
  await account.base.update()
  t.is((await listed()).nickname, 'x'.repeat(40), 'as long as a name may be')

  // In apply: this identity's only, for this account, for a device on the list, the newest one,
  // one clean line
  const named = (fields = {}, signer = identity, base = hex) => {
    const record = {
      device: phone.key,
      key: signer.key,
      name: 'Stolen',
      at: Date.now() + 60000,
      ...fields
    }
    record.proof = signer.sign(signable.deviceName(base, record))
    return record
  }
  const set = (record) => Dispatch.encode('@capy/set-device-name', record)
  await account.base.append([
    set(named({}, other)), // another identity's
    set({ ...named({}, other), key: identity.key }), // another identity's, said to be yours
    set(named({}, identity, 'ab'.repeat(32))), // signed for another account
    set(named({ at: 1 })), // older than the one there
    set(named({ name: 'two\nlines' })),
    set(named({ name: 'x'.repeat(41) })),
    set(named({ name: 'Ev' + RLO + 'il' })), // what turns a name around
    set(named({ device: crypto.randomBytes(32) })), // no such device
    set({ ...named(), proof: b4a.alloc(64) })
  ])
  await account.base.update()
  t.is((await listed()).nickname, 'x'.repeat(40), 'none of those counted')

  // '' takes it off: its label again, on the list and in its entry
  await account.devices.renameDevice(phoneHex, '')
  await account.base.update()
  t.alike(shown(await listed()), [labelOf(phone.key, 'ios'), code, ''])
  t.is((await entry()).name, labelOf(phone.key, 'ios'))
  // Nor before the account can be written in, nor without an identity
  Object.defineProperty(account.base, 'writable', { configurable: true, get: () => false })
  await t.exception(account.devices.renameDevice(phoneHex, 'Later'), /Still waiting/)
  delete account.base.writable
  const { account: none } = await openAccount(t, swarm)
  await t.exception(none.devices.renameDevice(phoneHex, 'x'), /need an identity/)
  // A removed device takes no name
  await account.devices.removeDevice(phoneHex)
  await t.exception(account.devices.renameDevice(phoneHex, 'Gone'), /No such device/)
  await account.base.append(set(named({ name: 'Gone' })))
  await account.base.update()
  t.is((await account.view.get('@capy/device-names', { device: phone.key })).name, '')
})

test('should leave this computer’s name and its devices’ old names out of a bug report', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const hostNames = ['Lias-MacBook-Pro.local', 'Lias MacBook Pro']
  const { session } = await openSession(t, swarm, { hostNames })
  const before = await secretsOf(session)
  t.ok(
    before.values.some((value) => value.text === hostNames[0]),
    'signed in or not'
  )
  session.newWords()
  await session.create({ name: 'lia', look: 2 })
  const account = session.requireAccount()
  const phone = {
    key: crypto.randomBytes(32),
    name: 'Lias iPhone', // as 1.0.11 listed it
    platform: 'ios',
    origin: 'paired',
    at: 10,
    seen: 10
  }
  phone.proof = account.identity.sign(signable.device(phone))
  await account.base.append(Dispatch.encode('@capy/set-device', phone))
  await account.base.update()
  const secrets = await secretsOf(session)
  const devices = secrets.values.filter((value) => value.label === '[device]').map((v) => v.text)
  t.ok(
    hostNames.every((name) => devices.includes(name)),
    'this computer’s host name'
  )
  t.ok(devices.includes('Lias iPhone'), 'a name an entry from before 1.0.12 holds')
  t.ok(devices.includes(labelOf(account.base.local.key)), 'and the labels')
  t.is(
    redact('no route to Lias-MacBook-Pro.local from Lias iPhone', secrets),
    'no route to [device] from [device]'
  )
})
