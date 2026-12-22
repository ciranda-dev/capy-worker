const test = require('brittle')
const b4a = require('b4a')
const Corestore = require('corestore')
const Session = require('../workers/lib/session')
const Account = require('../workers/lib/account')
const Dispatch = require('../spec/dispatch')
const { MemoryDeviceFile } = require('../workers/lib/devicefile')
const { signable } = require('../workers/lib/identity')
const trust = require('../workers/lib/trust')
const z32 = require('z32')
const crypto = require('hypercore-crypto')
const Protomux = require('protomux')
const c = require('compact-encoding')
const BlindPairing = require('blind-pairing')
const { ContactPost, topicOf, channelIdOf, PROTOCOL } = require('../workers/lib/contactpost')
const { openRoom } = require('./helpers/room')
const {
  createSwarms,
  waitFor,
  memoryWords,
  storage,
  until,
  sleep,
  newIdentity
} = require('./helpers')

const SLOW = { timeout: 240000 }
const noop = () => {}
const offersOf = (account) => account.contactBook.getOffers()

async function openSession(t, swarm, { platform = 'darwin' } = {}) {
  const dir = await storage(t)
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  })
  const session = new Session(store, swarm, memoryWords(), {
    device: { platform },
    keysDir: dir + '-keys',
    deviceFile: new MemoryDeviceFile()
  })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  return session
}

async function person(t, swarm, name) {
  const session = await openSession(t, swarm)
  session.newWords()
  await session.create({ name, look: 1 })
  const account = session.requireAccount()
  account.session = session
  return account
}

async function linkedTo(t, account, swarm) {
  const { link } = account.links.createDeviceLink()
  const session = await openSession(t, swarm, { platform: 'ios' })
  const asked = waitFor(account.session, 'device-link', (view) => view.state === 'asked')
  await session.linkDevice(link)
  await asked
  const ready = waitFor(session, 'identity', (me) => me && session.state === 'ready')
  account.links.answerDeviceLink(true)
  await ready
  return session.requireAccount()
}

async function openAccount(t, swarm, identity, opts = {}) {
  const store = new Corestore(await t.tmp())
  swarm.on('connection', (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  })
  const account = new Account(store.namespace('account'), swarm, { identity, ...opts })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return account
}

async function linkOf(account) {
  return (await account.contactBook.getContactCard()).link
}

async function stateOf(account, key) {
  return (await account.contactBook.getContacts()).find((one) => one.key === key)?.state ?? null
}

const roomsOffered = (account) => offersOf(account).filter((one) => one.kind === 'room')

async function offerFrom(account, key, kind) {
  await until(() => offersOf(account).some((one) => one.from.key === key && one.kind === kind))
  return offersOf(account).find((one) => one.from.key === key && one.kind === kind)
}

test('should read a contact link or key', (t) => {
  const key = 'ab'.repeat(32)
  const reach = b4a.alloc(32, 3)
  const link = trust.contactLinkOf(key, reach)
  t.ok(link.startsWith('capy://contact/'))
  t.alike(trust.contactOf(link), { key, reach }, 'the key and the link’s secret')
  t.alike(
    trust.contactOf(link.slice(0, link.lastIndexOf('/'))),
    { key, reach: null },
    'an old link'
  )
  t.is(trust.contactOf(link + '/x'), null)
  t.is(trust.contactKeyOf(link), key)
  t.is(trust.contactKeyOf(' ' + link.toUpperCase() + '/ '), key, 'as typed or pasted')
  t.is(trust.contactKeyOf(link.slice('capy://contact/'.length, -53)), key, 'its z32 alone')
  t.is(trust.contactKeyOf(key), key, 'or the key in hex')
  t.is(trust.contactKeyOf('capy://device/' + key), null)
  t.is(trust.contactKeyOf('ab'), null)
  t.is(trust.contactKeyOf(7), null)
})

test('should check the shape of contacts, offers and adds', (t) => {
  const key = b4a.alloc(32)
  const contact = { key, by: key, name: 'lia', nickname: 'Lia', note: 'from the design room' }
  t.ok(trust.isContactRecord(contact))
  t.ok(trust.isContactRecord({ ...contact, nickname: null, note: null }), 'as old records read')
  t.absent(trust.isContactRecord({ ...contact, note: 'n'.repeat(501) }))
  const offer = {
    id: 'ab',
    key,
    by: key,
    kind: 'dm',
    state: 'new',
    invite: 'x',
    name: 'r',
    person: 'p'
  }
  t.ok(trust.isContactOfferRecord(offer))
  t.absent(trust.isContactOfferRecord({ ...offer, kind: 'group' }))
  t.absent(trust.isContactOfferRecord({ ...offer, state: 'seen' }))
  const add = { key, by: key, kind: 'room', state: 'waiting', room: 'r1', invite: 'x' }
  t.ok(trust.isContactAddRecord(add))
  t.absent(trust.isContactAddRecord({ ...add, state: 'done' }))
  t.absent(trust.isContactAddRecord({ ...add, room: '' }))
})

test('should sign an old contact the way it always was', (t) => {
  const record = { key: b4a.alloc(32, 1), verified: true, blocked: false, name: 'lia', at: 5 }
  const old = signable.contact('aa', record)
  t.is(signable.contact('aa', { ...record, saved: false, nickname: null, note: null }), old)
  t.not(signable.contact('aa', { ...record, saved: true }), old)
  t.not(signable.contact('aa', { ...record, reach: b4a.alloc(32) }), old, 'nor its link’s secret')
})

test('should find a contact link shared in a chat', (t) => {
  const { contactIn } = require('../workers/lib/invitecard')
  const link = trust.contactLinkOf('cd'.repeat(32), b4a.alloc(32, 1))
  t.is(contactIn('add me: ' + link + '.'), link)
  t.is(contactIn('`' + link + '`'), null, 'not one in code')
  t.is(contactIn('nothing here'), null)
  t.is(contactIn(7), null, 'nor in anything not text')
})

test('should list an organization’s people with the contacts', SLOW, async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const ana = await person(t, swarm, 'ana')
  const key = 'ef'.repeat(32)
  ana.extension = {
    directory: () =>
      Promise.resolve([
        { key, org: 'Acme' },
        { key: ana.me, org: 'Acme' }
      ])
  }
  const people = await ana.contactBook.getContacts()
  t.is(people.length, 1, 'not you')
  t.alike(people[0].orgs, ['Acme'])
  t.is(people[0].name, '')
  const directory = ana.extension
  ana.extension = { directory: () => Promise.reject(new Error('closing')) }
  t.alike(await ana.contactBook.getContacts(), [], 'an organization that fails leaves the rest')
  ana.extension = directory
  await ana.contactBook.setContact(key, { nickname: 'Ed' })
  const saved = await ana.contactBook.getContacts()
  t.alike(
    saved.map((one) => [one.nickname, one.orgs]),
    [['Ed', ['Acme']]],
    'a contact in it listed once'
  )
  ana.extension = null
})

