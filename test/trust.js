const { performance } = require('perf_hooks')
const test = require('brittle')
const b4a = require('b4a')
const path = require('path')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Room = require('../workers/lib/room')
const Account = require('../workers/lib/account')
const Session = require('../workers/lib/session')
const Dispatch = require('../spec/dispatch')
const { signable, generateWords } = require('../workers/lib/identity')
const { safetyCode } = require('../workers/lib/secure')
const trust = require('../workers/lib/trust')
const qr = require('../workers/lib/qr')
const BlindPairing = require('blind-pairing')
const z32 = require('z32')
const { createSwarms, newIdentity, memoryWords, webp } = require('./helpers')

const PHOTO = webp({ width: 256, height: 256, size: 4096 })
const urlOf = (photo) => 'data:image/webp;base64,' + b4a.toString(photo, 'base64')

async function until(check, what = 'a condition') {
  const start = performance.now()
  while (!(await check())) {
    if (performance.now() - start > 60000) throw new Error('timed out waiting for ' + what)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function replicate(swarm, store) {
  const onconnection = (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  }
  for (const connection of swarm.connections) onconnection(connection)
  swarm.on('connection', onconnection)
}

async function openRoom(t, swarm, { dir, invite, name, info, identity } = {}) {
  const store = new Corestore(dir || (await t.tmp()))
  replicate(swarm, store)
  const room = new Room(store, swarm, { invite, name, info, identity })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  return { room, store }
}

async function openAccount(t, swarm, { dir, identity = null, secureDir = null } = {}) {
  const store = new Corestore(dir || (await t.tmp()))
  replicate(swarm, store)
  const account = new Account(store.namespace('account'), swarm, { identity, secureDir })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return { account, store }
}

async function appendSigned(room, route, kind, identity, fields) {
  const record = { ...fields, key: identity.key }
  record.proof = identity.sign(signable[kind](room.hex, record))
  await room.base.append(Dispatch.encode(route, record))
  await room.base.update()
}

function profileBy(identity, fields) {
  const record = { key: identity.key, name: 'mallory', look: 0, status: '', at: 1, ...fields }
  record.proof = identity.sign(signable.profile(record))
  return record
}

async function appendProfile(room, record) {
  await room.base.append(Dispatch.encode('@capy/set-profile', record))
  await room.base.update()
}

async function twoPeople(t) {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const dirA = await t.tmp()
  const { account: a, store: storeA } = await openAccount(t, swarmA, { dir: dirA, identity: idA })
  const b = (await openAccount(t, swarmB, { identity: idB })).account
  await a.roomList.setProfile({ name: 'lia', look: 2, status: 'here' })
  await b.roomList.setProfile({ name: 'victor', look: 1, status: '' })
  const roomA = await a.roomList.addRoom('Design', { at: 1 })
  const invite = (await a.roomList.getRooms())[0].invite
  const roomB = await b.roomList.joinRoom(invite)
  await until(async () => (await a.members.getMembers(roomA)).length === 2, 'both profiles')
  return { a, b, idA, idB, roomA, roomB, invite, swarmA, swarmB, swarmC, dirA, storeA }
}

async function askWith(swarm, invite, userData) {
  const pairing = new BlindPairing(swarm)
  const answer = await new Promise((resolve) => {
    const candidate = pairing.addCandidate({
      invite: z32.decode(invite),
      userData,
      onadd: () => resolve('let in')
    })
    candidate.request.on('rejected', (err) => resolve(err.code))
  })
  await pairing.close()
  return answer
}

const memberOf = async (account, roomId, key) =>
  (await account.members.getMembers(roomId)).find((one) => one.key === key)

test('should take only small WebP photos', (t) => {
  t.alike(trust.photoOf(PHOTO), { width: 256, height: 256 }, 'lossy, as the canvas writes')
  t.alike(trust.photoOf(webp({ chunk: 'VP8L', width: 300, height: 200 })), {
    width: 300,
    height: 200
  })
  t.alike(trust.photoOf(webp({ chunk: 'VP8X', width: 512, height: 7 })), {
    width: 512,
    height: 7
  })
  t.is(trust.photoOf(null), null, 'not bytes')
  t.is(trust.photoOf(b4a.alloc(20)), null, 'too short for a header')
  t.is(trust.photoOf(webp({ size: trust.MAX_PHOTO + 2 })), null, 'over 32 KB')
  const svg = b4a.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>')
  t.is(trust.photoOf(svg), null, 'an SVG, which could run script')
  const notWebp = webp()
  notWebp.set(b4a.from('AVI '), 8)
  t.is(trust.photoOf(notWebp), null, 'a RIFF of something else')
  t.is(trust.photoOf(webp({ riff: 10 })), null, 'its size says it is cut or has more after it')
  t.is(trust.photoOf(webp({ chunk: 'ALPH' })), null, 'no image chunk first')
  const badStart = webp()
  badStart[23] = 0
  t.is(trust.photoOf(badStart), null, 'a lossy chunk without its start code')
  const badLossless = webp({ chunk: 'VP8L' })
  badLossless[20] = 0
  t.is(trust.photoOf(badLossless), null, 'a lossless chunk without its signature')
  t.is(trust.photoOf(webp({ width: 4096 })), null, 'too wide: small to send, huge to decode')
  t.is(trust.photoOf(webp({ chunk: 'VP8X', height: 9000 })), null, 'too tall')

  t.is(trust.photoUrl(PHOTO), urlOf(PHOTO))
  t.is(trust.photoUrl(svg), null, 'nothing else becomes a data URL')
  t.is(trust.photoUrl(null), null)

  t.is(trust.photoFromView(undefined), undefined, 'keep the photo there is')
  t.is(trust.photoFromView(null), null, 'remove it')
  t.alike(trust.photoFromView(b4a.toString(PHOTO, 'base64')), PHOTO)
  t.exception(() => trust.photoFromView('not base64!'), /WebP of at most 32 KB/)
  t.exception(() => trust.photoFromView(b4a.toString(svg, 'base64')), /WebP/)
  t.exception(() => trust.photoFromView(42), /WebP/)
})

test('should take the photo sizes the view makes, 512 px down to 128, from every app', (t) => {
  t.is(trust.MAX_PHOTO_SIDE, 512)
  for (const side of [512, 384, 256, 192, 128]) {
    const big = webp({ width: side, height: side, size: trust.MAX_PHOTO })
    t.alike(trust.photoOf(big), { width: side, height: side }, `${side} px, as big as 32 KB goes`)
    t.is(trust.photoUrl(big), urlOf(big), `${side} px reaches the view`)
    t.alike(trust.photoFromView(b4a.toString(big, 'base64')), big, `${side} px from the view`)
  }
  const lossless = webp({ chunk: 'VP8L', width: 512, height: 512, size: 2048 })
  t.alike(trust.photoOf(lossless), { width: 512, height: 512 }, 'lossless, 512 px')
  t.is(trust.photoOf(webp({ width: 513, height: 512 })), null, 'one pixel over is refused')
  t.is(trust.photoOf(webp({ width: 512, height: 513 })), null, 'on either side')
  t.is(trust.photoOf(webp({ width: 768, height: 768 })), null, '768 px is refused, as ever')
  t.is(trust.photoOf(webp({ width: 512, height: 512, size: trust.MAX_PHOTO + 1 })), null)
})

test('should check the shape of profiles, contacts and bans', (t) => {
  const key = crypto.randomBytes(32)
  const profile = { key, name: 'lia', look: 2, status: 'hi', photo: null }
  t.ok(trust.isProfileRecord(profile))
  t.ok(trust.isProfileRecord({ ...profile, photo: PHOTO }))
  t.absent(trust.isProfileRecord({ ...profile, key: b4a.alloc(3) }), 'a key that is no key')
  t.absent(trust.isProfileRecord({ ...profile, name: 'x'.repeat(5000) }), 'a huge name')
  t.absent(trust.isProfileRecord({ ...profile, name: 'li' }), 'a name too short')
  t.absent(trust.isProfileRecord({ ...profile, look: 99 }), 'a look there is not')
  t.absent(trust.isProfileRecord({ ...profile, status: 's'.repeat(81) }), 'a long status')
  t.absent(trust.isProfileRecord({ ...profile, photo: b4a.alloc(50) }), 'a photo that is not one')

  const contact = { key, by: crypto.randomBytes(32), name: 'lia' }
  t.ok(trust.isContactRecord(contact))
  t.absent(trust.isContactRecord({ ...contact, key: null }))
  t.absent(trust.isContactRecord({ ...contact, by: b4a.alloc(31) }))
  t.absent(trust.isContactRecord({ ...contact, name: 7 }))
  t.absent(trust.isContactRecord({ ...contact, name: 'n'.repeat(65) }))

  const ban = { key: crypto.randomBytes(32), target: key, writers: [crypto.randomBytes(32)] }
  t.ok(trust.isBanRecord(ban))
  t.ok(trust.isBanRecord({ ...ban, writers: null }), 'an unban names no writers')
  t.absent(trust.isBanRecord({ ...ban, target: ban.key }), 'the owner never bans themselves')
  t.absent(trust.isBanRecord({ ...ban, key: b4a.alloc(1) }))
  t.absent(trust.isBanRecord({ ...ban, target: b4a.alloc(1) }))
  t.absent(trust.isBanRecord({ ...ban, writers: [b4a.alloc(5)] }), 'a writer that is no key')
  const many = Array.from({ length: trust.MAX_BAN_WRITERS + 1 }, () => crypto.randomBytes(32))
  t.absent(trust.isBanRecord({ ...ban, writers: many }), 'too many writers')

  t.ok(trust.isKeyHex('ab'.repeat(32)))
  t.absent(trust.isKeyHex('AB'.repeat(32)))
  t.absent(trust.isKeyHex('ab'))
  t.absent(trust.isKeyHex(null))
})

test('should read a signed join, a join from before 9.3, and nothing else', (t) => {
  const writer = crypto.randomBytes(32)
  const identity = crypto.randomBytes(32)
  const proof = crypto.randomBytes(80)
  const join = trust.openJoinOf(trust.encodeOpenJoin({ writer, identity, proof }))
  t.alike(join, { writer, identity, proof })
  t.alike(trust.openJoinOf(writer), { writer, identity: null, proof: null }, 'a bare writer key')
  t.is(trust.openJoinOf('nope'), null)
  t.is(trust.openJoinOf(crypto.randomBytes(7)), null, 'garbage')
  const unsigned = trust.encodeOpenJoin({ writer, identity, proof: b4a.alloc(0) })
  t.is(trust.openJoinOf(unsigned), null, 'a join without its proof')
  const later = trust.encodeOpenJoin({ writer, identity, proof })
  later[0] = 9
  t.is(trust.openJoinOf(later), null, 'a version this app does not know')
})

test('should encode a QR code that follows the standard', (t) => {
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17]
  t.alike(qr.rsRemainder(data, qr.rsDivisor(10)), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23])
  t.is(qr.versionFor(14), 1, '14 bytes fit version 1-M')
  t.is(qr.versionFor(15), 2)
  t.is(qr.versionFor(213), 10, 'the 16-bit count from version 10')
  t.is(qr.versionFor(2331), 40)
  t.exception(() => qr.versionFor(2332), /Too long for a QR code/)
  t.is(qr.codewordsOf(b4a.from('hi'), 1).length, 26, 'version 1 holds 26 codewords')

  const invite = 'yb'.repeat(86)
  const code = qr.qrOf(invite)
  t.is(code.size, 53, 'version 9 for 172 bytes')
  t.is(code.rows.length, code.size)
  t.ok(code.rows.every((row) => row.length === code.size && /^[01]+$/.test(row)))
  const finder = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111']
  const at = (x, y, n) => code.rows[y].slice(x, x + n)
  for (let i = 0; i < 7; i++) {
    t.is(at(0, i, 7), finder[i], 'top left finder, row ' + i)
    t.is(at(code.size - 7, i, 7), finder[i], 'top right finder, row ' + i)
    t.is(at(0, code.size - 7 + i, 7), finder[i], 'bottom left finder, row ' + i)
  }
  t.is(code.rows[code.size - 8][8], '1', 'the dark module')
  t.is(at(8, 6, code.size - 16), '10'.repeat((code.size - 17) / 2) + '1', 'the timing pattern')
  const first = [0, 1, 2, 3, 4, 5, 7, 8].map((y) => code.rows[y][8]).join('')
  const second = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => code.rows[8][code.size - 1 - i]).join('')
  t.is(first, second, 'the format bits are drawn twice, the same')
  const format = parseInt(
    [...Array(15).keys()]
      .map((i) => bitOfFormat(code, i))
      .reverse()
      .join(''),
    2
  )
  t.is((format ^ 0x5412) >>> 13, 0b00, 'level M')

  t.alike(qr.qrOf(invite), code)
  const big = qr.qrOf('x'.repeat(300))
  t.is(big.size, 4 * 13 + 17, 'version 13')
  const versionBits = [...Array(18).keys()].map((i) => {
    const a = big.size - 11 + (i % 3)
    const b = Math.floor(i / 3)
    return [big.rows[b][a], big.rows[a][b]]
  })
  t.ok(
    versionBits.every(([one, two]) => one === two),
    'the version bits, twice'
  )
  const version =
    parseInt(
      versionBits
        .map(([bit]) => bit)
        .reverse()
        .join(''),
      2
    ) >>> 12
  t.is(version, 13)
  t.is(qr.qrOf('é').size, 21, 'text goes in as UTF-8')
})

