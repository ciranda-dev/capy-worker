const test = require('brittle')
const b4a = require('b4a')
const path = require('path')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const Dispatch = require('../spec/dispatch')
const { createSwarms, newIdentity } = require('./helpers')

// Link previews in rooms: the card a sender's worker made goes in the message's sealed
// box, every device reads it from there (checked), a delete shreds it with the message, a secure
// room never makes or shows one, and the Link previews switch keeps the worker from fetching.

// A WebP header the way the view's canvas writes one (as test/trust.js builds them)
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
const IMAGE = b4a.toString(webp(), 'base64')
const LINK = 'https://example.com/capybaras'
const TEXT = 'Look: ' + LINK + '.'
const PREVIEW = {
  url: LINK,
  title: 'All about capybaras',
  description: 'They sit in hot springs.',
  siteName: 'Example',
  image: IMAGE
}

async function openAccount(t, swarm, { dir = null, ...opts } = {}) {
  dir = dir || (await t.tmp())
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
  stores.set(account, store)
  return account
}
const stores = new Map()

function next(emitter, name, filter = () => true) {
  return new Promise((resolve) => {
    emitter.on(name, function onevent(...args) {
      if (!filter(...args)) return
      emitter.removeListener(name, onevent)
      resolve(args)
    })
  })
}

async function twoPeople(t, optsA = {}, optsB = {}) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openAccount(t, swarmA, { identity: await newIdentity(), ...optsA })
  const b = await openAccount(t, swarmB, { identity: await newIdentity(), ...optsB })
  const roomA = await a.roomList.addRoom('Design', { at: 1 })
  const roomB = await b.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  return { a, b, roomA, roomB, swarmB }
}

// A message's view once it reads `text` there: with the message, or once its key came after it,
// which the view hears as messages-changed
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

test('should send a link’s preview sealed with its message, and show it on every device', async (t) => {
  const { a, b, roomA, roomB } = await twoPeople(t)
  const seen = shown(b, roomB, TEXT)
  const id = await a.messages.addMessage(roomA, TEXT, { at: Date.now(), preview: PREVIEW })
  const message = await seen
  t.alike(message.preview, {
    url: LINK,
    host: 'example.com',
    title: 'All about capybaras',
    description: 'They sit in hot springs.',
    siteName: 'Example',
    image: 'data:image/webp;base64,' + IMAGE
  })
  t.ok(message.verified, 'signed with the box it is in')

  // In the log, the preview is only in the box: none of it in the clear
  const record = await a.roomOpen._room(roomA).base.view.get('@capy/messages', { id })
  t.absent('preview' in record.info, 'not in what anyone can read')
  t.absent(
    b4a.includes(record.box, b4a.from('capybaras')),
    'nor its text in the box, which is sealed'
  )

  // Deleted for everyone: the card goes with the message, on every device
  const gone = next(b, 'messages-changed', (roomId, list) =>
    list.some((one) => one.id === id && one.deleted)
  )
  await a.messages.deleteMessage(roomA, id)
  const [, changed] = await gone
  const view = changed.find((one) => one.id === id)
  t.ok(view.deleted)
  t.absent(view.preview, 'no preview left')
  t.absent((await b.roomOpen._room(roomB).getMessage(id)).preview)
})

test('should leave out a preview that is not one, and keep the message', async (t) => {
  const { a, b, roomA, roomB } = await twoPeople(t)
  // From the view: a card of another link than the message's goes nowhere
  const seen = shown(b, roomB, 'plain https://example.com/a')
  await a.messages.addMessage(roomA, 'plain https://example.com/a', {
    at: Date.now(),
    preview: { ...PREVIEW, url: 'https://example.com/b' }
  })
  t.absent((await seen).preview, 'sent without it')

  // From a modified app, straight into the box: every device drops the card, not the message
  const junk = shown(b, roomB, 'junk ' + LINK)
  await a.roomOpen._room(roomA).messages.addMessage('junk ' + LINK, {
    at: Date.now(),
    preview: { url: LINK, title: 'x'.repeat(10000), image: 'AAAA' }
  })
  const message = await junk
  t.is(message.text, 'junk ' + LINK, 'the message is there')
  t.absent(message.preview, 'its preview is not')

  // Files with a preview: it goes in their box too
  const files = shown(b, roomB, 'files ' + LINK)
  await a.transfers.addFiles(roomA, { text: 'files ' + LINK, files: [], preview: PREVIEW })
  t.is((await files).preview.title, PREVIEW.title)
})