test('should become contacts only once both say yes, on every device', SLOW, async (t) => {
  const [swarmA, swarmA2, swarmB] = await createSwarms(t, 3)
  const ana = await person(t, swarmA, 'ana')
  const phone = await linkedTo(t, ana, swarmA2)
  const bruno = await person(t, swarmB, 'bruno')

  await t.exception(ana.contactBook.saveContact('not a key'), /isn’t a contact link or key/)
  await t.exception(ana.contactBook.saveContact(ana.me), /That’s you/)
  t.is(await ana.contactBook.saveContact(await linkOf(bruno)), bruno.me)
  t.is(await stateOf(ana, bruno.me), 'sent', 'request sent')
  await ana.contactBook.setContact(bruno.me, { nickname: 'Bru', note: 'met at the meetup' })
  await t.exception(ana.contactBook.setContact(bruno.me, { note: 'n'.repeat(501) }), /at most 500/)
  await t.exception(ana.contactBook.setContact(bruno.me, { nickname: 7 }), /nickname must be text/)
  const long = 'n'.repeat(trust.MAX_CONTACT_NAME + 1)
  await t.exception(
    ana.contactBook.setContact(bruno.me, { nickname: long }),
    /A nickname is at most/
  )
  await until(() => phone.contacts.get(bruno.me)?.note === 'met at the meetup', 'the phone')

  const asked = await offerFrom(bruno, ana.me, 'contact')
  t.is(asked.from.name, 'ana')
  t.absent(asked.invite)
  t.is(await stateOf(bruno, ana.me), 'asked')
  t.is(await bruno.contactBook.answerOffer(asked.id, true), null)
  t.is(await stateOf(bruno, ana.me), 'mutual')
  await until(
    async () => (await stateOf(phone, bruno.me)) === 'mutual',
    'mutual on ana’s phone too'
  )
  await until(async () => (await stateOf(ana, bruno.me)) === 'mutual', 'and on her computer')
  t.is(bruno.contacts.get(ana.me).nickname || '', '', 'a nickname stays on its own side')
})

test('should become contacts at once when both ask', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const ana = await person(t, swarmA, 'ana')
  const bruno = await person(t, swarmB, 'bruno')
  const [linkA, linkB] = await Promise.all([linkOf(ana), linkOf(bruno)])
  await Promise.all([ana.contactBook.saveContact(linkB), bruno.contactBook.saveContact(linkA)])
  await until(async () => (await stateOf(ana, bruno.me)) === 'mutual', 'ana')
  await until(async () => (await stateOf(bruno, ana.me)) === 'mutual', 'bruno')
  t.pass('mutual on both sides')
})

test('should ignore, cancel, remove and block without telling anyone', SLOW, async (t) => {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const ana = await person(t, swarmA, 'ana')
  const bruno = await person(t, swarmB, 'bruno')
  const carla = await person(t, swarmC, 'carla')
  const linkB = await linkOf(bruno)

  await carla.contactBook.saveContact(linkB)
  const ignored = await offerFrom(bruno, carla.me, 'contact')
  await bruno.contactBook.answerOffer(ignored.id, false)
  t.is(await stateOf(carla, bruno.me), 'sent', 'carla is not told')
  await carla.contactBook.setContact(bruno.me, { saved: false })
  t.is(await stateOf(carla, bruno.me), null, 'she cancels')
  await carla.contactBook.saveContact(linkB)
  await until(() => carla.contactAdds.get(bruno.me + '/contact').state === 'sent', 'asked again')
  t.absent(
    offersOf(bruno).some((one) => one.from.key === carla.me),
    'an ignored request stays quiet'
  )

  await ana.contactBook.saveContact(linkB)
  const late = await offerFrom(bruno, ana.me, 'contact')
  await ana.contactBook.setContact(bruno.me, { saved: false })
  await bruno.contactBook.answerOffer(late.id, true)
  await until(
    async () => (await stateOf(bruno, ana.me)) === null,
    'a cancelled request can’t be accepted'
  )
  t.is(await stateOf(ana, bruno.me), null)

  await ana.contactBook.saveContact(linkB)
  await bruno.contactBook.answerOffer((await offerFrom(bruno, ana.me, 'contact')).id, true)
  await until(async () => (await stateOf(ana, bruno.me)) === 'mutual', 'contacts')
  await ana.contactBook.setContact(bruno.me, { saved: false })
  t.is(await stateOf(ana, bruno.me), null, 'removed on ana’s side')
  t.is(await stateOf(bruno, ana.me), 'mutual', 'only on her side')
  await bruno.contactBook.directRoom(ana.me, 'Still there?')
  const after = await offerFrom(ana, bruno.me, 'dm')
  t.is(after.text, 'Still there?', 'his message comes to her as a request, and he is not told')

  await bruno.contactBook.setContact(carla.me, { blocked: true })
  await carla.contactBook.setContact(bruno.me, { saved: false })
  await carla.contactBook.saveContact(linkB)
  await sleep(3000)
  t.absent(
    offersOf(bruno).some((one) => one.from.key === carla.me),
    'a blocked person’s request never shows'
  )
})

test('should ask with a first message, and say nothing more until they reply', SLOW, async (t) => {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const ana = await person(t, swarmA, 'ana')
  const bruno = await person(t, swarmB, 'bruno')
  const carla = await person(t, swarmC, 'carla')
  await ana.contactBook.saveContact(await linkOf(bruno))
  await ana.contactBook.setContact(bruno.me, { nickname: 'Bru (sales)' })

  await t.exception(ana.contactBook.directRoom(bruno.me), /Write a message first/)
  await t.exception(ana.contactBook.directRoom(bruno.me, '  '), /Write a message first/)
  await t.exception(ana.contactBook.directRoom(bruno.me, 7), /Write a message first/)
  await t.exception(ana.contactBook.directRoom(bruno.me, 'x'.repeat(1001)), /at most 1000/)
  ana.messages.addMessage = () => Promise.reject(new Error('Disk full'))
  await t.exception(ana.contactBook.directRoom(bruno.me, 'Hi'), /Disk full/)
  delete ana.messages.addMessage
  t.ok(
    (await ana.getRooms()).every((room) => !room.info?.direct),
    'the room it made is left'
  )
  const directId = await ana.contactBook.directRoom(bruno.me, 'Hi, it’s Ana from the meetup')
  t.is(await ana.contactBook.directRoom(bruno.me), directId, 'one direct room per person')
  t.is(ana.rooms.get(directId).name, 'ana', 'named by profiles, never by a nickname')
  await t.exception(
    ana.addMessage(directId, 'hello?', { at: Date.now() }),
    /Wait for them to reply/
  )
  await t.exception(
    ana.roomOpen._posting(directId),
    /Wait for them to reply/,
    'nor files, polls or anything else'
  )
  const waiting = (await ana.getRooms()).find((room) => room.id === directId)
  t.alike(
    waiting.direct,
    { key: bruno.me, name: 'Bru (sales)', waiting: true },
    'by her own name for him'
  )

  const offer = await offerFrom(bruno, ana.me, 'dm')
  t.is(offer.text, 'Hi, it’s Ana from the meetup', 'the request carries the first message')
  t.is(offer.from.name, 'ana')
  t.ok(
    (await bruno.getRooms()).every((room) => !room.info?.direct),
    'not in it before replying'
  )
  const roomId = await bruno.contactBook.answerOffer(offer.id, true)
  t.ok((await bruno.getRooms()).some((room) => room.id === roomId && room.info?.direct))
  await t.exception(bruno.contactBook.answerOffer(offer.id, true), /That invite is gone/)
  await until(async () => {
    const room = (await ana.getRooms()).find((one) => one.id === directId)
    return room.direct?.key === bruno.me && !room.direct.waiting
  }, 'bruno in the room')
  await ana.addMessage(directId, 'Thanks for replying', { at: Date.now() })
  t.pass('ana can write once he took the conversation')
  t.is(await stateOf(ana, bruno.me), 'sent', 'replying is not becoming contacts')

  await carla.contactBook.saveContact(await linkOf(bruno))
  await carla.contactBook.directRoom(bruno.me, 'Hello')
  const asked = await offerFrom(bruno, carla.me, 'dm')
  t.is(await bruno.contactBook.answerOffer(asked.id, false), null)
  t.ok(bruno.contacts.get(carla.me).ignored, 'ignoring her drops her next message requests')
  const other = await carla.addRoom('Another', { at: Date.now() })
  const invite = await carla.rooms.get(other).members.inviteFor(bruno.identity.key)
  t.ok(await bruno.contactBook._receive(carla.me, { kind: 'dm', invite, text: 'again' }))
  t.absent(offersOf(bruno).some((one) => one.from.key === carla.me && one.kind === 'dm'))
})

