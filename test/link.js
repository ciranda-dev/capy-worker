const AccountDevices = require('../workers/lib/account-devices')
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const BlindPairing = require('blind-pairing')
const Corestore = require('corestore')
const fs = require('fs')
const path = require('path')
const Session = require('../workers/lib/session')
const { DeviceLink, LinkRequest, inviteOf, linkOf } = require('../workers/lib/link')
const { MemoryDeviceFile, DeviceFile, savedOf } = require('../workers/lib/devicefile')
const { signedIn, revokedOf, revocationOf } = require('../workers/lib/lineage')
const { Ask, deviceLabel } = require('../workers/lib/devices')
const { verify, signable, generateWords } = require('../workers/lib/identity')
const Dispatch = require('../spec/dispatch')
const { createSwarms, waitFor, memoryWords } = require('./helpers')

// Adding a device without the words: a link made on the device that keeps them,
// used once by a new device, which is added only once the person there accepts it
const SLOW = { timeout: 180000 }
const LATER = 'z'
// What every device calls the account's device with this writer (hex) and platform
const labelOf = (hex, platform) => deviceLabel({ key: b4a.from(hex, 'hex'), platform })

async function openSession(t, swarm, opts = {}) {
  const dir = opts.dir || (await t.tmp())
  const store = new Corestore(dir)
  const onconnection = (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  }
  swarm.on('connection', onconnection)
  const words = opts.words || memoryWords()
  const deviceFile = opts.deviceFile || new MemoryDeviceFile()
  const session = new Session(store, swarm, words, {
    device: { platform: opts.platform || 'darwin' },
    keysDir: dir + '-keys',
    deviceFile
  })
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    swarm.removeListener('connection', onconnection)
    await session.close()
    await store.close()
  }
  t.teardown(close)
  await session.ready()
  return { session, store, words, deviceFile, dir, close }
}