function bitOfFormat(code, i) {
  if (i <= 5) return code.rows[i][8]
  if (i === 6) return code.rows[7][8]
  if (i === 7) return code.rows[8][8]
  if (i === 8) return code.rows[8][7]
  return code.rows[8][14 - i]
}

test('should keep a photo in the profile, and take no oversized or forged one', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const other = await newIdentity()
  const { room } = await openRoom(t, swarm, { identity })

  await room.setProfile({ name: 'lia', look: 2, status: 'hi', at: 2, photo: PHOTO })
  const honest = await room.people.getProfile(identity.key)
  t.alike(honest.photo, PHOTO, 'a small WebP, signed with the profile')

  const big = webp({ size: trust.MAX_PHOTO + 100 })
  const forged = [
    profileBy(identity, { name: 'lia', at: 3, photo: big }),
    profileBy(identity, { name: 'lia', at: 4, photo: b4a.from('<svg onload="x()">') }),
    profileBy(identity, { name: 'lia', at: 5, photo: webp({ width: 8000 }) }),
    profileBy(identity, { name: 'x'.repeat(100), at: 6 }),
    { ...profileBy(identity, { name: 'lia', at: 7 }), photo: PHOTO },
    { ...profileBy(identity, { name: 'lia', at: 8, photo: PHOTO }), photo: webp({ size: 128 }) },
    { ...profileBy(other, { name: 'lia', at: 9, photo: PHOTO }), key: identity.key }
  ]
  for (const record of forged) await appendProfile(room, record)
  for (let i = 0; i < 20; i++) await room.base.append(crypto.randomBytes(40))
  await room.base.update()
  t.alike(
    await room.people.getProfile(identity.key),
    honest,
    'none of them replaced the honest one'
  )
  t.absent(await room.people.getProfile(other.key))

  await room.setProfile({ name: 'lia', look: 1, status: '', at: 20, photo: null })
  t.is((await room.people.getProfile(identity.key)).photo, null, 'and a photo can be taken away')
})