test('should open a direct room at once between contacts', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const ana = await person(t, swarmA, 'ana')
  const bruno = await person(t, swarmB, 'bruno')
  await ana.contactBook.saveContact(await linkOf(bruno))
  await bruno.contactBook.answerOffer((await offerFrom(bruno, ana.me, 'contact')).id, true)
  await until(async () => (await stateOf(ana, bruno.me)) === 'mutual', 'contacts')

  const t0 = await stateOf(ana, bruno.me)
  t.is(t0, 'mutual')
  const people = await ana.contactBook.getContacts()
  t.absent(people.find((one) => one.key === bruno.me).online, 'no presence without a shared room')
  const [directId, ...same] = await Promise.all([
    ana.contactBook.directRoom(bruno.me),
    ana.contactBook.directRoom(bruno.me, 'No request needed'),
    ana.contactBook.directRoom(bruno.me)
  ])
  t.alike(same, [directId, directId], 'one room for calls made at once')
  await until(
    async () => (await bruno.getRooms()).some((room) => room.info?.direct),
    'bruno joins by himself'
  )
  await until(
    () => !offersOf(bruno).some((one) => one.kind === 'dm' && one.from.key === ana.me),
    'no request left'
  )
  t.is(await ana.contactBook.directRoom(bruno.me, 'Still here'), directId)

  const groupId = await ana.addRoom('Group', { at: Date.now() })
  const invite = await ana.rooms.get(groupId).members.inviteFor(bruno.identity.key)
  t.ok(await bruno.contactBook._receive(ana.me, { kind: 'dm', invite, text: 'Come in' }))
  const id = b4a.toString(crypto.hash(b4a.from(invite)), 'hex')
  await until(() => bruno.contactOffers.get(id)?.state === 'joined', 'bruno takes it')
  await until(
    async () => (await bruno.getRooms()).every((room) => room.name !== 'Group'),
    'and leaves a room that is not a room of two'
  )
})

test('should add someone to a room only once they say yes', SLOW, async (t) => {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const ana = await person(t, swarmA, 'ana')
  const bruno = await person(t, swarmB, 'bruno')
  const carla = await person(t, swarmC, 'carla')

  await ana.contactBook.saveContact(await linkOf(bruno))
  const roomId = await ana.addRoom('Design', { at: Date.now() })
  await t.exception(ana.contactBook.addToRoom(roomId, []), /keys must list/)
  await t.exception(ana.contactBook.addToRoom(roomId, [ana.me]), /That’s you/)
  t.alike(await ana.contactBook.addToRoom(roomId, [bruno.me]), { added: [bruno.me], already: [] })
  const offer = await offerFrom(bruno, ana.me, 'room')
  t.is(offer.invite.name, 'Design', 'the invite card names the room')
  await until(() => ana.contactAdds.get(bruno.me + '/' + roomId).state === 'sent', 'sent')
  await ana.contactBook.addToRoom(roomId, [bruno.me])
  await until(() => ana.contactAdds.get(bruno.me + '/' + roomId).state === 'sent', 'sent again')
  t.is(roomsOffered(bruno).length, 1, 'asked again, one invite card for the room')
  t.absent(offer.invite.secure)
  await sleep(500)
  t.ok(
    (await bruno.getRooms()).every((room) => room.name !== 'Design'),
    'he never joins by himself'
  )

  await bruno.contactBook.setContact(ana.me, { blocked: true })
  t.is(roomsOffered(bruno).length, 0, 'blocking them hides what they sent')
  await bruno.contactBook.setContact(ana.me, { blocked: false })
  const roomOfBruno = await bruno.contactBook.answerOffer(offer.id, true)
  await until(async () => {
    const members = await ana.getMembers(roomId)
    return members.some((member) => member.key === bruno.me)
  }, 'bruno in the room')
  t.alike(
    await ana.contactBook.addToRoom(roomId, [bruno.me]),
    { added: [], already: [bruno.me] },
    'someone already there is not asked again'
  )
  t.ok(roomOfBruno)

  await carla.contactBook.setContact(ana.me, { blocked: true })
  await t.exception(carla.contactBook.directRoom(ana.me), /Unblock them first/)
  await ana.contactBook.addToRoom(roomId, [carla.me])
  await sleep(3000)
  t.is(roomsOffered(carla).length, 0, 'a blocked person’s invites never show')
  t.is(ana.contactAdds.get(carla.me + '/' + roomId).state, 'waiting')
})

test('should let in only the identity an invite is for, and only once', SLOW, async (t) => {
  const [swarmA, swarmB, swarmC, swarmD] = await createSwarms(t, 4)
  const [idA, idB, idC] = await Promise.all([newIdentity(), newIdentity(), newIdentity()])
  const ana = await openAccount(t, swarmA, idA)
  const bruno = await openAccount(t, swarmB, idB)
  const carla = await openAccount(t, swarmC, idC)
  const again = await openAccount(t, swarmD, idB)

  const roomId = await ana.addRoom('Design', { at: Date.now() })
  const room = ana.rooms.get(roomId)
  const invite = await room.members.inviteFor(idB.key)
  t.not(invite, room.invite, 'a new invite, not the room’s')
  t.is(await room.getInvite(), room.invite, 'the room’s own invite stays the one it shares')

  await t.exception(carla.joinRoom(invite), /The room refused this invite/, 'another identity')
  const joined = await bruno.joinRoom(invite)
  t.is(bruno.rooms.get(joined).invite, room.invite, 'his other devices join by the room’s invite')
  await until(async () => {
    const used = await room.base.view.get('@capy/invites', { id: (await bound(room)).id })
    return used.used
  }, 'the invite marked as used')
  await t.exception(again.joinRoom(invite), /The room refused this invite/, 'used twice')
})

async function bound(room) {
  for (const one of await room.base.view.find('@capy/invites', {}).toArray()) {
    if (one.for) return one
  }
}

test('should ignore contact records not signed by the account’s identity', SLOW, async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const ana = await person(t, swarm, 'ana')
  const mallory = await newIdentity()
  const record = {
    id: 'ab'.repeat(16),
    key: b4a.alloc(32, 1),
    kind: 'room',
    invite: 'x',
    name: 'Trap',
    person: 'eve',
    state: 'new',
    at: Date.now(),
    by: mallory.key
  }
  record.proof = mallory.sign(signable.contactOffer(ana.hex, record))
  await ana.base.append(Dispatch.encode('@capy/set-contact-offer', record))
  await ana.base.append(
    Dispatch.encode('@capy/set-contact-offer', { ...record, by: ana.identity.key })
  )
  await ana.base.update()
  t.absent(await ana.view.get('@capy/contact-offers', { id: record.id }))
})