async function eventually(check, ms = 60000) {
  const start = Date.now()
  while (true) {
    const value = await check()
    if (value) return value
    if (Date.now() - start > ms) throw new Error('Still not true after ' + ms + ' ms')
    await sleep(50)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const stateOf = (emitter, event, state) => waitFor(emitter, event, (view) => view.state === state)

// (a room still opening here has no messages yet)
const textsOf = async (account, roomId) =>
  (await account.messages.getOlder(roomId, LATER).catch(() => [])).map((message) => message.text)

// A words device, with a name and a room
async function wordsDevice(t, swarm) {
  const opened = await openSession(t, swarm, { name: 'Desk' })
  opened.session.newWords()
  await opened.session.create({ name: 'lia', look: 2 })
  return opened
}

test('should make a device link that only the device with the words can make', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const a = await wordsDevice(t, swarm)
  const account = a.session.requireAccount()
  const made = account.links.createDeviceLink()
  t.ok(made.link.startsWith('capy://device/'), 'a capy:// link, never a web page')
  t.ok(made.size > 20 && made.rows.length === made.size, 'and its QR code, drawn here')
  t.ok(made.expires > Date.now() + 9 * 60 * 1000, 'for 10 minutes')
  t.ok(inviteOf(made.link), 'it reads back')
  t.ok(inviteOf('  CAPY://DEVICE/' + made.link.slice(14).toUpperCase() + ' '), 'in any case')
  t.is(inviteOf('capy://join/' + made.link.slice(14)), null, 'a room invite is no device link')
  t.is(inviteOf('capy://device/not-z32!'), null)
  t.is(inviteOf(42), null)
  t.is(account.links.deviceLinkState().state, 'open')
  // A second link replaces the first, which ends
  const again = account.links.createDeviceLink()
  t.not(again.link, made.link)
  account.links.cancelDeviceLink()
  t.is(account.links.deviceLinkState().state, 'cancelled')
  t.exception(() => account.links.answerDeviceLink(true), /No device is waiting/)
})

test('should add a device without the words once the person accepts it', SLOW, async (t) => {
  const [swarmA, swarmB, swarmB2, swarmC] = await createSwarms(t, 4)
  const a = await wordsDevice(t, swarmA)
  const sa = a.session
  const accountA = sa.requireAccount()
  const design = await accountA.roomList.addRoom('Design', { at: 1 })
  await accountA.messages.addMessage(design, 'before the phone', { at: Date.now() })
  const { link } = accountA.links.createDeviceLink()

  const deviceFile = new MemoryDeviceFile()
  const b = await openSession(t, swarmB, { name: 'Lia’s Phone', platform: 'ios', deviceFile })
  const sb = b.session
  t.is(sb.state, 'none')
  await t.exception(sb.linkDevice('capy://join/abc'), /That isn’t a device link/)
  const asked = stateOf(sa, 'device-link', 'asked')
  const linking = waitFor(sb, 'link-status', (view) => view.state === 'asked')
  await sb.linkDevice(link)
  t.is(sb.state, 'linking')
  const request = await asked
  // The new device by its type, never by a name it gives (the session gives none)
  t.is(request.name, 'iPhone', 'the request says what the new device is')
  t.is(request.platform, 'ios')
  t.is(request.code, '', 'no code before it has a writer')
  const waiting = await linking
  const deskKey = b4a.toString(accountA.base.local.key, 'hex')
  const desk0 = labelOf(deskKey, 'darwin')
  t.is(waiting.other.name, desk0, 'and the new device knows whom to accept it on, by its label')
  t.is(waiting.other.code, desk0.slice(-6))
  t.alike(waiting.device, { name: 'iPhone', platform: 'ios', code: '' })
  t.absent(sb.identity, 'nothing of the account came before Accept')
  t.is(deviceFile.saved, null)

  const ready = waitFor(sb, 'identity', (me) => me && sb.state === 'ready')
  accountA.links.answerDeviceLink(true)
  await ready
  t.is(sb.me.key, sa.me.key, 'the same identity')
  t.is(sb.me.words, false, 'without the words')
  t.is(b.words.saved, null, 'no words file here')
  t.ok(deviceFile.saved, 'its own key is in its device file instead')
  t.is(sa.me.words, true)
  await eventually(() => accountA.links.deviceLinkState().state === 'added')

  // The list says what each one is
  const devices = await eventually(async () => {
    const list = await accountA.devices.getDevices()
    return list.length === 2 && list.every((device) => device.opened) && list
  })
  const phone = devices.find((device) => !device.me)
  t.is(phone.name, labelOf(phone.key, 'ios'), 'its type and the code from its writer')
  t.ok(phone.name.startsWith('iPhone · '))
  t.is(phone.platform, 'ios')
  t.alike([phone.words, phone.linked, phone.by, phone.current], [false, true, desk0, true])
  t.alike(phone.byLabel, { platform: 'darwin', code: desk0.slice(-6), nickname: '' })
  t.is(accountA.links.deviceLinkState().code, phone.code, 'the dialog says its code once added')
  const desk = devices.find((device) => device.me)
  t.alike([desk.words, desk.linked, desk.by], [true, false, null], 'the desk keeps the words')

  // The rooms come over, and the phone writes as you
  const accountB = sb.requireAccount()
  await eventually(async () => (await accountB.roomList.getRooms()).length === 1)
  await eventually(async () => (await textsOf(accountB, design)).includes('before the phone'))
  await eventually(() => accountB.rooms.get(design)?.base?.writable)
  await accountB.messages.addMessage(design, 'from the phone', { at: Date.now() })
  await eventually(async () => (await textsOf(accountA, design)).includes('from the phone'))
  const fromPhone = (await accountA.messages.getOlder(design, LATER)).find(
    (m) => m.text === 'from the phone'
  )
  t.ok(fromPhone.mine && fromPhone.verified, 'its signature is yours, from its own key')
  t.exception(() => accountB.links.createDeviceLink(), /from the device that keeps your 24 words/)

  // The link worked once: another device that uses it hears so
  const c = await openSession(t, swarmC, { name: 'Thief' })
  const used = stateOf(c.session, 'link-status', 'used')
  await c.session.linkDevice(link)
  await used
  t.absent(c.session.identity, 'nothing came to it')

  // A restart opens it from its device file, no words, no asking
  await b.close()
  await swarmB.destroy()
  const back = await openSession(t, swarmB2, { dir: b.dir, deviceFile })
  t.is(back.session.state, 'ready')
  t.is(back.session.me.key, sa.me.key)
  t.is(back.session.me.words, false)
})

test('should add nobody when the person declines, and say so on both', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await wordsDevice(t, swarmA)
  const accountA = a.session.requireAccount()
  const { link } = accountA.links.createDeviceLink()
  const b = await openSession(t, swarmB, { name: 'Laptop' })
  const asked = stateOf(a.session, 'device-link', 'asked')
  const declined = stateOf(b.session, 'link-status', 'declined')
  await b.session.linkDevice(link)
  await asked
  accountA.links.answerDeviceLink(false)
  await declined
  t.is(accountA.links.deviceLinkState().state, 'declined')
  t.absent(b.session.identity)
  t.is(b.deviceFile.saved, null)
  t.is((await accountA.devices.getDevices()).length, 1, 'nobody was added')
})