test('should show your photo to the room, keep it, and take it away', async (t) => {
  const { a, b, idA, roomB } = await twoPeople(t)
  await a.roomList.setProfile({ name: 'lia', look: 2, status: 'here', photo: PHOTO })
  t.alike(a.profile.photo, PHOTO)
  await until(async () => (await memberOf(b, roomB, idA.hex)).photo === urlOf(PHOTO), 'the photo')
  t.pass('the other side shows it')

  await a.roomList.setProfile({ name: 'lia2', look: 2, status: 'here' })
  t.alike(a.profile.photo, PHOTO, 'a profile saved without a photo keeps the one there is')
  await until(async () => (await memberOf(b, roomB, idA.hex)).name === 'lia2', 'the new name')
  t.is((await memberOf(b, roomB, idA.hex)).photo, urlOf(PHOTO))

  await a.roomList.setProfile({ name: 'lia2', look: 2, status: 'here', photo: null })
  await until(async () => (await memberOf(b, roomB, idA.hex)).photo === null, 'no photo')
  t.pass('and null takes it away')
})

test('should refuse a modified peer’s oversized or forged photo, and keep going', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const mallory = b.rooms.get(roomB)
  const honest = await memberOf(a, roomA, idB.hex)
  await appendProfile(
    mallory,
    profileBy(idB, { name: 'victor', at: Date.now() + 1, photo: webp({ size: 40000 }) })
  )
  await appendProfile(
    mallory,
    profileBy(idB, { name: 'victor', at: Date.now() + 2, photo: b4a.from('<script>') })
  )
  await appendProfile(mallory, {
    ...profileBy(idB, { name: 'lia', at: Date.now() + 3 }),
    key: idA.key
  })
  const real = await mallory.people.getProfile(idA.key)
  await appendProfile(mallory, { ...real, at: real.at, photo: PHOTO })
  for (let i = 0; i < 50; i++) await mallory.base.append(crypto.randomBytes(64))
  await mallory.messages.addMessage('still here', { at: 5 })
  await until(
    async () =>
      (await a.rooms.get(roomA).messages.getMessages()).some((m) => m.text === 'still here'),
    'the message after the flood'
  )
  t.alike(await memberOf(a, roomA, idB.hex), honest, 'bruno’s profile is the honest one')
  t.is((await memberOf(a, roomA, idA.hex)).photo, null, 'and nobody put a photo on lia')

  await b.roomList.setProfile({ name: 'victor', look: 1, status: '', photo: PHOTO })
  await until(
    async () => (await memberOf(a, roomA, idB.hex)).photo === urlOf(PHOTO),
    'his real photo'
  )
  t.pass('an honest photo after all that still lands')
})

