const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const z32 = require('z32')
const crypto = require('hypercore-crypto')
const BlindPairing = require('blind-pairing')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const { inviteIn, inviteCardOf, inviteView } = require('../workers/lib/invitecard')
const { newSecret } = require('../workers/lib/shred')
const { createSwarms, newIdentity } = require('./helpers')

// Room invite cards: the sender's device, in the room an invite names, puts the room's name and
// photo in the message's sealed box; the reader shows them, or a plain card, and fetches nothing.

const INVITE = z32.encode(BlindPairing.createInvite(crypto.randomBytes(32)).invite)

function webp(size = 64) {
  const bytes = b4a.alloc(size)
  bytes.write('RIFF', 0, 'latin1')
  bytes.writeUInt32LE(size - 8, 4)
  bytes.write('WEBPVP8 ', 8, 'latin1')
  bytes.set([0x9d, 0x01, 0x2a], 23)
  bytes.writeUInt16LE(96, 26)
  bytes.writeUInt16LE(96, 28)
  return bytes
}

test('inviteIn reads every form of an invite link the apps read', (t) => {
  const forms = [
    'Join us: capy://join/' + INVITE + '.',
    'capy://join?invite=' + INVITE,
    'capy://' + INVITE,
    'capy://join#' + INVITE,
    'CAPY://JOIN/' + INVITE.toUpperCase(),
    '(https://capy.ciranda.dev/join#' + INVITE + ')',
    'https://capy.ciranda.dev/join/' + INVITE
  ]
  for (const text of forms) t.is(inviteIn(text), INVITE, text.slice(0, 30))
  t.is(inviteIn('`capy://join/' + INVITE + '`'), null, 'not in code')
  t.is(inviteIn('capy://device/' + INVITE), null, 'a device link is no room’s')
  t.is(inviteIn('https://example.com/join#' + INVITE), null, 'another site')
  t.is(inviteIn('https://capy.ciranda.dev/joined#' + INVITE), null)
  t.is(inviteIn('capy://join/' + INVITE.slice(1)), null, 'cut short')
  t.is(inviteIn('the bare invite ' + INVITE), null, 'only a link makes a card')
  t.is(inviteIn('capy://[x'), null, 'not a link at all')
  t.is(inviteIn(7), null)
  t.is(inviteIn('capy://join/x capy://join/' + INVITE), INVITE, 'the first that holds one')
})

test('inviteCardOf keeps only a card of the text’s invite, of the shape a Capy makes', (t) => {
  const text = 'capy://join/' + INVITE
  const photo = b4a.toString(webp(), 'base64')
  t.alike(inviteCardOf({ invite: INVITE, name: 'Team' }, text), { invite: INVITE, name: 'Team' })
  t.alike(inviteCardOf({ invite: INVITE, name: 'Team', photo }, text), {
    invite: INVITE,
    name: 'Team',
    photo
  })
  const other = z32.encode(BlindPairing.createInvite(crypto.randomBytes(32)).invite)
  t.is(inviteCardOf({ invite: other, name: 'Team' }, text), null, 'another invite')
  t.is(inviteCardOf({ invite: INVITE, name: '' }, text), null)
  t.is(inviteCardOf({ invite: INVITE, name: 'x'.repeat(65) }, text), null)
  t.is(inviteCardOf({ invite: INVITE, name: 'Team', photo: 'AAAA' }, text), null)
  t.is(inviteCardOf(null, text), null)
  t.is(inviteCardOf('Team', text), null)
  t.alike(inviteView(INVITE, null), { invite: INVITE, secure: false })
})