test('should answer only the one who proves who they are on this connection', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB, idC] = await Promise.all([newIdentity(), newIdentity(), newIdentity()])
  const got = []
  const reach = b4a.alloc(32, 5)
  const post = new ContactPost(swarmB, {
    identity: idB,
    reach,
    blocked: (key) => key === idC.hex,
    revokedOf: () => null,
    provenOn: () => null,
    receive: (from, m) => (got.push([from, m.invite]), true),
    outbox: () => [],
    delivered: noop
  })
  t.teardown(() => post.close())
  await post._topic.flushed()
  swarmA.join(topicOf(reach), { server: false, client: true })
  const socket = await new Promise((resolve) => swarmA.once('connection', resolve))

  const dial = (hello) =>
    new Promise((resolve) => {
      const heard = []
      const channel = Protomux.from(socket).createChannel({
        protocol: PROTOCOL,
        id: channelIdOf(socket.handshakeHash, reach),
        onclose: () => resolve(heard)
      })
      setTimeout(() => channel.close(), 1500)
      const message = channel.addMessage({
        encoding: c.raw,
        onmessage: (raw) => {
          heard.push(JSON.parse(b4a.toString(raw)))
          if (heard.length > 1) return channel.close()
          message.send(b4a.alloc(8193))
          message.send(b4a.from('null'))
          message.send(b4a.from('not json'))
          message.send(b4a.from(JSON.stringify(hello)))
          message.send(
            b4a.from(JSON.stringify({ t: 'invite', id: 'i', kind: 'room', invite: 'x' }))
          )
        }
      })
      channel.open()
    })
  const helloOf = (identity, key, data) => ({
    t: 'hello',
    key,
    proof: b4a.toString(identity.sign(data), 'hex')
  })
  const mine = signable.contactHello(socket.handshakeHash, socket.publicKey)
  const theirs = signable.contactHello(socket.handshakeHash, socket.remotePublicKey)

  const echoed = await dial(helloOf(idA, idA.hex, theirs))
  t.is(echoed[0].key, idB.hex, 'on a link’s channel the one called proves who it is first')
  t.is(echoed.length, 1, 'a hello signed for the other end of the connection gets nothing more')
  const posing = await dial(helloOf(idA, idC.hex, mine))
  t.is(posing.length, 1, 'nor one that names someone else')
  const blocked = await dial(helloOf(idC, idC.hex, mine))
  t.is(blocked.length, 1, 'nor a blocked person, who is just never answered')
  const honest = await dial(helloOf(idA, idA.hex, mine))
  t.alike(honest[1], { t: 'ok', id: 'i' })
  t.alike(got, [[idA.hex, 'x']], 'and hears the invite')

  const called = socketOf(swarmB, swarmA)
  const watching = called.listenerCount('close')
  post.setReach(b4a.alloc(32, 6))
  t.is(called.listenerCount('close'), watching, 'a new link watches the connection only once')
  const ids = post._muxes.get(Protomux.from(called))
  post._pairOn(called)
  t.is(post._muxes.get(Protomux.from(called)), ids, 'and pairs it only once')
})

test('should keep a member from spending or moving someone’s invite', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB, idC] = await Promise.all([newIdentity(), newIdentity(), newIdentity()])
  const ana = await openAccount(t, swarmA, idA)
  const bruno = await openAccount(t, swarmB, idB)
  const roomId = await ana.addRoom('Design', { at: Date.now() })
  const invite = await ana.rooms.get(roomId).members.inviteFor(idC.key)
  const joined = await bruno.joinRoom(ana.rooms.get(roomId).invite)
  const room = bruno.rooms.get(joined)
  const bound = async () => {
    for (const one of await room.base.view.find('@capy/invites', {}).toArray()) {
      if (one.for) return one
    }
  }
  await until(async () => !!(await bound()), 'the invite on bruno’s side')
  const before = await bound()
  t.is(z32.encode(before.invite), invite)
  const tries = [
    { ...before, used: true, publicKey: b4a.alloc(32, 9) },
    { ...before, used: true, expires: Date.now() + 1000 },
    { ...before, used: true, for: idB.key },
    { ...before, for: null },
    { ...before, used: false, expires: 1 }
  ]
  for (const record of tries) await room.base.append(Dispatch.encode('@capy/add-invite', record))
  await room.base.update()
  t.alike(await bound(), before, 'none of it changes the invite')
  await room.base.append(Dispatch.encode('@capy/add-invite', { ...before, used: true }))
  await room.base.update()
  t.absent((await bound()).used, 'nor is it spent before its person joins')
  const other = await ana.addRoom('Other', { at: Date.now() })
  const theirs = {
    ...before,
    id: b4a.alloc(32, 7),
    invite: z32.decode(ana.rooms.get(other).invite)
  }
  await room.base.append(Dispatch.encode('@capy/add-invite', theirs))
  await room.base.update()
  t.absent(
    await room.base.view.get('@capy/invites', { id: theirs.id }),
    'a member can’t add another room’s invite'
  )
  const spent = { ...before, id: b4a.alloc(32, 8), used: true }
  const inside = { ...before, id: b4a.alloc(32, 9), for: idB.key }
  for (const record of [spent, inside]) {
    await room.base.append(Dispatch.encode('@capy/add-invite', record))
  }
  await room.base.update()
  t.absent(await room.base.view.get('@capy/invites', { id: spent.id }), 'nor a new one spent')
  t.absent(
    await room.base.view.get('@capy/invites', { id: inside.id }),
    'nor one for someone already in'
  )
})

test('should check a message request where it arrives', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const ana = await person(t, swarmA, 'ana')
  const bruno = await person(t, swarmB, 'bruno')
  const roomId = await bruno.addRoom('Elsewhere', { at: Date.now() })
  const invite = await bruno.rooms.get(roomId).members.inviteFor(ana.identity.key)
  const dm = (text) => ana.contactBook._receive(bruno.me, { kind: 'dm', invite, text })
  t.is(await dm('x'.repeat(1001)), false, 'too long')
  t.is(await dm(7), false, 'not text')
  t.is(await dm('y'.repeat(1000)), true, 'up to 1000 characters')
  t.is((await offerFrom(ana, bruno.me, 'dm')).text, 'y'.repeat(1000))
})

test('should take a contact request at once when they asked first', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const ana = await person(t, swarmA, 'ana')
  const bruno = await person(t, swarmB, 'bruno')
  await bruno.contactBook.saveContact(await linkOf(ana))
  await offerFrom(ana, bruno.me, 'contact')
  await ana.contactBook.saveContact(bruno.me)
  t.is(await stateOf(ana, bruno.me), 'mutual', 'saving him answers his request')
  await until(async () => (await stateOf(bruno, ana.me)) === 'mutual', 'and he hears it')
  t.is(offersOf(ana).length, 0)
})

test('should hold contact requests back once 50 are waiting', SLOW, async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const ana = await person(t, swarm, 'ana')
  for (let i = 0; i < 50; i++) {
    const from = b4a.toString(b4a.alloc(32, i + 1), 'hex')
    t.is(await ana.contactBook._receive(from, { kind: 'contact', at: i, person: 'p' }), true)
  }
  const late = 'ff'.repeat(32)
  t.is(await ana.contactBook._receive(late, { kind: 'contact', at: 1 }), null, 'no answer yet')
})

test('should hold an invite back once 50 are waiting for an answer', SLOW, async (t) => {
  const [swarm, swarmB] = await createSwarms(t, 2)
  const ana = await person(t, swarm, 'ana')
  const bruno = await person(t, swarmB, 'bruno')
  const elsewhere = await bruno.addRoom('Elsewhere', { at: Date.now() })
  const other = await ana.addRoom('Other', { at: Date.now() })
  const room = ana.rooms.get(other)
  const from = 'ab'.repeat(32)
  t.is(await ana.contactBook._receive(from, { kind: 'dm', invite: 'nope' }), false, 'no to junk')
  for (let i = 0; i < 50; i++) {
    const record = { id: 'o' + i, key: from, kind: 'room', name: 'r', person: 'p', state: 'new' }
    await ana.contactBook._setOffer({
      ...record,
      invite: await room.members.inviteFor(b4a.alloc(32, i))
    })
  }
  const invite = bruno.rooms.get(elsewhere).invite
  t.is(await ana.contactBook._receive(from, { kind: 'room', invite }), null, 'no answer yet')
  await ana.contactBook.answerOffer('o0', false)
  t.absent(ana.contacts.get(from)?.ignored, 'declining a room invite ignores nobody')
  t.is(await ana.contactBook._receive(from, { kind: 'room', invite }), true)
})