test(
  'should refuse both devices when a second one uses the link while one waits',
  SLOW,
  async (t) => {
    const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
    const a = await wordsDevice(t, swarmA)
    const accountA = a.session.requireAccount()
    const { link } = accountA.links.createDeviceLink()
    const b = await openSession(t, swarmB, { name: 'Laptop' })
    const c = await openSession(t, swarmC, { name: 'Copied link' })
    const asked = stateOf(a.session, 'device-link', 'asked')
    await b.session.linkDevice(link)
    await asked
    const two = stateOf(a.session, 'device-link', 'two')
    const bTold = stateOf(b.session, 'link-status', 'two')
    const cTold = stateOf(c.session, 'link-status', 'two')
    await c.session.linkDevice(link)
    await two
    await bTold
    await cTold
    t.pass('both refused, and each said so')
    t.exception(() => accountA.links.answerDeviceLink(true), /No device is waiting/)
    t.is((await accountA.devices.getDevices()).length, 1)
  }
)

test('should end a link after its time, and a cancelled one says so', SLOW, async (t) => {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const a = await wordsDevice(t, swarmA)
  const blind = new BlindPairing(swarmA, { poll: 5000 })
  t.teardown(() => blind.close())
  const short = new DeviceLink(blind, swarmA, {
    name: 'Desk',
    platform: 'darwin',
    admit: () => Promise.reject(new Error('no')),
    secrets: () => ({ identity: a.session.identity.key, pairingSecret: crypto.randomBytes(32) }),
    linkFor: 1500
  })
  t.teardown(() => short.close())
  await stateOf(short, 'state', 'expired')
  t.pass('the link ran out')
  // A device that uses it later hears so, from the link itself (no asking)
  const b = await openSession(t, swarmB, { name: 'Laptop' })
  const expired = stateOf(b.session, 'link-status', 'expired')
  await b.session.linkDevice(short.link)
  await expired

  // Cancel link: a device that uses it hears it was cancelled
  const accountA = a.session.requireAccount()
  const { link } = accountA.links.createDeviceLink()
  accountA.links.cancelDeviceLink()
  const c = await openSession(t, swarmC, { name: 'Later' })
  const cancelled = stateOf(c.session, 'link-status', 'cancelled')
  await c.session.linkDevice(link)
  await cancelled
  t.pass('cancelled on the other device')
})

test('should go through phase B over a real connection, and decline there', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const blindA = new BlindPairing(swarmA, { poll: 5000 })
  const blindB = new BlindPairing(swarmB, { poll: 5000 })
  t.teardown(() => blindA.close())
  t.teardown(() => blindB.close())
  const words = new DeviceLink(blindA, swarmA, {
    name: 'Desk',
    platform: 'darwin',
    admit: () => Promise.reject(new Error('no')),
    secrets: () => ({ identity: crypto.randomBytes(32), pairingSecret: crypto.randomBytes(32) })
  })
  t.teardown(() => words.close())
  const request = new LinkRequest(blindB, swarmB, words.link, { name: 'Laptop', platform: 'linux' })
  t.teardown(() => request.close())
  const asked = stateOf(request, 'state', 'asked')
  request.start()
  await asked
  t.is(words.state, 'asked', 'phase B went through, over a Noise connection between the two')
  t.exception(() => new LinkRequest(blindB, swarmB, 'nope', {}), /That isn’t a device link/)
  t.exception(() => request.retry(), /Nothing to try again/)
  // Declined, and a late accept does nothing
  words.decline()
  await stateOf(request, 'state', 'declined')
  t.exception(() => words.accept(), /No device is waiting/)
})