async function openAccount(t, swarm, opts = {}) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const account = new Account(store.namespace('account'), swarm, {
    keysDir: dir + '-keys',
    secureDir: path.join(dir, 'secure-rooms'),
    ...opts
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return account
}

// A message's view once it reads `text`
const shown = (account, roomId, text) =>
  new Promise((resolve) => {
    const look = (id, messages) => {
      const message = id === roomId && messages.find((m) => m.text === text)
      if (!message) return
      account.removeListener('messages', look)
      account.removeListener('messages-changed', look)
      resolve(message)
    }
    account.on('messages', look)
    account.on('messages-changed', look)
  })

// A message as the view gets it now
async function viewOf(account, roomId, id) {
  const room = account.roomOpen._room(roomId)
  return (await account.messages._views(room, [await room.getMessage(id)]))[0]
}

const inviteOf = async (account, id) =>
  (await account.roomList.getRooms()).find((room) => room.id === id).invite

test('should carry the room’s name and photo from a sender in it, and a plain card otherwise', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openAccount(t, swarmA, { identity: await newIdentity() })
  const b = await openAccount(t, swarmB, { identity: await newIdentity() })
  const roomA = await a.roomList.addRoom('Design', { at: 1 })
  const roomB = await b.roomList.joinRoom(await inviteOf(a, roomA))
  const team = await a.roomList.addRoom('Team', { at: 1 })
  const photo = webp()
  await a.roomSettings.setRoomPhoto(team, photo)
  const invite = await inviteOf(a, team)

  const text = 'Come to capy://join/' + invite
  const seen = shown(b, roomB, text)
  const id = await a.messages.addMessage(roomA, text, { at: Date.now() })
  const message = await seen
  t.alike(message.invite, {
    invite,
    secure: false,
    name: 'Team',
    photo: 'data:image/webp;base64,' + b4a.toString(photo, 'base64')
  })
  const record = await a.roomOpen._room(roomA).base.view.get('@capy/messages', { id })
  t.absent('inviteCard' in record.info, 'only in the sealed box')

  const mine = await viewOf(a, roomA, id)
  t.is(mine.invite.room, team, 'Ana is in it: Open room')

  // Bruno isn't in Team: what he sends of it is a plain card, and he joins from it
  const plain = 'Also capy://join/' + invite
  const seenPlain = shown(a, roomA, plain)
  await b.messages.addMessage(roomB, plain, { at: Date.now() })
  t.alike((await seenPlain).invite, { invite, secure: false, room: team })
  const joined = await b.roomList.joinRoom(message.invite.invite)
  const again = await viewOf(b, roomB, id)
  t.is(again.invite.room, joined, 'in it now: Open room')

  // Another room closing meanwhile: the message still goes, with a plain card
  const roomOf = a.roomList._roomOf
  a.roomList._roomOf = () => Promise.reject(new Error('closed'))
  t.alike(await a.messages._inviteCardFor(text), {})
  a.roomList._roomOf = roomOf

  // An edit names another room: its card is that room's, the old one goes
  const edited = 'Rather capy://join/' + (await inviteOf(a, roomA))
  const seenEdit = shown(b, roomB, edited)
  await a.messages.editMessage(roomA, id, edited)
  t.is((await seenEdit).invite.name, 'Design')
})

test('should say a secure room is one, and drop the preview of the web link to join', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const account = await openAccount(t, swarm, { identity: await newIdentity() })
  const roomId = await account.roomList.addRoom('Room', { at: 1 })
  const hush = await account.roomList.addRoom('Hush', { at: 1 }, { secure: true, capacity: 2 })
  const invite = await inviteOf(account, hush)

  const text = 'https://capy.ciranda.dev/join#' + invite
  const preview = { url: text, title: 'Join a room on Capy' }
  const id = await account.messages.addMessage(roomId, text, { at: Date.now(), preview })
  const message = await viewOf(account, roomId, id)
  t.alike(message.invite, { invite, secure: true, room: hush }, 'its name stays in it')
  t.absent(message.preview, 'the room’s card, not the page’s')

  // From the secure room itself: the card goes there too, it lets nothing out
  const inside = await account.messages.addMessage(
    hush,
    'capy://join/' + (await inviteOf(account, roomId)),
    {
      at: Date.now()
    }
  )
  t.is((await viewOf(account, hush, inside)).invite.name, 'Room')
  t.is(
    await account.messages.makeLinkPreview(roomId, text),
    null,
    'nor fetches the web link’s page'
  )
})

test('should carry the card on a file message’s caption, and no Open room for a refused room', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const account = await openAccount(t, swarm, { identity: await newIdentity() })
  const roomId = await account.roomList.addRoom('Files', { at: 1 })
  const team = await account.roomList.addRoom('Team', { at: 1 })
  const caption = 'capy://join/' + (await inviteOf(account, team))
  const filePath = path.join(await t.tmp(), 'notes.txt')
  await fs.promises.writeFile(filePath, 'notes '.repeat(100))
  const file = await account.transfers.addFilePath(roomId, filePath, { draft: 'job' })
  const id = await account.transfers.addFiles(roomId, { text: caption, files: [file] }, 'job')
  const view = await viewOf(account, roomId, id)
  t.is(view.invite.name, 'Team')
  t.is(view.invite.room, team)

  account.refused.set(team, 'it did not open here')
  t.absent((await viewOf(account, roomId, id)).invite.room, 'a room that did not open: Join')
})

test('should keep the card of a big file’s caption', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const account = await openAccount(t, swarm, { identity: await newIdentity() })
  const roomId = await account.roomList.addRoom('Files', { at: 1 })
  const team = await account.roomList.addRoom('Team', { at: 1 })
  const caption = 'capy://join/' + (await inviteOf(account, team))
  const room = account.roomOpen._room(roomId)
  const draft = { big: true, key: z32.encode(crypto.randomBytes(32)), secret: newSecret() }
  const files = [{ name: 'a.mov', size: 1 }]
  const { inviteCard } = await account.messages._inviteCardFor(caption)
  const id = await room.messages.addMessage(
    caption,
    { at: Date.now(), files, inviteCard },
    { draft }
  )
  t.is((await viewOf(account, roomId, id)).invite.name, 'Team')
})