test('should add people to a secure room from its owner, with today’s invite', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = await Promise.all([newIdentity(), newIdentity()])
  const ana = await openAccount(t, swarmA, idA, { secureDir: await t.tmp() })
  const bruno = await openAccount(t, swarmB, idB)
  await ana.contactBook.saveContact(await linkOf(bruno))
  const roomId = await ana.roomList.addRoom('Talk', { at: Date.now() }, { secure: true })
  t.alike(await ana.contactBook.addToRoom(roomId, [idB.hex]), { added: [idB.hex], already: [] })
  const offer = await offerFrom(bruno, idA.hex, 'room')
  t.ok(offer.invite.secure)
  t.is(offer.invite.invite, ana.rooms.get(roomId).invite, 'the room’s own invite')
  await t.exception(ana.contactBook.directRoom(idA.hex), /That’s you/)

  const room = ana.rooms.get(roomId)
  await t.exception(bruno.contactBook._todaysInvite(room), /Only the room’s owner/)
  await t.exception(
    room.members.inviteFor(idB.key),
    /too many open invites/,
    'a secure room binds no invite to one person'
  )
  const today = await room.base.view.findOne('@capy/invites', {})
  const stale = { ...today, id: b4a.alloc(today.id.byteLength), expires: 1 }
  await room.base.append(Dispatch.encode('@capy/add-invite', stale))
  await room.base.update()
  await t.exception(ana.contactBook.addToRoom(roomId, [idB.hex]), /invite has expired/)
})

test('should ignore contact adds not signed by the account’s identity', SLOW, async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const ana = await person(t, swarm, 'ana')
  const mallory = await newIdentity()
  const record = {
    key: b4a.alloc(32, 1),
    room: 'r1',
    kind: 'room',
    invite: 'x',
    state: 'waiting',
    at: Date.now(),
    by: ana.identity.key
  }
  record.proof = mallory.sign(signable.contactAdd(ana.hex, record))
  await ana.base.append(Dispatch.encode('@capy/set-contact-add', record))
  await ana.base.append(Dispatch.encode('@capy/set-contact-add', { ...record, by: mallory.key }))
  await ana.base.update()
  t.absent(await ana.view.get('@capy/contact-adds', { key: record.key, room: 'r1' }))
})

test(
  'should open a person’s channel only on their devices, where no one else can tell',
  SLOW,
  async (t) => {
    const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
    const ana = await person(t, swarmA, 'ana')
    const bruno = await person(t, swarmB, 'bruno')
    const carla = await person(t, swarmC, 'carla')
    const roomId = await ana.addRoom('Design', { at: Date.now() })
    await bruno.joinRoom(ana.rooms.get(roomId).invite)
    await carla.joinRoom(ana.rooms.get(roomId).invite)
    await until(
      () => carla.contactBook._provenOn(socketOf(swarmC, swarmA)) === ana.me,
      'carla sees ana'
    )
    await until(
      () => ana.contactBook._provenOn(socketOf(swarmA, swarmB)) === bruno.me,
      'ana sees bruno'
    )

    const toAna = socketOf(swarmC, swarmA)
    const heard = []
    const post = carla.contactBook.post
    const answer = post._answer.bind(post)
    post._answer = (socket, id, room) => {
      if (socket === toAna) heard.push(id)
      answer(socket, id, room)
    }
    const keys = [ana.identity.key, bruno.identity.key]
    for (const key of keys) {
      const id = channelIdOf(toAna.handshakeHash, key)
      Protomux.from(toAna).pair({ protocol: PROTOCOL, id }, () => heard.push(id))
    }

    await ana.contactBook.directRoom(bruno.me, 'hi')
    await offerFrom(bruno, ana.me, 'dm')
    t.pass('reached through the room’s connection, with no link')
    await sleep(1000)
    t.alike(heard, [], 'carla, in the same room and knowing every key, sees no channel for bruno')
  }
)

test('should reach each other when two people ask at once', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const ana = await person(t, swarmA, 'ana')
  const bruno = await person(t, swarmB, 'bruno')
  const roomId = await ana.addRoom('Design', { at: Date.now() })
  await bruno.joinRoom(ana.rooms.get(roomId).invite)
  await until(
    () => ana.contactBook._provenOn(socketOf(swarmA, swarmB)) === bruno.me,
    'ana sees bruno'
  )
  await until(
    () => bruno.contactBook._provenOn(socketOf(swarmB, swarmA)) === ana.me,
    'bruno sees ana'
  )
  await Promise.all([
    ana.contactBook.directRoom(bruno.me, 'hi'),
    bruno.contactBook.directRoom(ana.me, 'hello')
  ])
  await Promise.all([offerFrom(bruno, ana.me, 'dm'), offerFrom(ana, bruno.me, 'dm')])
  t.pass('both requests arrive over the one connection')
  ana.calls.joinCall(roomId)
  const messages = ana._live.get(roomId).presence.messages
  t.is(messages.sendQuestionTo('ff'.repeat(32), {}), 0, 'a question goes only to its person')
  await ana.calls.leaveCall(roomId)
})

test('should not be found by an old link once it is reset', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const ana = await person(t, swarmA, 'ana')
  const bruno = await person(t, swarmB, 'bruno')
  const old = await linkOf(bruno)
  t.is(await linkOf(bruno), old, 'the same link until it is reset')
  const again = await openAccount(t, swarmB, bruno.identity)
  t.is(await linkOf(again), old, 'and the same first link on every device')
  await again.close()
  const reset = (await bruno.contactBook.getContactCard({ reset: true })).link
  t.not(reset, old)
  await ana.contactBook.saveContact(old)
  await ana.contactBook.directRoom(bruno.me, 'hi')
  await sleep(4000)
  t.is(offersOf(bruno).length, 0, 'the old link no longer finds him')
  await ana.contactBook.saveContact(reset)
  await offerFrom(bruno, ana.me, 'dm')
  t.pass('the new one does')
  const kept = () => ana.contacts.get(bruno.me).reach
  await until(() => b4a.equals(kept(), trust.contactOf(reset).reach), 'kept once he answered on it')

  await ana.contactBook.saveContact(old)
  const roomId = await ana.addRoom('Design', { at: Date.now() })
  await ana.contactBook.addToRoom(roomId, [bruno.me])
  await offerFrom(bruno, ana.me, 'room')
  t.alike(kept(), trust.contactOf(reset).reach, 'the old link pasted again never replaces it')
})

test('should end an ask nobody takes, as on a link reset before it was used', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const ana = await person(t, swarmA, 'ana')
  const bruno = await person(t, swarmB, 'bruno')
  const old = await linkOf(bruno)
  await bruno.contactBook.getContactCard({ reset: true })
  await ana.contactBook.saveContact(old)
  const roomId = await ana.addRoom('Design', { at: Date.now() })
  await ana.contactBook.addToRoom(roomId, [bruno.me])
  await sleep(3000)
  const contact = async () =>
    (await ana.contactBook.getContacts()).find((one) => one.key === bruno.me)
  t.is((await contact()).state, 'sent')
  t.is((await contact()).adding.length, 2, 'still asking')

  await ana.contactBook._expire(Date.now() + 29 * 24 * 60 * 60 * 1000)
  t.is((await contact()).adding.length, 2, 'not before a month')
  await ana.contactBook._expire(Date.now() + 31 * 24 * 60 * 60 * 1000)
  t.absent(await contact(), 'the request is gone, as if she cancelled it')
  t.is(ana.contactAdds.get(bruno.me + '/' + roomId).state, 'dropped', 'and the room’s invite')
  t.is(offersOf(bruno).length, 0)
})