test('should remove a linked device for good: its lineage refused everywhere', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await wordsDevice(t, swarmA)
  const sa = a.session
  const accountA = sa.requireAccount()
  const design = await accountA.roomList.addRoom('Design', { at: 1 })
  const { link } = accountA.links.createDeviceLink()
  const b = await openSession(t, swarmB, { name: 'Phone', platform: 'android' })
  const sb = b.session
  const asked = stateOf(sa, 'device-link', 'asked')
  await sb.linkDevice(link)
  await asked
  const ready = waitFor(sb, 'identity', (me) => me && sb.state === 'ready')
  accountA.links.answerDeviceLink(true)
  await ready
  const accountB = sb.requireAccount()
  await eventually(async () => (await accountB.roomList.getRooms()).length === 1)
  await eventually(() => accountB.rooms.get(design)?.base?.writable)
  const lineage = sb.identity.lineage
  const signer = sb.identity
  const phone = (
    await eventually(async () => {
      const list = await accountA.devices.getDevices()
      return list.length === 2 && list
    })
  ).find((device) => !device.me)

  // Removed from the desk: the phone erases what it kept, and says who removed it
  const removed = waitFor(sb, 'removed')
  const reset = waitFor(sb, 'pin-reset')
  await accountA.devices.removeDevice(phone.key)
  const info = await removed
  const desk = labelOf(b4a.toString(accountA.base.local.key, 'hex'), 'darwin')
  t.is(info.by, desk, 'who removed it, by its label')
  t.alike(info.byLabel, { platform: 'darwin', code: desk.slice(-6), nickname: '' })
  t.ok(info.erased && info.at > 0)
  t.is((await reset).why, 'erased', 'its PIN goes with the erased copy')
  t.absent(sb.identity, 'signed out')
  t.is(b.deviceFile.saved, null, 'its device file is gone')
  t.is((await accountA.devices.getDevices()).length, 1)

  // Every 1.0.12 device refuses that lineage now: in the account and in the room
  const room = accountA.roomOpen._room(design)
  await eventually(async () => (await revokedOf(room.base.view, sa.identity.key)).length === 1)
  const data = 'anything at all'
  const proof = signer.sign(data)
  t.is(verify(proof, data), sa.me.key, 'a valid proof of yours, as a 1.0.11 device sees it')
  t.absent(await signedIn(accountA.view, proof, data, sa.me.key), 'refused in the account')
  t.absent(await signedIn(room.base.view, proof, data, sa.me.key), 'refused in the room')
  const own = sa.identity.sign(data)
  t.ok(await signedIn(room.base.view, own, data, sa.me.key), 'the words device still signs')
  t.ok((await revokedOf(accountA.view, sa.identity.key))[0].equals(lineage))
  // Its presence proof proves nobody: it isn't you in a call, and gets no message keys
  const live = accountA._live.get(design)
  await eventually(() => live.presence.revoked.size === 1)
  t.pass('presence knows the lineage')
})

test('should reset a PIN with the words, or with another device’s approval', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await wordsDevice(t, swarmA)
  const sa = a.session
  const words = await sa.getWords()
  const accountA = sa.requireAccount()
  await t.exception(sa.checkPinWords(words.slice().reverse()), /don’t open this account/)
  await t.exception(sa.checkPinWords(['not', 'words']), /don’t open this account/)
  const reset = waitFor(sa, 'pin-reset')
  await sa.checkPinWords(words)
  t.alike(await reset, { why: 'proof', by: null }, 'the words check out, and are never kept')

  // A linked device asks; the words device approves
  const { link } = accountA.links.createDeviceLink()
  const b = await openSession(t, swarmB, { name: 'Phone' })
  const sb = b.session
  const asked = stateOf(sa, 'device-link', 'asked')
  await sb.linkDevice(link)
  await asked
  const ready = waitFor(sb, 'identity', (me) => me && sb.state === 'ready')
  accountA.links.answerDeviceLink(true)
  await ready
  await t.exception(sb.checkPinWords(await sa.getWords().then((w) => w.slice(1))), /don’t/)

  const asks = waitFor(sa, 'pin-resets', (list) => list.length === 1)
  const sent = await sb.askPinReset()
  const { expires, devices } = sent
  const desk = labelOf(b4a.toString(accountA.base.local.key, 'hex'), 'darwin')
  const phone = labelOf(b4a.toString(sb.requireAccount().base.local.key, 'hex'), 'darwin')
  t.ok(expires > Date.now())
  t.alike(devices, [desk], 'the devices that can answer, by their labels')
  t.alike(sent.labels, [{ platform: 'darwin', code: desk.slice(-6), nickname: '' }])
  t.is(sent.name, phone, 'and what this one is called')
  t.is(sent.label.code, phone.slice(-6))
  const [ask] = await asks
  t.is(ask.name, phone)
  t.alike([ask.platform, ask.code, ask.nickname], ['darwin', phone.slice(-6), ''])
  await t.exception(accountA.links.approvePinReset('00'.repeat(32)), /No such ask/)
  const approved = waitFor(sb, 'pin-reset')
  await accountA.links.approvePinReset(ask.nonce)
  t.alike(await approved, { why: 'proof', by: desk }, 'approved on the desk')
  await t.exception(accountA.links.approvePinReset(ask.nonce), /No such ask/, 'once')
  await eventually(async () => (await accountA.links.getPinResets()).length === 0)
  // A device can't approve its own
  t.ok(await sb.askPinReset())
  const own = await eventually(async () => (await accountA.links.getPinResets())[0])
  await t.exception(sb.requireAccount().links.approvePinReset(own.nonce), /No such ask/)
  sb.stopPinReset()
})

// A words device and a phone linked from it, both ready
async function linkedPair(t, swarms, { phone = 'Phone' } = {}) {
  const a = await wordsDevice(t, swarms[0])
  const accountA = a.session.requireAccount()
  const { link } = accountA.links.createDeviceLink()
  const b = await openSession(t, swarms[1], { name: phone })
  const asked = stateOf(a.session, 'device-link', 'asked')
  await b.session.linkDevice(link)
  await asked
  const ready = waitFor(b.session, 'identity', (me) => me && b.session.state === 'ready')
  accountA.links.answerDeviceLink(true)
  await ready
  return { a, b, accountA, accountB: b.session.requireAccount() }
}