test('should make a preview only when the switch is on, and never for a secure room', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const asked = []
  const linkPreview = async (link) => {
    asked.push(link)
    if (link.endsWith('/none')) return null
    return { ...PREVIEW, url: link, image: { type: 'image/png', data: b4a.from('png') } }
  }
  const account = await openAccount(t, swarm, { identity: await newIdentity(), linkPreview })
  const open = await account.roomList.addRoom('Open', { at: 1 })
  const secure = await account.roomList.addRoom('Hush', { at: 1 }, { secure: true, capacity: 2 })

  // Off until its person turns it on, so nothing is fetched before
  t.is(await account.messages.makeLinkPreview(open, LINK), null, 'off at first')
  t.is(asked.length, 0, 'and nothing fetched')
  account.readState.setPrivacy({ linkPreviews: true })
  const made = await account.messages.makeLinkPreview(open, LINK)
  t.is(made.title, PREVIEW.title)
  t.alike(made.image, { type: 'image/png', base64: b4a.toString(b4a.from('png'), 'base64') })
  const plain = await account.messages.makeLinkPreview(open, 'https://example.com/plain')
  t.is(plain.title, PREVIEW.title)
  t.is(await account.messages.makeLinkPreview(open, 'https://example.com/none'), null)
  const noImage = await openAccount(t, (await createSwarms(t, 1))[0], {
    linkPreview: async (url) => ({ url, title: 'T', description: '', siteName: '', image: null }),
    privacy: { linkPreviews: true }
  })
  const room = await noImage.roomList.addRoom('Room', { at: 1 })
  t.is((await noImage.messages.makeLinkPreview(room, LINK)).image, null)

  t.is(
    await account.messages.makeLinkPreview(open, 'http://127.0.0.1/'),
    null,
    'a link no preview is made of'
  )
  t.is(await account.messages.makeLinkPreview(open, 7), null)
  t.is(await account.messages.makeLinkPreview(secure, LINK), null, 'a secure room lets nothing out')
  account.readState.setPrivacy({ linkPreviews: false })
  t.is(await account.messages.makeLinkPreview(open, LINK), null, 'the switch is off')
  t.alike(
    asked,
    [LINK, 'https://example.com/plain', 'https://example.com/none'],
    'nothing else fetched'
  )
  await t.exception(account.messages.makeLinkPreview('nope', LINK), /Room not found/)

  const without = await openAccount(t, (await createSwarms(t, 1))[0], {
    privacy: { linkPreviews: true }
  })
  const room2 = await without.roomList.addRoom('Room', { at: 1 })
  t.is(await without.messages.makeLinkPreview(room2, LINK), null, 'no fetcher, no previews')

  // A secure room keeps a preview out of its messages, sent or written into the box
  const roomObj = account.roomOpen._room(secure)
  const id = await account.messages.addMessage(secure, TEXT, { at: Date.now(), preview: PREVIEW })
  t.absent((await roomObj.getMessage(id)).preview, 'not sent')
  const forced = await roomObj.messages.addMessage(TEXT, { at: Date.now(), preview: PREVIEW })
  t.absent((await roomObj.getMessage(forced)).preview, 'nor shown')
})

// Resolves with a message's view once `check` holds for it, pushed or changed
function messageWhen(account, roomId, id, check) {
  return new Promise((resolve) => {
    const look = (rid, messages) => {
      const message = rid === roomId && messages.find((m) => m.id === id)
      if (!message || !check(message)) return
      account.removeListener('messages', look)
      account.removeListener('messages-changed', look)
      resolve(message)
    }
    account.on('messages', look)
    account.on('messages-changed', look)
  })
}

