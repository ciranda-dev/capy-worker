const test = require('brittle')
const b4a = require('b4a')
const c = require('compact-encoding')
const z32 = require('z32')
const crypto = require('hypercore-crypto')
const Hyperblobs = require('hyperblobs')
const BlindPairing = require('blind-pairing')
const { MemberRequest } = require('blind-pairing-core')
const Dispatch = require('../spec/dispatch')
const { Identity, generateWords } = require('../workers/lib/identity')
const { Ask, Answer, inviteOf, openRequest, codeOf, legacyName } = require('../workers/lib/devices')
const { createSwarms, waitFor } = require('./helpers')
const {
  Request,
  LATER,
  SLOW,
  openSession,
  eventually,
  labelOf,
  hasText,
  roomsOpen,
  requestFor
} = require('./helpers/devices')

// What a member receives when a candidate sends `userData` on `invite`
function received(invite, userData) {
  const sent = BlindPairing.createRequest(invite.invite, userData)
  return { sent, request: MemberRequest.from(sent.encode()) }
}

test('should derive the same invite on every device of an identity, and none without the words', async (t) => {
  const words = generateWords()
  const [one, two, other] = await Promise.all([
    Identity.from(words),
    Identity.from(words),
    Identity.from(generateWords())
  ])
  const mine = inviteOf(one.pairingSecret)
  t.alike(inviteOf(two.pairingSecret), mine, 'the same on both devices')
  t.unlike(
    inviteOf(other.pairingSecret).discoveryKey,
    mine.discoveryKey,
    'other words, another one'
  )
  const code = crypto.randomBytes(5)
  t.unlike(inviteOf(one.pairingSecret, code).id, mine.id, 'a link code names another')
  t.alike(inviteOf(two.pairingSecret, code), inviteOf(one.pairingSecret, code))
  t.unlike(inviteOf(other.pairingSecret, code).id, inviteOf(one.pairingSecret, code).id)

  const text = z32.encode(code)
  t.alike(codeOf(text.slice(0, 4) + '-' + text.slice(4)), code, 'as shown, with its dash')
  t.alike(codeOf(' ' + text.toUpperCase() + ' '), code, 'in any case')
  t.exception(() => codeOf('nope!'), /not a link code/)
  t.exception(() => codeOf(z32.encode(crypto.randomBytes(6))), /not a link code/)
  t.exception(() => codeOf(42), /not a link code/)

  // Before 1.0.12, what a host name made of a device's name: kept for a bug report to leave out
  t.is(legacyName('Lias-MacBook-Pro.local'), 'Lias MacBook Pro')
  t.is(legacyName('lia_pc'), 'lia pc')
  t.is(legacyName(''), '')
  t.is(legacyName(undefined), '')
  t.is(legacyName('x'.repeat(60)).length, 40)
})

test('should open only requests this identity signed for this invite', async (t) => {
  const words = generateWords()
  const [me, other] = [await Identity.from(words), await Identity.from(generateWords())]
  const invite = inviteOf(me.pairingSecret)
  const link = inviteOf(me.pairingSecret, crypto.randomBytes(5))

  const { request: good } = requestFor(me, invite)
  const asked = openRequest(received(invite, c.encode(Request, good)).request, invite, me)
  t.alike(asked.key, good.key, 'signed by the identity, for this invite')

  // Another identity, even holding the invite, can't ask in your name
  const { request: forged } = requestFor(other, invite)
  t.is(openRequest(received(invite, c.encode(Request, forged)).request, invite, me), null)
  // A request for the link code doesn't count on the invite the words give
  const { request: elsewhere } = requestFor(me, link)
  t.is(openRequest(received(invite, c.encode(Request, elsewhere)).request, invite, me), null)
  // A signature moved to another writer key, or to another key to seal the answer to
  const moved = { ...good, key: crypto.randomBytes(32) }
  t.is(openRequest(received(invite, c.encode(Request, moved)).request, invite, me), null)
  const reboxed = { ...good, box: crypto.encryptionKeyPair().publicKey }
  t.is(openRequest(received(invite, c.encode(Request, reboxed)).request, invite, me), null)
  // Keys of the wrong size, signed or not
  for (const fields of [
    { key: crypto.randomBytes(16) },
    { box: crypto.randomBytes(8) },
    { account: crypto.randomBytes(4) }
  ]) {
    const { request } = requestFor(me, invite, fields)
    t.is(openRequest(received(invite, c.encode(Request, request)).request, invite, me), null)
  }
  // Not a request at all, and a request sealed to another invite
  t.is(openRequest(received(invite, b4a.from('garbage')).request, invite, me), null)
  const sealedElsewhere = received(link, c.encode(Request, good)).request
  t.is(openRequest(sealedElsewhere, invite, me), null, 'it asks on another invite')
  t.is(openRequest(sealedElsewhere, link, me), null, 'its proof names the other invite')
  sealedElsewhere.inviteId = invite.id
  t.is(openRequest(sealedElsewhere, invite, me), null, "doesn't open with this invite's key")
})