test('should leave the account for good when a linked device logs out', SLOW, async (t) => {
  const swarms = await createSwarms(t, 2)
  const { a, b, accountA } = await linkedPair(t, swarms)
  await eventually(async () => (await accountA.devices.getDevices()).length === 2)
  const lineage = b.session.identity.lineage
  const erased = waitFor(b.session, 'pin-reset')
  await b.session.logout() // a linked device always erases: it can't come back as itself
  t.is((await erased).why, 'erased')
  t.is(b.session.state, 'none')
  t.is(b.deviceFile.saved, null, 'its own key is gone with it')
  await eventually(async () => (await accountA.devices.getDevices()).length === 1)
  const revoked = await eventually(
    async () => (await revokedOf(accountA.view, a.session.identity.key))[0]
  )
  t.ok(revoked.equals(lineage), 'and its lineage is refused by your other devices')
  t.is((await accountA.devices.getDevices())[0].me, true)
})

test(
  'should forget the words on a device and go on signed in, as a linked one',
  SLOW,
  async (t) => {
    const [swarm] = await createSwarms(t, 1)
    const a = await wordsDevice(t, swarm)
    const sa = a.session
    const room = await sa.requireAccount().roomList.addRoom('Mine', { at: 1 })
    await t.exception(
      sa.forgetWords.call({ requireAccount: () => ({}), identity: { words: false } }),
      /aren’t on this device/
    )
    await sa.forgetWords()
    t.is(sa.state, 'ready', 'still signed in')
    t.is(sa.me.words, false, 'without the words now')
    t.is(a.words.saved, null, 'the words file is gone')
    t.ok(a.deviceFile.saved, 'its own key is in its device file')
    const account = sa.requireAccount()
    await eventually(async () => (await account.roomList.getRooms()).some((r) => r.id === room))
    const [me] = await account.devices.getDevices()
    t.alike([me.words, me.linked, me.by], [false, true, null], 'the list says so, added by nobody')
    t.exception(() => account.links.createDeviceLink(), /from the device that keeps your 24 words/)
    await t.exception(sa.getWords(), /No identity on this device/)
    await t.exception(sa.forgetWords(), /aren’t on this device/)
    await t.exception(account.links.becomeLinked(sa.identity.lineage), /aren’t on this device/)
    t.exception(
      () => AccountDevices.prototype.leave.call({ account: { identity: { words: true } } }),
      /Only a linked device leaves/
    )
  }
)

test('should start, stop and say where a link stands on the new device', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await wordsDevice(t, swarmA)
  const accountA = a.session.requireAccount()
  const b = await openSession(t, swarmB, { name: 'Laptop' })
  t.is(b.session.linkStatus(), null)
  t.exception(() => b.session.retryLink(), /Not linking/)
  const { link } = accountA.links.createDeviceLink()
  await b.session.linkDevice(link)
  t.is(b.session.linkStatus().state, 'asking')
  t.is(b.session.state, 'linking')
  // Asking again replaces the ask
  await b.session.linkDevice(link)
  await b.session.stopLinking()
  t.is(b.session.state, 'none')
  t.is(b.session.linkStatus(), null)
  await t.exception(a.session.linkDevice(link), /already signed in/)
  // A device file that doesn't open here (another identity's key): nobody signs in
  const words = generateWords()
  const bad = new MemoryDeviceFile({
    identity: crypto.randomBytes(32),
    publicKey: crypto.randomBytes(32),
    secretKey: crypto.randomBytes(64),
    proof: crypto.randomBytes(40),
    pairingSecret: crypto.randomBytes(32),
    account: null,
    encryptionKey: null
  })
  const c = await openSession(t, swarmB, { deviceFile: bad })
  t.is(c.session.state, 'none', 'a device file that opens nothing signs nobody in')
  t.ok(words.length === 24)
})