test('should say nothing to someone posing on a link’s topic', SLOW, async (t) => {
  const [swarmA, swarmC] = await createSwarms(t, 2)
  const ana = await person(t, swarmA, 'ana')
  const [bruno, carla] = await Promise.all([newIdentity(), newIdentity()])
  const reach = b4a.alloc(32, 8)
  const heard = []
  let called = 0
  swarmC.on('connection', (socket) => {
    const id = channelIdOf(socket.handshakeHash, reach)
    Protomux.from(socket).pair({ protocol: PROTOCOL, id }, () => {
      called++
      const channel = Protomux.from(socket).createChannel({
        protocol: PROTOCOL,
        id,
        onopen: () => message.send(b4a.from(JSON.stringify(hello)))
      })
      const proof = carla.sign(signable.contactHello(socket.handshakeHash, socket.publicKey))
      const hello = { t: 'hello', key: carla.hex, proof: b4a.toString(proof, 'hex') }
      const message = channel.addMessage({
        encoding: c.raw,
        onmessage: (raw) => heard.push(b4a.toString(raw))
      })
      channel.open()
    })
  })
  await swarmC.join(topicOf(reach), { server: true, client: false }).flushed()
  await ana.contactBook.saveContact(trust.contactLinkOf(bruno.hex, reach))
  await until(() => swarmA.connections.size > 0, 'ana finds the topic')
  await until(() => called > 0, 'ana calls on the link’s channel')
  await sleep(1000)
  t.alike(heard, [], 'carla, holding bruno’s link, never learns who calls him')
})

test(
  'should decline an invite the room refuses, and keep one for a room already here',
  SLOW,
  async (t) => {
    const [swarmA, swarmB] = await createSwarms(t, 2)
    const ana = await person(t, swarmA, 'ana')
    const bruno = await person(t, swarmB, 'bruno')
    const roomId = await bruno.addRoom('Design', { at: Date.now() })
    const room = bruno.rooms.get(roomId)
    const offer = async (id, invite) => {
      const record = { id, key: bruno.me, kind: 'room', invite, name: 'Design', person: 'bruno' }
      await ana.contactBook._setOffer({ ...record, state: 'new' })
    }
    await offer('o1', 'x')
    await t.exception(ana.contactBook.answerOffer('o1', true), /invite is not valid/)
    t.is(ana.contactOffers.get('o1').state, 'new', 'an invite that is not one stays')

    await offer('o2', await room.members.inviteFor(b4a.alloc(32, 1)))
    await t.exception(ana.contactBook.answerOffer('o2', true), /The room refused this invite/)
    t.is(ana.contactOffers.get('o2').state, 'declined')

    const joined = await ana.joinRoom(room.invite)
    await offer('o3', await room.members.inviteFor(b4a.alloc(32, 2)))
    ana.roomList.joinRoom = () =>
      Promise.reject(Object.assign(new Error('The room refused this invite'), { refused: true }))
    t.is(await ana.contactBook.answerOffer('o3', true), joined, 'as when another device joined it')
    delete ana.roomList.joinRoom
    t.is(ana.contactOffers.get('o3').state, 'joined')
  }
)

test('should drop an invite to a room it left', SLOW, async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const ana = await person(t, swarm, 'ana')
  const key = 'cd'.repeat(32)
  const roomId = await ana.addRoom('Design', { at: Date.now() })
  await ana.contactBook.addToRoom(roomId, [key])
  await ana.leaveRoom(roomId)
  t.alike(await ana.contactBook._outbox(key), [])
  t.is(ana.contactAdds.get(key + '/' + roomId).state, 'dropped')
})

test('should ask again and end old asks every five minutes', SLOW, async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const ana = await person(t, swarm, 'ana')
  await ana.contactBook.saveContact('cd'.repeat(32))
  await ana.contactBook._stop()
  const every = globalThis.setInterval
  let retry = null
  globalThis.setInterval = (fn, ms) => {
    if (ms === 5 * 60 * 1000) retry = fn
    return every(fn, ms)
  }
  ana.contactBook._start()
  globalThis.setInterval = every
  const tried = []
  ana.contactBook.post.deliver = (to) => tried.push(to)
  retry()
  t.alike(tried, ['cd'.repeat(32)], 'what waits is tried again')
})

test('should be contacts once their side says it asked too', SLOW, async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const ana = await person(t, swarm, 'ana')
  const key = 'cd'.repeat(32)
  await ana.contactBook.saveContact(key)
  const { at } = ana.contactAdds.get(key + '/contact')
  await ana.contactBook._delivered(key, { id: 'invite:contact', at }, true, true)
  t.is(await stateOf(ana, key), 'mutual')
})

test(
  'should bring the contact offers and adds of a list this device leaves, only what is newer',
  SLOW,
  async (t) => {
    const [swarm] = await createSwarms(t, 1)
    const ana = await person(t, swarm, 'ana')
    const key = 'cd'.repeat(32)
    const base = { key, kind: 'room', invite: 'x', name: 'Design', person: 'p' }
    await ana.contactBook._setOffer({ ...base, id: 'o1', state: 'declined' })
    await ana.contactBook._setAdd(key, 'r1', { kind: 'room', invite: 'x', state: 'dropped' })
    const signed = (record, sign) => {
      const by = { ...record, key: b4a.from(key, 'hex'), at: 5, by: ana.identity.key }
      return { ...by, proof: ana.identity.sign(sign(ana.hex, by)) }
    }
    const offer = (id) => ({ ...base, id, text: '', reach: null, state: 'new' })
    const add = (room) => ({ room, kind: 'room', invite: 'x', text: '', state: 'waiting' })
    const old = ana.opener._makeBase(ana.opener._storeAt('account-old'))
    await old.ready()
    await old.append([
      Dispatch.encode('@capy/set-contact-offer', signed(offer('o1'), signable.contactOffer)),
      Dispatch.encode('@capy/set-contact-offer', signed(offer('o2'), signable.contactOffer)),
      Dispatch.encode('@capy/set-contact-add', signed(add('r1'), signable.contactAdd)),
      Dispatch.encode('@capy/set-contact-add', signed(add('r2'), signable.contactAdd))
    ])
    await old.close()
    await ana.opener._import('account-old')
    await ana.base.update()
    const offerOf = (id) => ana.view.get('@capy/contact-offers', { id })
    const addOf = (room) => ana.view.get('@capy/contact-adds', { key: b4a.from(key, 'hex'), room })
    t.is((await offerOf('o1')).state, 'declined', 'the newer offer here stays')
    t.is((await offerOf('o2')).state, 'new', 'the offer it alone had')
    t.is((await addOf('r1')).state, 'dropped', 'the newer add here stays')
    t.is((await addOf('r2')).state, 'waiting', 'the add it alone had')
    const resigned = (record, sign) => ({
      ...record,
      proof: ana.identity.sign(sign(ana.hex, record))
    })
    const declined = await offerOf('o1')
    const dropped = await addOf('r1')
    await ana.base.append([
      Dispatch.encode(
        '@capy/set-contact-offer',
        resigned({ ...declined, state: 'new' }, signable.contactOffer)
      ),
      Dispatch.encode(
        '@capy/set-contact-add',
        resigned({ ...dropped, state: 'waiting' }, signable.contactAdd)
      )
    ])
    await ana.base.update()
    t.is((await offerOf('o1')).state, 'declined', 'nor one written at the same time')
    t.is((await addOf('r1')).state, 'dropped')
  }
)

test('should show a contact link in a message as the contact it names', SLOW, async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const ana = await person(t, swarm, 'ana')
  const roomId = await ana.addRoom('Design', { at: Date.now() })
  const link = trust.contactLinkOf('cd'.repeat(32), b4a.alloc(32, 1))
  await ana.addMessage(roomId, 'add me: ' + link, { at: Date.now() })
  const last = await ana.addMessage(roomId, 'thanks', { at: Date.now() })
  const [view] = await ana.messages.getOlder(roomId, last)
  t.is(view.contact, 'cd'.repeat(32))
  t.is(view.contactLink, link)
})

test('should hold back an invite once a room has 256 open', SLOW, async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const ana = await person(t, swarm, 'ana')
  const roomId = await ana.addRoom('Design', { at: Date.now() })
  const room = ana.rooms.get(roomId)
  await room.members.inviteFor(b4a.alloc(32, 1))
  const first = await bound(room)
  const records = [
    { ...first, id: b4a.alloc(32, 1), expires: 1 },
    { ...first, id: b4a.alloc(32, 2), invite: b4a.alloc(8) }
  ]
  for (const record of records) await room.base.append(Dispatch.encode('@capy/add-invite', record))
  await room.base.update()
  t.ok(await room.base.view.get('@capy/invites', { id: records[0].id }), 'an expired one is kept')
  t.absent(await room.base.view.get('@capy/invites', { id: records[1].id }), 'one that is not one')
  for (let i = 1; i < 256; i++) await room.members.inviteFor(b4a.alloc(32, i + 1))
  t.pass('an expired one does not count')
  await t.exception(room.members.inviteFor(b4a.alloc(32, 9)), /too many open invites/)
})