test('should give both sides the same safety code, and keep who you verified', async (t) => {
  const { a, b, idA, idB, roomA, roomB, swarmA, swarmC, dirA, storeA } = await twoPeople(t)
  const [contactOfA] = await a.contactBook.getContacts()
  const [contactOfB] = await b.contactBook.getContacts()
  t.is(contactOfA.key, idB.hex)
  t.is(contactOfA.name, 'victor')
  t.is(contactOfA.safety, contactOfB.safety, 'the same code on both sides')
  t.is(contactOfA.safety, safetyCode(idA.hex, idB.hex))
  t.ok(/^(\d{5} ){5}\d{5}$/.test(contactOfA.safety))
  t.alike(contactOfA.rooms, [{ id: roomA, name: 'Design' }])
  t.absent(contactOfA.verified)
  const member = await memberOf(a, roomA, idB.hex)
  t.is(member.safety, contactOfA.safety, 'members carry it too')
  t.absent(member.verified)

  const pushed = new Promise((resolve) => a.once('contacts', resolve))
  await a.contactBook.setContact(idB.hex, { verified: true })
  t.ok((await pushed).find((c) => c.key === idB.hex).verified, 'the view hears of it')
  t.ok((await memberOf(a, roomA, idB.hex)).verified)
  t.absent((await memberOf(b, roomB, idA.hex)).verified, 'only on the side that verified')

  const mallory = b.rooms.get(roomB)
  const claim = {
    key: idB.key,
    verified: true,
    blocked: false,
    name: 'victor',
    at: Date.now(),
    by: idB.key
  }
  claim.proof = idB.sign(signable.contact(mallory.hex, claim))
  await mallory.base.append(Dispatch.encode('@capy/set-contact', claim))
  await mallory.base.update()
  t.is(await mallory.base.view.findOne('@capy/contacts', {}), null, 'a room keeps no contacts')
  const fake = {
    key: idB.key,
    verified: false,
    blocked: true,
    name: 'x',
    at: Date.now() + 9,
    by: idB.key
  }
  fake.proof = idB.sign(signable.contact(a.hex, fake))
  await a.base.append(Dispatch.encode('@capy/set-contact', fake))
  await a.base.append(Dispatch.encode('@capy/set-contact', { ...fake, by: idA.key }))
  const stale = { key: idB.key, verified: false, blocked: false, name: 'x', at: 1, by: idA.key }
  stale.proof = idA.sign(signable.contact(a.hex, stale))
  await a.base.append(Dispatch.encode('@capy/set-contact', stale))
  await a.base.update()
  await a.contactBook._trustChanged()
  const kept = a.contacts.get(idB.hex)
  t.ok(kept.verified && !kept.blocked, 'none of them changed what lia decided')

  const idC = await newIdentity()
  const c = (await openAccount(t, swarmC, { identity: idC })).account
  await c.roomList.setProfile({ name: 'victor', look: 1, status: '' })
  await c.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  await until(async () => (await a.members.getMembers(roomA)).length === 3, 'the impostor')
  const impostor = await memberOf(a, roomA, idC.hex)
  t.absent(impostor.verified, 'the same name is not the same person')
  t.not(impostor.safety, member.safety)

  const elsewhere = await b.roomList.addRoom('Elsewhere', { at: 3 })
  await a.roomList.joinRoom((await b.roomList.getRooms()).find((r) => r.id === elsewhere).invite)
  await appendProfile(
    b.rooms.get(elsewhere),
    profileBy(idB, { name: 'victor2', look: 1, at: Date.now() + 60000 })
  )
  await until(
    async () => (await a.contactBook.getContacts()).some((c) => c.name === 'victor2'),
    'victor2'
  )
  t.alike(
    (await a.contactBook.getContacts()).find((c) => c.key === idB.hex).rooms.map((r) => r.name),
    ['Design', 'Elsewhere'],
    'with every room you share'
  )

  await t.exception(a.contactBook.setContact('nope', { verified: true }), /someone else/)
  await t.exception(a.contactBook.setContact(idA.hex, { verified: true }), /someone else/)
  await t.exception(a.contactBook.setContact(idB.hex, { verified: 'yes' }), /verified must be/)
  await t.exception(a.contactBook.setContact(idB.hex, { blocked: 1 }), /blocked must be/)

  await a.close()
  await storeA.close()
  const again = (await openAccount(t, swarmA, { dir: dirA, identity: idA })).account
  t.ok(again.contacts.get(idB.hex).verified, 'still verified after a restart')
  t.ok((await again.contactBook.getContacts()).find((c) => c.key === idB.hex).verified)
})