test('should show only the PIN resets still open, and never an expired one', SLOW, async (t) => {
  const swarms = await createSwarms(t, 2)
  const { a, b, accountA, accountB } = await linkedPair(t, swarms)
  const signer = b.session.identity
  const ask = (at) => {
    const data = {
      nonce: crypto.randomBytes(32),
      device: accountB.base.local.key,
      key: signer.key,
      at
    }
    data.proof = signer.sign(signable.pinReset(accountB.hex, data))
    return data
  }
  const old = ask(Date.now() - 11 * 60 * 1000)
  const ahead = ask(Date.now() + 11 * 60 * 1000)
  await eventually(() => accountB.base.writable)
  await accountB.base.append([
    Dispatch.encode('@capy/ask-pin-reset', old),
    Dispatch.encode('@capy/ask-pin-reset', ahead)
  ])
  await eventually(
    async () => (await accountA.view.find('@capy/pin-resets', {}).toArray()).length === 2
  )
  t.alike(await accountA.links.getPinResets(), [], 'one too old and one dated ahead are not shown')
  await t.exception(accountA.links.approvePinReset(b4a.toString(old.nonce, 'hex')), /expired/)
  // An approval that comes after this device's own time is up opens nothing
  const sent = await b.session.askPinReset()
  b.session.account._pinAsk.expires = Date.now() - 1
  let heard = false
  b.session.on('pin-reset', () => (heard = true))
  const [open] = await eventually(async () => {
    const asks = await accountA.links.getPinResets()
    return asks.length === 1 && asks
  })
  await accountA.links.approvePinReset(open.nonce)
  await eventually(async () => (await accountA.links.getPinResets()).length === 0)
  await sleep(500)
  t.absent(heard, 'too late: the PIN stays')
  t.ok(sent.expires > 0)
  b.session.stopPinReset()
  a.session.stopPinReset()
  // An ask from a device removed since isn't shown
  await b.session.askPinReset()
  await eventually(async () => (await accountA.links.getPinResets()).length === 1)
  const phone = (await accountA.devices.getDevices()).find((device) => !device.me)
  await accountA.devices.removeDevice(phone.key)
  t.alike(await accountA.links.getPinResets(), [], 'its device is off the list')
})

test(
  'should refuse a revoked lineage in a room, its prekeys, its presence and its asks',
  SLOW,
  async (t) => {
    const swarms = await createSwarms(t, 2)
    const { a, b, accountA, accountB } = await linkedPair(t, swarms)
    const room = await accountA.roomList.addRoom('Shared', { at: 1 })
    await eventually(async () => (await accountB.roomList.getRooms()).length === 1)
    // open in B's account (a room is in `rooms` while it opens, and its base may be writable
    // before it's ready), and writable there
    await eventually(() => accountB._live.has(room) && accountB.rooms.get(room).base.writable)
    const roomA = accountA.roomOpen._room(room)
    const roomB = accountB.roomOpen._room(room)
    await roomB.keybox?.publish?.()
    const writerB = roomB.base.local.key
    await eventually(
      async () => !!(await roomA.base.view.get('@capy/prekeys', { writer: writerB }))
    )
    const live = accountA._live.get(room)
    await eventually(() => [...live.presence._proven.values()].includes(a.session.me.key))
    t.pass('the phone proves who it is in the room’s presence')
    live.presence._remember({}, 'hello', {}) // a channel that closed meanwhile: nothing kept
    t.is(live.presence._proofs.has({}), false)
    // Its lineage revoked in the room only: its writer stays, so what it writes reaches the room
    const lineage = b.session.identity.lineage
    const device = crypto.randomBytes(32) // (not its writer in the account: it doesn't erase itself)
    await roomA.members.revokeDevice(device, lineage, Date.now())
    await roomA.members.revokeDevice(device, lineage, Date.now()) // once
    t.is((await revokedOf(roomA.base.view, a.session.identity.key)).length, 1)
    await eventually(() => live.presence.revoked.size === 1)
    await eventually(() => ![...live.presence._proven.values()].includes(a.session.me.key))
    t.pass('its presence proves nobody from now on')
    const targets = await roomA.keybox.targets(Date.now())
    t.absent(
      targets.some((one) => one.writer.equals(writerB)),
      'no message key is wrapped to it'
    )
    await eventually(
      async () => (await revokedOf(roomB.base.view, a.session.identity.key)).length === 1
    )
    // What it sends now doesn't land, on any 1.0.12 device
    await accountB.messages.addMessage(room, 'from a revoked lineage', { at: Date.now() })
    const current = await roomB.base.view.get('@capy/prekeys', { writer: writerB })
    const prekey = { ...current, prekey: crypto.randomBytes(32), at: current.at + 1 }
    prekey.proof = b.session.identity.sign(signable.prekey(roomB.hex, prekey))
    await roomB.base.append(Dispatch.encode('@capy/set-prekey', prekey))
    const length = roomB.base.local.length
    const core = roomA.store.get({ key: writerB })
    await core.ready()
    await eventually(() => core.length >= length)
    await core.close()
    await roomA.base.update()
    t.absent((await textsOf(accountA, room)).includes('from a revoked lineage'), 'its message')
    const kept = await roomA.base.view.get('@capy/prekeys', { writer: writerB })
    t.ok(kept.prekey.equals(current.prekey), 'nor its new prekey')
    // In the account: an ask (the words' invite) from that lineage gets no answer
    const revocation = revocationOf(a.session.identity, accountA.hex, { device, lineage, at: 1 })
    await accountA.base.append(Dispatch.encode('@capy/revoke-device', revocation))
    await eventually(
      async () => (await revokedOf(accountB.view, a.session.identity.key)).length === 1
    )
    t.is(b.session.state, 'ready', 'not its own writer: it stays signed in')
    const ask = new Ask(accountB.blind, b.session.identity, {
      key: crypto.randomBytes(32),
      name: 'Copied phone',
      platform: 'ios'
    })
    t.teardown(() => ask.close())
    const answer = await Promise.race([ask.promise, sleep(4000).then(() => 'none')])
    t.is(answer, 'none', 'its ask is let in by nobody')
    t.is((await accountA.devices.getDevices()).length, 2)
    // The room's revocations go into a room that opens later too
    const later = await accountA.roomList.addRoom('Later', { at: 2 })
    await eventually(
      async () =>
        (await revokedOf(accountA.roomOpen._room(later).base.view, a.session.identity.key))
          .length === 1
    )
    t.pass('a room made later gets the revocation from the account')
    // A room this device can't write in revokes nothing
    Object.defineProperty(roomA.base, 'writable', { configurable: true, get: () => false })
    await roomA.members.revokeDevice(crypto.randomBytes(32), lineage, 1)
    delete roomA.base.writable
  }
)