test('should seal the answer to the device that asked, so a replay gets nothing', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const me = await Identity.from(generateWords())
  const blind = new BlindPairing(swarm)
  t.teardown(() => blind.close())
  const account = { key: crypto.randomBytes(32), encryptionKey: crypto.randomBytes(32) }
  const decided = []
  const answer = new Answer(blind, me, (asked) => {
    decided.push(asked)
    return decided.length === 1 ? account : null // a second time: refused
  })
  t.teardown(() => answer.close())
  const invite = inviteOf(me.pairingSecret)

  const { request, box } = requestFor(me, invite)
  const userData = c.encode(Request, request)
  const first = received(invite, userData)
  await answer._onadd(first.request, invite)
  const auth = first.sent.handleResponse(first.request.response)
  t.alike(auth.key, invite.key, 'what blind-pairing checks')
  const opened = crypto.decrypt(auth.data, box)
  t.alike(opened, b4a.concat([account.key, account.encryptionKey]), 'the asker opens it')
  // Whoever replays the same bytes gets the same sealed answer, which only that box opens
  t.is(crypto.decrypt(auth.data, crypto.encryptionKeyPair()), null)

  const replay = received(invite, userData)
  await answer._onadd(replay.request, invite)
  t.is(replay.request.response, null, 'refused, not answered')
  const { request: forged } = requestFor(await Identity.from(generateWords()), invite)
  await answer._onadd(received(invite, c.encode(Request, forged)).request, invite)
  t.is(decided.length, 2, 'a forged one never reaches decide')
})

test('should let a device in with a link code, for a while', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const words = generateWords()
  const [one, two] = [await Identity.from(words), await Identity.from(words)]
  const [blindA, blindB] = [new BlindPairing(swarmA), new BlindPairing(swarmB)]
  t.teardown(() => Promise.all([blindA.close(), blindB.close()]))
  const account = { key: crypto.randomBytes(32), encryptionKey: crypto.randomBytes(32) }
  const asked = []
  const answer = new Answer(blindA, one, (request) => {
    asked.push(request)
    return account
  })
  t.teardown(() => answer.close())
  await answer.member.close() // only the link code answers here

  answer.link()
  const { code, expires } = answer.link() // a new one replaces the one before
  t.ok(/^[a-z0-9]{4}-[a-z0-9]{4}$/.test(code), 'eight characters')
  t.ok(expires > Date.now())

  const key = crypto.randomBytes(32)
  const ask = new Ask(blindB, two, { key, name: 'Phone', platform: 'ios' })
  t.teardown(() => ask.close())
  t.exception(() => ask.link('nope!'), /not a link code/)
  ask.link(code)
  const got = await ask.promise
  t.alike(got, account, "the account's keys, unsealed")
  t.alike(asked[0].key, key)
  t.is(asked[0].name, 'Phone')
  t.execution(() => ask.link(code), 'nothing more to ask once in')
  ask._answered({ data: null })
  ask._answered({ data: crypto.encrypt(b4a.alloc(10), ask.box.publicKey) })
  t.pass('answers that are not for it, or come late, change nothing')

  const short = new Answer(blindA, one, () => account, { linkFor: 50 })
  t.teardown(() => short.close())
  short.link()
  await eventually(() => short.linked === null)
  t.pass('a link code stops working')
})