test('should keep a writer who never said who they are from inviting anyone', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openRoom(t, swarmA)
  const b = await openRoom(t, swarmB, { invite: await a.room.getInvite() })
  await t.exception(b.room.members.inviteFor(b4a.alloc(32, 1)), /too many open invites/)
})

test('should turn down what no request or invite could be', SLOW, async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const ana = await person(t, swarm, 'ana')
  const receive = (from, m) => ana.contactBook._receive(from, m)
  const [asks, other, blocked, mutual] = ['c1', 'c2', 'c3', 'c4'].map((two) => two.repeat(32))
  t.is(await receive(asks, { kind: 'group' }), false, 'not a kind there is')
  t.is(await receive(asks, { kind: 'contact' }), false, 'a request with no time')
  t.ok(await receive(asks, { kind: 'contact', at: 1 }))
  t.is((await offerFrom(ana, asks, 'contact')).from.name, '…', 'one that gives no name')
  await ana.contactBook.setContact(asks, { note: 'from the meetup' })
  t.ok(await receive(other, { kind: 'contact', at: 1, person: 'p'.repeat(200) }))
  const named = (await offerFrom(ana, other, 'contact')).from.name
  t.is(named.length, trust.MAX_CONTACT_NAME, 'a long name cut')
  await ana.contactBook.setContact(blocked, { blocked: true })
  t.is(await receive(blocked, { kind: 'contact', at: 1 }), true, 'a blocked person is told yes')
  t.absent(offersOf(ana).some((one) => one.from.key === blocked))
  await ana.contactBook.setContact(mutual, { saved: true, mutual: true })
  t.is(await receive(mutual, { kind: 'contact', at: 2 }), 'mutual', 'contacts already')

  const roomId = await ana.addRoom('Design', { at: Date.now() })
  const own = ana.rooms.get(roomId).invite
  t.is(await receive(other, { kind: 'room', invite: own }), true, 'a room already here')
  const inviteOf = (opts) =>
    z32.encode(BlindPairing.createInvite(crypto.randomBytes(32), opts).invite)
  const secure = inviteOf({ sensitive: true })
  t.is(await receive(other, { kind: 'dm', invite: secure }), false, 'a message to a secure room')
  const invite = inviteOf()
  t.is(await receive(other, { kind: 'room', invite }), true)
  t.is(await receive(other, { kind: 'room', invite }), true)
  t.is(roomsOffered(ana).length, 1, 'the same invite once')
})

test('should keep the link’s secret a request or a pasted link brings', SLOW, async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const ana = await person(t, swarm, 'ana')
  const [dm, saved, asked] = ['c5', 'c6', 'c7'].map((two) => two.repeat(32))
  const reach = b4a.alloc(32, 4)
  const offer = { id: 'o1', key: dm, kind: 'dm', invite: 'x', name: 'r', person: 'p', reach }
  await ana.contactBook._setOffer({ ...offer, state: 'new' })
  await ana.contactBook.saveContact(dm)
  t.alike(ana.contacts.get(dm).reach, reach, 'from the message request they sent')

  await ana.contactBook.saveContact(saved)
  await ana.contactBook.saveContact(trust.contactLinkOf(saved, reach))
  t.alike(ana.contacts.get(saved).reach, reach, 'from a link pasted after the key')

  t.ok(await ana.contactBook._receive(asked, { kind: 'contact', at: 1, person: 'p' }))
  await ana.contactBook.saveContact(trust.contactLinkOf(asked, reach))
  t.is(await stateOf(ana, asked), 'mutual', 'saving one who asked answers them')
  t.alike(ana.contacts.get(asked).reach, reach)
})

test(
  'should take an answer to a room invite, and turn down a message from one asked before',
  SLOW,
  async (t) => {
    const [swarm] = await createSwarms(t, 1)
    const ana = await person(t, swarm, 'ana')
    const key = 'ca'.repeat(32)
    const roomId = await ana.addRoom('Design', { at: Date.now() })
    await ana.contactBook.addToRoom(roomId, [key])
    const { invite } = ana.contactAdds.get(key + '/' + roomId)
    await ana.contactBook._delivered(key, { id: 'invite:' + roomId, invite }, true, false)
    t.is(ana.contactAdds.get(key + '/' + roomId).state, 'sent', 'an invite has no time of its own')
    await ana.contactBook._delivered(key, { id: 'invite:' + roomId, invite }, false, false)
    t.is(ana.contactAdds.get(key + '/' + roomId).state, 'sent', 'and its answer counts once')

    const from = 'cb'.repeat(32)
    const dm = () => z32.encode(BlindPairing.createInvite(crypto.randomBytes(32)).invite)
    t.is(await ana.contactBook._receive(from, { kind: 'dm', invite: dm(), text: 'hi' }), true)
    t.is(await ana.contactBook._receive(from, { kind: 'dm', invite: dm(), text: 'again' }), true)
    t.is(offersOf(ana).filter((one) => one.from.key === from).length, 1, 'one request at a time')
    t.absent(ana.contactBook.post._end({ to: from }), 'a trip already over ends nothing')
  }
)

test(
  'should name a waiting direct room as a shared room or a saved contact knows them',
  SLOW,
  async (t) => {
    const [swarmA, swarmB] = await createSwarms(t, 2)
    const ana = await person(t, swarmA, 'ana')
    const bruno = await person(t, swarmB, 'bruno')
    const shared = await ana.addRoom('Design', { at: Date.now() })
    await bruno.joinRoom(ana.rooms.get(shared).invite)
    await until(
      async () => (await ana.contactBook._knownAs(bruno.me))?.name === 'bruno',
      'his name'
    )
    const id = await ana.contactBook.directRoom(bruno.me, 'hi')
    const direct = async (roomId) => (await ana.getRooms()).find((one) => one.id === roomId).direct
    t.is((await direct(id)).name, 'bruno', 'as the room they share knows him')

    const key = 'cc'.repeat(32)
    const other = await ana.contactBook.directRoom(key, 'hi')
    await ana.contactBook.setContact(key, { note: 'from the fair' })
    t.is((await direct(other)).name, '…', 'a saved contact with no name yet')
  }
)

test('should send a person only what still waits for them', SLOW, async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const ana = await person(t, swarm, 'ana')
  const [key, late] = ['c8', 'c9'].map((two) => two.repeat(32))
  const roomId = await ana.addRoom('Design', { at: Date.now() })
  await ana.contactBook.addToRoom(roomId, [key])
  const { at } = ana.contactAdds.get(key + '/' + roomId)
  await ana.contactBook.addToRoom(roomId, [key])
  t.is(ana.contactAdds.get(key + '/' + roomId).at, at, 'one still waiting is not asked again')
  await ana.contactBook._delivered(key, { id: 'invite:' + roomId, invite: 'other' }, true, false)
  t.is(
    ana.contactAdds.get(key + '/' + roomId).state,
    'waiting',
    'nor done by another invite’s answer'
  )
  await ana.contactBook._setAdd(key, 'gone', { kind: 'room', invite: 'x', state: 'waiting' })
  const items = await ana.contactBook._outbox(key)
  t.alike(
    items.map((item) => item.name),
    ['Design'],
    'nothing for a room not here'
  )
  await ana.contactBook.setContact(key, { blocked: true })
  t.alike(await ana.contactBook._outbox(key), [], 'nor anything to someone blocked')

  const live = ana._live.get(roomId)
  live.presence.setRevoked(new Map([[key, [b4a.alloc(32, 1)]]]))
  t.alike(ana.contactBook._revokedOf(key), [b4a.alloc(32, 1)], 'the devices they took back')
  t.is(ana.contactBook._revokedOf(late), null)

  await ana.contactBook._stop()
  ana.contactBook._start()
  t.alike(ana.contactBook.post.reach, ana.contacts.get(ana.me).reach, 'started again on its link')

  const close = live.presence.close.bind(live.presence)
  let adding = null
  live.presence.close = () => {
    adding = ana.contactBook.addToRoom(roomId, [late]).catch((err) => err.message)
    return close()
  }
  await ana.leaveRoom(roomId)
  t.is(await adding, 'That room isn’t open here yet', 'nor added to a room as it is left')
})