test('should keep a session whole when linking, leaving or erasing goes wrong', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  // A device file that can't be read at all: nobody is signed in, and the welcome shows
  const broken = {
    read: () => Promise.reject(new Error('EACCES')),
    identity: () => Promise.resolve(null)
  }
  const z = await openSession(t, swarmB, { deviceFile: broken })
  t.is(z.session.state, 'none')
  await t.exception(z.session.checkPinWords(generateWords()), /Log in first/)
  // Linking: the writer can't be made (its store), or its file can't be written
  const a = await wordsDevice(t, swarmA)
  const accountA = a.session.requireAccount()
  const b = await openSession(t, swarmB, { name: 'Laptop' })
  const { link } = accountA.links.createDeviceLink()
  await b.session.linkDevice(link)
  t.exception(() => b.session.retryLink(), /Nothing to try again/)
  const request = b.session._linking
  b.session._storeOf = () => Promise.reject(new Error('the store is closing'))
  request.emit('accepted', {
    identity: crypto.randomBytes(32),
    pairingSecret: crypto.randomBytes(32)
  })
  await eventually(() => request.state === 'cancelled')
  t.pass('a writer that can’t be made ends the link here')
  delete b.session._storeOf
  await b.session.linkDevice(accountA.links.createDeviceLink().link)
  const second = b.session._linking
  b.deviceFile.write = () => Promise.reject(new Error('disk full'))
  const failed = stateOf(b.session, 'link-status', 'failed')
  second.emit('done', { identity: crypto.randomBytes(32) })
  await failed
  t.pass('a device file that can’t be written says failed')
  await b.session._linked(request, {}) // an old request: nothing
  await b.session.stopLinking()
  // A words device whose erase can't run after a removal logs out as before
  const removed = waitFor(a.session, 'removed')
  const account = a.session.account
  account.erasePlan = () => Promise.reject(new Error('no plan'))
  account.removedInfo = () => Promise.reject(new Error('closing'))
  await a.session._removed(account)
  const info = await removed
  t.is(info.erased, false, 'it says it erased nothing')
  t.is(a.session.state, 'none', 'signed out')
  t.is(a.words.saved, null, 'the words forgotten')
  await a.session._removed(account) // not this session's account any more: nothing
  await t.exception(
    a.session._bootstrap(account.identity, crypto.randomBytes(32)),
    /aren’t on this device/
  )
})

test(
  'should wait for an erase before linking, and keep a linked device when leaving fails',
  SLOW,
  async (t) => {
    const [swarmA, swarmB] = await createSwarms(t, 2)
    const a = await wordsDevice(t, swarmA)
    const accountA = a.session.requireAccount()
    const { link } = accountA.links.createDeviceLink()
    // b: a words device that erases itself, and links right after, while the erase goes on
    const b = await wordsDevice(t, swarmB)
    const erasing = b.session.logout({ erase: true })
    const linking = b.session.linkDevice(link)
    await erasing
    await linking
    t.is(b.session.state, 'linking', 'it links once the erase is done')
    await b.session.stopLinking()
    // A linked device whose leaving fails stays signed in
    await a.session.forgetWords()
    const account = a.session.requireAccount()
    account.devices.leave = () => Promise.reject(new Error('not writable'))
    await t.exception(a.session.logout(), /not writable/)
    t.is(a.session.state, 'ready', 'still in')
    delete account.devices.leave
    await a.session.logout()
    t.is(a.session.state, 'none', 'and out, erased, once it leaves')
    // A big file is no words file
    const dir = await t.tmp()
    const big = path.join(dir, 'big.txt')
    await fs.promises.writeFile(big, 'word '.repeat(20000))
    await t.exception(a.session.restoreFromFile(big), /could not be read/)
  }
)