test('should bring the whole account to a device where the words are typed', SLOW, async (t) => {
  const [swarmA, swarmB, swarmC, swarmB2] = await createSwarms(t, 4)
  const sa = (await openSession(t, swarmA, { name: 'Desk' })).session
  sa.newWords()
  await sa.create({ name: 'lia', look: 2 })
  const words = await sa.getWords()
  const a = sa.requireAccount()
  const design = await a.roomList.addRoom('Design', { at: 1 })
  const weekly = await a.roomList.addRoom('Weekly sync', { at: 2 })
  await a.readState.setRoomPrefs(design, { pinned: true }) // it follows the account
  // Only your devices are in Weekly sync: its messages' keys are only on them
  await a.messages.addMessage(weekly, 'just us', { at: Date.now() })
  // A room only for this device (a secure room) never goes to the others
  const secure = { id: 'f'.repeat(32), name: 'Interview', invite: 'yry', info: { secure: true } }
  const ephemeral = { ...secure, id: 'e'.repeat(32), info: { ephemeral: true } }
  await a.base.append([
    Dispatch.encode('@capy/add-room', secure),
    Dispatch.encode('@capy/add-room', ephemeral)
  ])

  // C, someone else, is in Design
  const sc = (await openSession(t, swarmC)).session
  sc.newWords()
  await sc.create({ name: 'victor', look: 1 })
  const c = sc.requireAccount()
  const designC = await c.roomList.joinRoom(
    (await a.roomList.getRooms()).find((room) => room.id === design).invite
  )
  await a.messages.addMessage(design, 'hello from A', { at: Date.now() })
  await eventually(hasText(c, designC, 'hello from A'))
  await c.messages.addMessage(designC, 'hi from C', { at: Date.now() })
  await eventually(hasText(a, design, 'hi from C'))
  const [first] = await a.messages.getOlder(design, LATER)
  await a.messages.pin(design, first.id, true)
  const callId = '001700000000000-0a1b2c3d'
  await a.tasks.setMinutes(design, { callId, minutes: { title: 'Plan' }, model: 'test' })
  const upload = await a.transfers.startFile(design, {
    name: 'plan.txt',
    type: 'text/plain',
    size: 9
  })
  await a.transfers.writeFile(design, upload, b4a.from('the plan!'))
  const file = await a.transfers.endFile(design, upload)
  const shared = await a.transfers.addFiles(design, { text: 'the plan', files: [file] })

  // B: the same words on another device. It waits for A to let it in
  const opened = await openSession(t, swarmB, { name: 'Laptop' })
  const sb = opened.session
  await sb.restore(words)
  t.is(sb.state, 'pairing', 'waits for another device of yours')
  t.is(sb.me.key, sa.me.key, 'the same identity')
  t.exception(() => sb.requireAccount(), /Still waiting for your other devices/)
  t.execution(() => sb.useLinkCode(a.opener.linkCode().code), 'a link code can help')
  t.is(opened.words.saved, words.join(' '), 'the words are kept, so a restart asks again')
  const ready = waitFor(sb, 'identity', (me) => me && sb.state === 'ready')
  await ready
  t.is(sb.me.name, 'lia', 'the profile came with the account')
  t.exception(() => sb.startFresh(), /Not waiting/)
  t.exception(() => sb.useLinkCode('abcd-efgh'), /Not waiting/)
  const b = sb.requireAccount()

  // Every room, with its whole history
  const rooms = await eventually(roomsOpen(b, 2))
  t.alike(
    rooms.map((room) => room.name),
    ['Design', 'Weekly sync']
  )
  t.absent(b.rooms.has(secure.id) || b.rooms.has(ephemeral.id), 'a secure room stays where it is')
  t.alike(
    (await a.roomList.getRooms()).map((room) => room.name),
    ['Design', 'Weekly sync'],
    'not even listed where it was never opened'
  )
  // Each sealed message reads once its own key comes, not all at once
  const history = await eventually(async () => {
    const all = await b.messages.getOlder(design, LATER)
    return all.length === 3 && all.every((message) => !message.locked) && all
  })
  t.alike(
    history.map((message) => message.text),
    ['hello from A', 'hi from C', 'the plan']
  )
  t.ok(history[0].mine && history[0].verified, "A's message is mine here too")
  t.absent(history[1].mine)
  await eventually(async () => (await b.messages.getPins(design)).length === 1)
  t.is((await b.messages.getPins(design))[0].id, first.id, 'the pin')
  t.is((await b.history.getNotes(design, callId)).minutes.title, 'Plan', 'the minutes')
  const [link] = await b.transfers.getFiles(design, shared)
  t.ok(link.link.startsWith('http://127.0.0.1:'), 'the file, served here')
  // The bytes, from the message's own core, which B opens with the message's key
  const blobs = new Hyperblobs(b.roomOpen._room(design).media.get(file.blob.key).core)
  t.is(b4a.toString(await blobs.get(file.blob)), 'the plan!', "its bytes, from A's core")
  // Sealed messages are read with keys from whoever has them: in Weekly sync that's only A,
  // another device of yours, over the same exchange as between members
  await eventually(hasText(b, weekly, 'just us'))
  const [sealed] = await b.messages.getOlder(weekly, LATER)
  t.ok(sealed.sealed && !sealed.locked, 'sealed, and read with the key from your other device')
  // Pinned on the desk, pinned here; read and muted here, so on the desk too
  const prefsOn = async (account, id) =>
    (await account.roomList.getRooms()).find((r) => r.id === id).prefs
  t.is((await prefsOn(b, design)).pinned, true, 'pinned on every device of yours')
  b.readState.markRead(weekly, sealed.id)
  await b.readState.setRoomPrefs(weekly, { muted: true })
  await eventually(async () => {
    const prefs = await prefsOn(a, weekly)
    return prefs.read === sealed.id && prefs.muted === true
  })
  t.pass('read and muted on the laptop: so on the desk')

  // B writes in the rooms, as you: A and C see it
  await eventually(() => b.roomOpen._room(design).base.writable)
  await b.messages.addMessage(design, 'from the laptop', { at: Date.now() })
  await eventually(hasText(c, designC, 'from the laptop'))
  const onC = (await c.messages.getOlder(designC, LATER)).find(
    (message) => message.text === 'from the laptop'
  )
  t.is(onC.from, sa.me.key, 'C sees you, from your other device')
  t.ok(onC.verified)
  await eventually(hasText(a, design, 'from the laptop'))
  t.ok((await a.messages.getOlder(design, LATER)).pop().mine, 'and A sees it as its own')

  // A room A makes now opens on B too, and B writes there
  const retro = await a.roomList.addRoom('Retro', { at: 3 })
  await eventually(roomsOpen(b, 3))
  await eventually(() => b.roomOpen._room(retro).base.writable)
  await b.messages.addMessage(retro, 'retro notes', { at: Date.now() })
  await eventually(hasText(a, retro, 'retro notes'))

  // Both devices on the list; a profile set on one shows on the other
  const devices = await eventually(async () => {
    const list = await a.devices.getDevices()
    return list.length === 2 && list.every((device) => device.opened) && list
  })
  t.alike(
    devices.map(({ name, platform, me }) => ({ name, platform, me })),
    [
      { name: labelOf(devices[0].key), platform: 'darwin', me: true },
      { name: labelOf(devices[1].key), platform: 'darwin', me: false }
    ],
    'each by its type and the code from its writer'
  )
  t.alike(
    (await b.devices.getDevices()).map((device) => device.me),
    [false, true]
  )
  const renamed = waitFor(sa, 'identity', (me) => me && me.name === 'lia b')
  await sb.setProfile({ name: 'lia b', look: 3 })
  await renamed
  t.is(sa.me.look, 3, 'the same profile on every device')

  // B goes away; what happens meanwhile is there when it comes back
  await opened.close()
  await swarmB.destroy()
  await a.messages.addMessage(design, 'while you were away', { at: Date.now() })
  const later = await a.roomList.addRoom('Later', { at: 4 })
  const back = await openSession(t, swarmB2, { dir: opened.dir, words: opened.words })
  t.is(back.session.state, 'ready', 'opens from disk, no pairing again')
  const b2 = back.session.requireAccount()
  await eventually(hasText(b2, design, 'while you were away'))
  await eventually(roomsOpen(b2, 4))
  await eventually(() => b2.roomOpen._room(later).base.writable)
  t.pass('caught up')

  // Logging out on B leaves A as it was
  await back.session.logout()
  t.is((await a.devices.getDevices()).length, 2, 'still a device of yours')
  await a.messages.addMessage(design, 'A goes on', { at: Date.now() })
  await eventually(hasText(c, designC, 'A goes on'))
})