test('should name a direct room and its person when nobody has a name', SLOW, async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const ana = await openAccount(t, swarm, await newIdentity())
  const card = await ana.contactBook.getContactCard({ reset: true })
  t.ok(trust.contactOf(card.link).reach, 'a new link before any first one')
  const key = 'cd'.repeat(32)
  const id = await ana.contactBook.directRoom(key, 'hi')
  t.is(ana.rooms.get(id).name, '…', 'no profile on either side')
  const room = (await ana.getRooms()).find((one) => one.id === id)
  t.alike(room.direct, { key, name: '…', waiting: true })
  const closing = ana.close()
  t.is(
    await ana.contactBook._receive(key, { kind: 'contact', at: 1 }),
    null,
    'nothing while closing'
  )
  await closing
})

test(
  'should list a contact in a room with them once, online with a status it does not know',
  SLOW,
  async (t) => {
    const [swarmA, swarmB] = await createSwarms(t, 2)
    const ana = await person(t, swarmA, 'ana')
    const bruno = await person(t, swarmB, 'bruno')
    const roomId = await ana.addRoom('Design', { at: Date.now() })
    const joined = await bruno.joinRoom(ana.rooms.get(roomId).invite)
    const presence = ana._live.get(roomId).presence
    await until(() => presence.statuses.has(bruno.me), 'bruno online')
    await ana.contactBook.saveContact(bruno.me)
    const theirs = bruno._live.get(joined).presence
    theirs.status = 'lunch'
    theirs.hellos.setShown({ meeting: true })
    await until(() => !presence.statuses.has(bruno.me), 'a word from a newer Capy')
    const listed = (await ana.contactBook.getContacts()).filter((one) => one.key === bruno.me)
    t.is(listed.length, 1, 'once, in the room and saved')
    t.ok(listed[0].saved)
    t.ok(listed[0].online)
    t.is(listed[0].presence, null)
  }
)

test('should start a new direct room with someone who left the last one', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const ana = await person(t, swarmA, 'ana')
  const bruno = await person(t, swarmB, 'bruno')
  await ana.contactBook.saveContact(await linkOf(bruno))
  const directId = await ana.contactBook.directRoom(bruno.me, 'hi')
  const theirs = await bruno.contactBook.answerOffer(
    (await offerFrom(bruno, ana.me, 'dm')).id,
    true
  )
  const directOf = async () => (await ana.getRooms()).find((one) => one.id === directId).direct
  await until(async () => (await directOf())?.waiting === false, 'bruno in the room')
  await bruno.leaveRoom(theirs)
  await until(async () => (await directOf()) === null, 'he left it')
  t.not(await ana.contactBook.directRoom(bruno.me, 'back?'), directId, 'a new one')
})

test('should answer nothing to what is not an invite it can take', async (t) => {
  const [idA, idB, idC] = await Promise.all([newIdentity(), newIdentity(), newIdentity()])
  const swarm = { on: noop, removeListener: noop, connections: new Set() }
  const received = []
  let delivered = 0
  const post = new ContactPost(swarm, {
    identity: idB,
    reach: null,
    blocked: () => false,
    revokedOf: () => null,
    provenOn: () => idC.hex,
    receive: (from, m) => (received.push(m.id), m.id === 'later' ? null : true),
    outbox: () => [],
    delivered: () => delivered++
  })
  const sent = []
  let closed = 0
  const channelOf = (from) => ({
    from,
    channel: { close: () => closed++ },
    send: (m) => sent.push(m)
  })
  const opened = channelOf(idA.hex)
  for (const id of [7, 'x'.repeat(129), 'later']) {
    await post._inbound({ t: 'invite', id }, null, opened, false)
  }
  await post._inbound({ t: 'hello', id: 'h' }, null, opened, false)
  t.alike(received, ['later'], 'only an invite with an id is heard')
  t.alike(sent, [{ t: 'no', id: 'h' }], 'no to what is not an invite, nothing to one held back')

  const socket = { handshakeHash: b4a.alloc(32, 1), remotePublicKey: b4a.alloc(32, 2) }
  const proof = idA.sign(signable.contactHello(socket.handshakeHash, socket.remotePublicKey))
  const room = channelOf(null)
  await post._inbound(
    { t: 'hello', key: idA.hex, proof: b4a.toString(proof, 'hex') },
    socket,
    room,
    true
  )
  t.is(closed, 1, 'a room’s channel closes on a hello from someone the room did not prove')
  t.is(room.from, null)

  const via = channelOf(idA.hex)
  const trip = { to: idA.hex, links: [], channels: new Map(), flying: new Map() }
  trip.flying.set('i', { item: { id: 'i' }, via })
  await post._outbound(trip, { t: 'ok', id: 'i' }, null, via, false)
  post._trips.set(idA.hex, trip)
  await post._outbound(trip, { t: 'maybe', id: 'i' }, null, via, false)
  await post._outbound(trip, { t: 'ok', id: 'j' }, null, via, false)
  await post._outbound(trip, { t: 'ok', id: 'i' }, null, channelOf(idA.hex), false)
  t.is(delivered, 0, 'not for a trip that ended, an answer to nothing, or one on another channel')
  await post._outbound(trip, { t: 'ok', id: 'i' }, null, via, false)
  t.is(delivered, 1)
  t.absent(post._trips.has(idA.hex), 'nothing left to send ends the trip')

  await post.close()
  await post._inbound({ t: 'invite', id: 'after' }, null, opened, false)
  t.is(closed, 2, 'what comes once it is closed closes its channel')
  post._answer(socket, b4a.alloc(32), false)
  t.is(post._links.size, 0, 'and it answers no one')
})

test(
  'should dial a room’s channel once it is free, and let go of a silent one',
  SLOW,
  async (t) => {
    const [swarmA, swarmB] = await createSwarms(t, 2)
    const [idA, idB] = await Promise.all([newIdentity(), newIdentity()])
    const topic = b4a.alloc(32, 9)
    await swarmB.join(topic, { server: true, client: false }).flushed()
    swarmA.join(topic, { server: false, client: true })
    const socket = await new Promise((resolve) => swarmA.once('connection', resolve))
    const id = channelIdOf(socket.handshakeHash, idB.key)
    const held = Protomux.from(socket).createChannel({ protocol: PROTOCOL, id })
    held.open()
    const post = new ContactPost(swarmA, {
      identity: idA,
      reach: null,
      blocked: () => false,
      revokedOf: () => null,
      provenOn: () => idB.hex,
      receive: noop,
      outbox: () => [],
      delivered: noop
    })
    t.teardown(() => post.close())
    post.deliver(idB.hex)
    const trip = post._trips.get(idB.hex)
    t.is(trip.channels.size, 0, 'not while another channel holds it')
    held.close()
    await until(() => trip.channels.size === 1, 'dialed a moment later')
    await until(() => trip.channels.size === 0, 'let go when they never prove who they are')
    t.pass()
  }
)

function socketOf(swarm, other) {
  const key = other.keyPair.publicKey
  return [...swarm.connections].find((socket) => b4a.equals(socket.remotePublicKey, key))
}