test('should sign in again from the saved words file, which the worker reads', async (t) => {
  const [swarm, swarmB] = await createSwarms(t, 2)
  const a = await wordsDevice(t, swarm)
  const words = await a.session.getWords()
  const dir = await t.tmp()
  const file = path.join(dir, 'Capy recovery words.txt')
  const lines = ['Capy recovery words', 'Keep it safe.', '']
  words.forEach((word, i) => lines.push(String(i + 1).padStart(2, '0') + '. ' + word))
  await fs.promises.writeFile(file, lines.join('\r\n') + '\r\n')
  const b = await openSession(t, swarmB, { name: 'Laptop' })
  await b.session.restoreFromFile(file)
  t.is(b.session.me.key, a.session.me.key, 'the same identity, from the file')
  t.is(b.words.saved, words.join(' '))
  await b.session.logout()
  // The bare words work too; anything else is no recovery words
  const bare = path.join(dir, 'words.txt')
  await fs.promises.writeFile(bare, words.join(' '))
  await b.session.restoreFromFile(bare)
  t.is(b.session.me.key, a.session.me.key)
  await b.session.logout()
  const wrong = path.join(dir, 'wrong.txt')
  await fs.promises.writeFile(wrong, 'hello there')
  await t.exception(b.session.restoreFromFile(wrong), /Type all 24 words/)
  await t.exception(b.session.restoreFromFile(path.join(dir, 'nothing.txt')), /could not be read/)
  await t.exception(b.session.restoreFromFile(42), /Type all 24 words/)
})

test('should keep a device file whole, sealed where it can be', async (t) => {
  const dir = await t.tmp()
  const saved = {
    identity: crypto.randomBytes(32),
    publicKey: crypto.randomBytes(32),
    secretKey: crypto.randomBytes(64),
    proof: crypto.randomBytes(80),
    pairingSecret: crypto.randomBytes(32),
    account: crypto.randomBytes(32),
    encryptionKey: crypto.randomBytes(32)
  }
  const plain = new DeviceFile(path.join(dir, 'plain.json'))
  t.is(await plain.read(), null, 'none yet')
  t.is(await plain.identity(), null)
  await plain.write(saved)
  t.absent(plain.sealed)
  const read = await plain.read()
  t.ok(read.secretKey.equals(saved.secretKey) && read.account.equals(saved.account))
  t.is(await plain.identity(), b4a.toString(saved.identity, 'hex'))
  const mode = (await fs.promises.stat(path.join(dir, 'plain.json'))).mode & 0o777
  t.is(mode, 0o600, 'readable by this user only')
  // A sealer (main's keychain): the file holds only the seal and whose it is
  const sealer = {
    seal: async (text) => b4a.toString(b4a.from(text), 'base64'),
    open: async (sealed) => b4a.toString(b4a.from(sealed, 'base64'))
  }
  const sealed = new DeviceFile(path.join(dir, 'sealed.json'), sealer)
  await sealed.write({ ...saved, account: null, encryptionKey: null })
  t.ok(sealed.sealed)
  const text = await fs.promises.readFile(path.join(dir, 'sealed.json'), 'utf8')
  t.absent(text.includes(b4a.toString(saved.secretKey, 'hex')), 'no key in the clear')
  const opened = await new DeviceFile(path.join(dir, 'sealed.json'), sealer).read()
  t.ok(opened.publicKey.equals(saved.publicKey))
  t.is(opened.account, null)
  t.is(await new DeviceFile(path.join(dir, 'sealed.json')).read(), null, 'no keychain, no file')
  const failing = { seal: async () => null, open: async () => null }
  t.is(await new DeviceFile(path.join(dir, 'sealed.json'), failing).read(), null)
  await fs.promises.writeFile(path.join(dir, 'bad.json'), '{"v":1,"identity":"zz"}')
  t.is(await new DeviceFile(path.join(dir, 'bad.json')).read(), null)
  await plain.remove()
  t.is(await plain.read(), null)
  t.is(savedOf(null), null)
  const memory = new MemoryDeviceFile()
  await memory.write(saved)
  t.is(await memory.identity(), b4a.toString(saved.identity, 'hex'))
  await memory.remove()
  t.is(await memory.identity(), null)
  t.is(linkOf(b4a.from('hi')), 'capy://device/' + require('z32').encode(b4a.from('hi')))
})

function noop() {}