test(
  "should read on a device what was said while it was away, from a member's keys",
  SLOW,
  async (t) => {
    const [swarmA, swarmB, swarmC, swarmB2] = await createSwarms(t, 4)
    const first = await openSession(t, swarmA, { name: 'Desk' })
    const sa = first.session
    sa.newWords()
    await sa.create({ name: 'lia', look: 2 })
    const words = await sa.getWords()
    const a = sa.requireAccount()
    const design = await a.roomList.addRoom('Design', { at: 1 })
    const sc = (await openSession(t, swarmC)).session
    sc.newWords()
    await sc.create({ name: 'victor', look: 1 })
    const c = sc.requireAccount()
    const designC = await c.roomList.joinRoom((await a.roomList.getRooms())[0].invite)

    // B, restored with the words, is in Design, and goes away
    const opened = await openSession(t, swarmB, { name: 'Laptop' })
    await opened.session.restore(words)
    await waitFor(opened.session, 'identity', (me) => me && opened.session.state === 'ready')
    const b = opened.session.requireAccount()
    await eventually(roomsOpen(b, 1))
    await eventually(() => b.roomOpen._room(design).base.writable)
    await opened.close()
    await swarmB.destroy()

    // A says something sealed, C reads it, and then A is off too: of your devices, none is on
    await a.messages.addMessage(design, 'said while you were away', { at: Date.now() })
    await eventually(hasText(c, designC, 'said while you were away'))
    await first.close()
    await swarmA.destroy()

    // B comes back: the message comes from C, and so does its key
    const back = await openSession(t, swarmB2, { dir: opened.dir, words: opened.words })
    const b2 = back.session.requireAccount()
    await eventually(hasText(b2, design, 'said while you were away'))
    const said = (await b2.messages.getOlder(design, LATER)).find(
      (m) => m.text === 'said while you were away'
    )
    t.ok(said.sealed && !said.locked, "read with C's key")
    t.ok(said.mine, 'and yours, from your other device')
  }
)