test('should hide whoever you block, and keep them out of the rooms you own', async (t) => {
  t.timeout(120000)
  const { a, b, idA, idB, roomA, roomB, invite, swarmA, swarmC, dirA, storeA } = await twoPeople(t)
  const theirs = await b.roomList.addRoom('Bruno’s', { at: 2 })
  const theirsA = await a.roomList.joinRoom(
    (await b.roomList.getRooms()).find((r) => r.id === theirs).invite
  )
  await b.messages.addMessage(theirs, 'before', { at: 3 })
  await until(
    async () => (await a.messages.getOlder(theirsA, '9')).some((m) => m.text === 'before'),
    'his message'
  )
  await until(async () => (await memberOf(a, roomA, idB.hex)).online, 'bruno online')

  const contacts = new Promise((resolve) => a.once('contacts', resolve))
  await a.contactBook.setContact(idB.hex, { blocked: true })
  t.ok((await contacts).find((c) => c.key === idB.hex).blocked)
  const member = await memberOf(a, roomA, idB.hex)
  t.ok(member.blocked, 'the member list says so')
  t.ok(member.banned, 'and in lia’s room, its owner keeps him out')
  t.absent(member.online, 'he is not online here any more')
  t.alike([...(await a.rooms.get(roomA).people.getBanned())], [idB.hex])
  t.absent(
    (await a.messages.getOlder(theirsA, '9')).some((m) => m.from === idB.hex),
    'his messages are hidden here'
  )
  t.ok((await memberOf(b, theirs, idA.hex)).blocked === false, 'his side keeps its own word')

  await until(() => !b.rooms.get(roomB).base.writable, 'his writer removed')
  await until(
    async () => (await b.roomList.getRooms()).find((r) => r.id === roomB).banned,
    'his list'
  )
  t.pass('his room says the owner removed him')
  await t.exception(b.messages.addMessage(roomB, 'let me in', { at: 4 }), /removed you/)
  t.exception(() => b.calls.joinCall(roomB), /removed you/, 'nor call in it')
  b.readState.markRead(roomB, '999999999999999-ffffffff')
  await new Promise((resolve) => setTimeout(resolve, 1200))
  t.ok(b.rooms.get(roomB), 'his account is still up after the receipt')

  const pushes = []
  a.on('messages', (id, list) => id === theirsA && pushes.push(...list))
  await b.messages.addMessage(theirs, 'after', { at: 5 })
  b.calls.joinCall(theirs)
  const heard = []
  a.on('audio', (id) => id === theirsA && heard.push(id))
  for (let i = 0; i < 5; i++) b.transfers.sendAudio(theirs, b4a.from('voice'), { seq: i, at: i })
  await new Promise((resolve) => setTimeout(resolve, 1000))
  t.is(pushes.length, 0, 'his new message is kept back')
  t.is(a.calls.getCall(theirsA).length, 0, 'his call is not shown')
  t.is(heard.length, 0, 'and his voice never plays')
  await b.calls.leaveCall(theirs)

  const fresh = (await openAccount(t, swarmC, { identity: idB })).account
  await t.exception(fresh.roomList.joinRoom(invite), /refused/, 'a blocked person can’t rejoin')

  await a.close()
  await storeA.close()
  const again = (await openAccount(t, swarmA, { dir: dirA, identity: idA })).account
  t.ok(again.contacts.get(idB.hex).blocked, 'still blocked after a restart')
  t.ok(again._live.get(theirsA).presence.blocked.has(idB.hex), 'his presence stays unheard')
  t.absent((await again.messages.getOlder(theirsA, '9')).some((m) => m.from === idB.hex))

  const back = new Promise((resolve) => {
    again.on(
      'messages',
      (id, list) => id === theirsA && list.some((m) => m.text === 'after') && resolve()
    )
  })
  await again.contactBook.setContact(idB.hex, { blocked: false })
  await back
  t.pass('his kept-back messages come to the view')
  t.alike([...(await again.rooms.get(roomA).people.getBanned())], [], 'the ban is lifted')
  const started = performance.now()
  await fresh.roomList.joinRoom(invite)
  t.comment('rejoined in ' + (performance.now() - started) + ' ms')
  t.pass('and he can join again')
})