test('should remove a sent message’s preview for everyone, as whoever may delete it', async (t) => {
  const { a, b, roomA, roomB } = await twoPeople(t)
  const seen = shown(b, roomB, TEXT)
  const id = await a.messages.addMessage(roomA, TEXT, { at: Date.now(), preview: PREVIEW })
  t.ok((await seen).preview, 'the card is there')

  // Bruno is a member: he may not remove Ana's card, and one his app writes anyway counts for nothing
  await t.exception(b.messages.removePreview(roomB, id), /Only its author/)
  await b.roomOpen._room(roomB).messages.removePreview(id)
  await b.roomOpen._room(roomB).base.update()
  t.ok((await a.roomOpen._room(roomA).getMessage(id)).preview, 'still there for Ana')

  // Ana, its author, removes it: gone on Bruno's device, the message stays
  const gone = messageWhen(b, roomB, id, (m) => !m.preview)
  await a.messages.removePreview(roomA, id)
  const message = await gone
  t.is(message.text, TEXT, 'the message and its text stay')
  t.absent(message.deleted)
  t.absent((await a.roomOpen._room(roomA).getMessage(id)).preview, 'and for Ana')
  t.absent((await a.roomOpen._room(roomA).messages.getMessages()).find((m) => m.id === id).preview)

  // Again changes nothing: the first one is kept
  await a.messages.removePreview(roomA, id)
  await a.roomOpen._room(roomA).base.update()
  const kept = await a.roomOpen._room(roomA).base.view.find('@capy/hidden-previews', {}).toArray()
  t.is(kept.length, 1, 'one record, the first')

  // The room's owner (Ana made it) removes Bruno's card
  const fromB = shown(a, roomA, 'mine ' + LINK)
  const idB = await b.messages.addMessage(roomB, 'mine ' + LINK, {
    at: Date.now(),
    preview: PREVIEW
  })
  t.ok((await fromB).preview)
  const goneB = messageWhen(b, roomB, idB, (m) => !m.preview)
  await a.messages.removePreview(roomA, idB)
  t.is((await goneB).text, 'mine ' + LINK, 'removed by the owner, on the author’s device too')

  await t.exception(a.messages.removePreview(roomA, 7), /messageId must be a message id/)
  await t.exception(a.messages.removePreview(roomA, '001700000000000-0a1b2c3d'), /Only its author/)
})

test('should take a removed preview only for a message that is there and not deleted', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const account = await openAccount(t, swarm, { identity: await newIdentity() })
  const roomId = await account.roomList.addRoom('Room', { at: 1 })
  const room = account.roomOpen._room(roomId)
  await room.messages.removePreview('001700000000000-0a1b2c3d') // nothing by that id
  const id = await account.messages.addMessage(roomId, TEXT, { at: Date.now(), preview: PREVIEW })
  await account.messages.deleteMessage(roomId, id)
  await room.messages.removePreview(id) // deleted
  // forged: a removal signed for another kind of record
  const forged = room.meetings._sign({ id, at: Date.now() }, 'deletion')
  await room._append(Dispatch.encode('@capy/hide-preview', forged))
  await room.base.update()
  t.is((await room.base.view.find('@capy/hidden-previews', {}).toArray()).length, 0)
  const noIdentity = await openAccount(t, (await createSwarms(t, 1))[0])
  const other = await noIdentity.roomList.addRoom('Room', { at: 1 })
  await t.exception(noIdentity.messages.removePreview(other, id), /needs an identity/)
})

test('should hide a preview on this device only, after a restart too', async (t) => {
  const dir = await t.tmp()
  const { a, b, roomA, roomB, swarmB } = await twoPeople(
    t,
    {},
    { dir, clearedDir: dir + '-cleared' }
  )
  const seen = shown(b, roomB, TEXT)
  const id = await a.messages.addMessage(roomA, TEXT, { at: Date.now(), preview: PREVIEW })
  t.ok((await seen).preview)
  const hidden = messageWhen(b, roomB, id, (m) => !m.preview)
  await b.messages.hidePreview(roomB, id)
  t.is((await hidden).text, TEXT, 'the message stays, without its card')
  t.ok((await a.roomOpen._room(roomA).getMessage(id)).preview, 'Ana still sees hers')
  await t.exception(b.messages.hidePreview(roomB, 7), /messageId must be a message id/)
  await t.exception(b.messages.hidePreview(roomB, '001700000000000-0a1b2c3d'), /Message not found/)

  // after a restart: still hidden
  const identity = b.identity
  await b.close()
  await stores.get(b).close()
  const again = await openAccount(t, swarmB, { dir, identity, clearedDir: dir + '-cleared' })
  await again.roomOpen._room(roomB).base.update()
  const message = await again.roomOpen._room(roomB).getMessage(id)
  t.is(message.text, TEXT)
  t.absent(message.preview, 'kept hidden on this device')
})