test('should keep a ban to the owner, and refuse forged joins and writers', async (t) => {
  const [swarmA, swarmB, swarmC, swarmD, swarmE] = await createSwarms(t, 5)
  const [idA, idB, idC] = [await newIdentity(), await newIdentity(), await newIdentity()]
  const a = await openRoom(t, swarmA, { identity: idA })
  await a.room.people.setOwner()
  const invite = await a.room.getInvite()
  const b = await openRoom(t, swarmB, { identity: idB, invite })
  const writerB = b.room.base.local.key
  await until(async () => (await a.room.people.writersOf(idB.key)).length === 1, 'bruno’s writer')
  t.alike(await a.room.people.writersOf(idB.key), [writerB], 'his signed join names his writer')
  const kept = await a.room.base.view.get('@capy/writers', { key: writerB })
  t.alike(kept.identity, idB.key)

  await b.room.people.setBan(idA.key, true, [a.room.base.local.key])
  const forged = { target: idC.key, banned: true, writers: [], at: Date.now(), key: idA.key }
  forged.proof = idB.sign(signable.ban(a.room.hex, forged))
  await b.room.base.append(Dispatch.encode('@capy/set-ban', forged))
  const self = { target: idA.key, banned: true, writers: [], at: Date.now(), key: idA.key }
  self.proof = idA.sign(signable.ban(a.room.hex, self))
  await a.room.base.append(Dispatch.encode('@capy/set-ban', self))
  await b.room.messages.addMessage('after my bans', { at: 1 })
  await until(
    async () =>
      (await a.room.messages.getMessages()).some((message) => message.text === 'after my bans'),
    'bruno’s bans, then a message'
  )
  t.is((await a.room.people.getBanned()).size, 0, 'none of them is a ban')

  await a.room.people.setBan(idB.key, true, [writerB, a.room.base.key])
  t.ok(a.room.base.writable, 'the owner still writes')
  await until(() => !b.room.base.writable, 'bruno removed')
  t.alike([...(await a.room.people.getBanned())], [idB.hex])
  await appendSigned(a.room, '@capy/set-ban', 'ban', idA, {
    target: idB.key,
    banned: false,
    writers: null,
    at: 1
  })
  t.ok((await a.room.people.getBanned()).has(idB.hex), 'the newest word wins')

  const stranger = crypto.randomBytes(32)
  const wrong = idC.sign(signable.join(a.room.hex, { writer: stranger }))
  await a.room.members.addWriter(stranger, { identity: idB.key, proof: wrong })
  const topic = b4a.toString(
    require('blind-pairing').decodeInvite(require('z32').decode(invite)).discoveryKey,
    'hex'
  )
  const his = idB.sign(signable.join(topic, { writer: stranger }))
  await a.room.members.addWriter(stranger, { identity: idB.key, proof: his })
  await a.room.members.addWriter(stranger, { identity: b4a.alloc(3), proof: his })
  await a.room.members.addWriter(stranger)
  await a.room.base.update()
  t.absent(
    await a.room.base.view.get('@capy/writers', { key: stranger }),
    'no forged identity is kept'
  )
  t.absent(await a.room.base.system.has(stranger), 'and none of them is a writer')
  const legacyStore = new Corestore(await t.tmp())
  replicate(swarmC, legacyStore)
  t.teardown(() => legacyStore.close())
  const legacy = new Room(legacyStore, swarmC, { invite })
  await t.exception(legacy.ready(), /refused/, 'a join that hides who it is is refused')
  const garbage = await askWith(swarmC, invite, crypto.randomBytes(7))
  t.is(garbage, 'PAIRING_REJECTED', 'user data that is no join')
  const claimed = trust.encodeOpenJoin({
    writer: crypto.randomBytes(32),
    identity: idC.key,
    proof: idB.sign(signable.join(topic, { writer: crypto.randomBytes(32) }))
  })
  t.is(await askWith(swarmC, invite, claimed), 'PAIRING_REJECTED', 'a join someone else signed')

  await a.room.people.setBan(idB.key, false)
  t.is((await a.room.people.getBanned()).size, 0)
  const legacy2 = await openRoom(t, swarmD, { invite })
  t.ok(legacy2.room.base.writable, 'a join from before 9.3 works with nobody kept out')
  const again = await openRoom(t, swarmE, { identity: idB, invite })
  t.ok(again.room.base.writable, 'and bruno is back')

  const carlaWriter = crypto.randomBytes(32)
  const hers = idC.sign(signable.join(topic, { writer: carlaWriter }))
  await a.room.members.addWriter(carlaWriter, { identity: idC.key, proof: hers })
  await a.room.base.update()
  t.ok(await a.room.base.system.has(carlaWriter), 'a properly signed join comes in')
  const nobody = crypto.randomBytes(32)
  await a.room.people.setBan(nobody, true, null)
  t.ok((await a.room.people.getBanned()).has(b4a.toString(nobody, 'hex')))
})

test('should find the writers of devices from before 9.3 by the messages they signed', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = await openRoom(t, swarmA, { identity: idA })
  const invite = await a.room.getInvite()
  const b = await openRoom(t, swarmB, { invite })
  b.room.identity = idB
  await b.room.messages.addMessage('signed', { at: 1 })
  await b.room.messages.addMessage('signed too', { at: 2 })
  await a.room.messages.addMessage('mine', { at: 3 })
  b.room.identity = null
  await b.room.messages.addMessage('unsigned', { at: 4 })
  await until(async () => (await a.room.messages.getMessages()).length === 4, 'the messages')
  t.alike(await a.room.people.writersOf(idB.key), [b.room.base.local.key])
  t.alike(await a.room.people.writersOf(idA.key), [a.room.base.local.key])
})

test('should draw an open room’s invite as a QR code, never a secure room’s', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const secureDir = path.join(await t.tmp(), 'secure-rooms')
  const { account } = await openAccount(t, swarm, { identity, secureDir })
  await account.roomList.setProfile({ name: 'lia', look: 0, status: '' })
  const open = await account.roomList.addRoom('Design', { at: 1 })
  const code = account.contactBook.getInviteQr(open)
  t.is(code.invite, (await account.roomList.getRooms())[0].invite)
  t.alike({ size: code.size, rows: code.rows }, qr.qrOf(code.invite), 'the invite, encoded here')
  const secure = await account.roomList.addRoom('Cabinet', { at: 2 }, { secure: true })
  t.exception(() => account.contactBook.getInviteQr(secure), /secure room’s invite has no QR code/)
  t.is((await account.contactBook.getContacts()).length, 0, 'nobody else here')
  t.exception(() => account.contactBook.getInviteQr('nope'), /Room not found/)

  const stranger = b4a.toString(crypto.randomBytes(32), 'hex')
  await account.contactBook.setContact(stranger, { blocked: true })
  const [listed] = await account.contactBook.getContacts()
  t.alike(listed, {
    key: stranger,
    tag: stranger.slice(0, 4),
    name: '',
    look: 0,
    photo: null,
    status: '',
    clears: 0,
    meeting: false,
    safety: safetyCode(identity.hex, stranger),
    verified: false,
    blocked: true,
    saved: false,
    state: null,
    nickname: '',
    note: '',
    rooms: [],
    orgs: [],
    online: false,
    presence: null,
    direct: null,
    adding: []
  })
  t.ok(
    (await account.rooms.get(open).people.getBanned()).has(stranger),
    'and kept out of your room'
  )
  const later = await account.roomList.addRoom('Later', { at: 3 })
  await account.contactBook.setContact(stranger, { blocked: false })
  t.is((await account.rooms.get(open).people.getBanned()).size, 0, 'let back')
  t.is(
    (await account.rooms.get(later).people.getBanned()).size,
    0,
    'a room with no ban is left alone'
  )

  const { account: nobody } = await openAccount(t, swarm)
  await t.exception(
    nobody.contactBook.setContact('ab'.repeat(32), { verified: true }),
    /need an identity/
  )
})

test('should hand the view your photo, and take one from it', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const words = generateWords()
  const store = new Corestore(await t.tmp())
  const session = new Session(store, swarm, memoryWords(words.join(' ')))
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  const opened = new Promise((resolve) => session.once('identity', resolve))
  session.startFresh()
  await opened
  await session.setProfile({ name: 'lia', look: 0, status: '' })
  t.is(session.me.photo, null)
  await session.setProfile({ name: 'lia', look: 0, photo: b4a.toString(PHOTO, 'base64') })
  t.is(session.me.photo, urlOf(PHOTO))
  await t.exception(session.setProfile({ name: 'lia', look: 0, photo: 'AAAA' }), /WebP/)
  await session.setProfile({ name: 'lia', look: 0, photo: null })
  t.is(session.me.photo, null)
})
