const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Hyperblobs = require('hyperblobs')
const idEnc = require('hypercore-id-encoding')
const Account = require('../workers/lib/account')
const Session = require('../workers/lib/session')
const createIPCHandler = require('../workers/lib/ipc')
const Dispatch = require('../spec/dispatch')
const { open, newSecret } = require('../workers/lib/shred')
const { createSwarms, newIdentity, memoryWords, until } = require('./helpers')
const { people, messageOf, plainRecord } = require('./helpers/delete')

// Accounts, as main.js builds them
async function openAccount(t, swarm, { identity = null } = {}) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    keysDir: dir + '-keys'
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return account
}

function nextChange(account, filter) {
  return new Promise((resolve) => {
    account.on('messages-changed', function onchange(roomId, messages) {
      if (!messages.some(filter)) return
      account.removeListener('messages-changed', onchange)
      resolve(messages)
    })
  })
}

test('should delete through the account, tell the view, and leave nothing in pins or search', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openAccount(t, swarmA, { identity: await newIdentity() })
  const b = await openAccount(t, swarmB, { identity: await newIdentity() })
  const roomA = await a.roomList.addRoom('Plans', { at: 1 })
  const roomB = await b.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  // as it opens on B: with the message, or once its key came after it (messages-changed)
  const seen = new Promise((resolve) => {
    const look = (id, messages) => {
      const found = messages.find((message) => message.text === 'secret plan')
      if (found) resolve(found)
    }
    b.on('messages', look)
    b.on('messages-changed', look)
  })
  await a.messages.addMessage(roomA, 'secret plan', { at: Date.now() })
  const message = await seen
  t.ok(message.sealed, 'the view knows it can be shredded')
  await a.messages.pin(roomA, message.id, true)
  await until(async () => (await b.messages.getPins(roomB)).length === 1, 'the pin')
  t.is((await b.tasks.search(roomB, 'secret')).messages.length, 1)

  await b.messages.addMessage(roomB, 'about that', { at: Date.now(), reply: message.id })
  await t.exception(
    b.messages.deleteMessage(roomB, message.id),
    /author, the room’s owner, an admin/
  )
  await t.exception(a.messages.deleteMessage(roomA, 42), /messageId must be a message id/)
  // the view also hears its key came (UNLOCK_BATCH ms after it did): the delete is the one
  const changed = nextChange(b, (m) => m.id === message.id && m.deleted)
  await a.messages.deleteMessage(roomA, message.id)
  const [view] = await changed
  t.alike(view, {
    id: message.id,
    text: '',
    at: message.at,
    from: message.from,
    mine: false,
    verified: true,
    deleted: true
  })
  await until(
    async () => (await b.messages.getPins(roomB)).length === 0,
    'no pin for a deleted message'
  )
  t.is((await b.tasks.search(roomB, 'secret')).messages.length, 0, 'nor a search hit')
  const pages = await a.messages.getOlder(roomA, 'z')
  t.ok(pages.find((view) => view.id === message.id).deleted, 'and it pages back deleted')
  await until(
    async () => (await b.messages.getOlder(roomB, 'z')).some((view) => view.reply),
    'the reply'
  )
  const reply = (await b.messages.getOlder(roomB, 'z')).find((view) => view.reply === message.id)
  t.ok(reply.quote.deleted, 'a reply quotes it as deleted (9.1)')
  t.is(reply.quote.text, '')

  // Files: someone else's off this device, and since 9.9 your own too (test/cleared.js)
  const filePath = path.join(await t.tmp(), 'note.txt')
  await fs.promises.writeFile(filePath, 'a note '.repeat(100))
  const file = await a.transfers.addFilePath(roomA, filePath, { draft: 'job-1' })
  const fileId = await a.transfers.addFiles(roomA, { text: '', files: [file] }, 'job-1')
  await until(
    async () => (await b.roomOpen._room(roomB).getMessage(fileId))?.info?.files,
    'b has it'
  )
  const [{ link }] = await b.transfers.getFiles(roomB, fileId)
  t.ok(link)
  if (typeof fetch === 'function') await (await fetch(link)).text()
  else await new Hyperblobs(b.roomOpen._room(roomB).media.get(file.blob.key).core).get(file.blob)
  t.ok((await b.messages.getFileSpace(roomB, fileId)).blocks > 0)
  t.ok((await b.messages.removeFiles(roomB, fileId)).blocks > 0)
  t.is((await b.messages.getFileSpace(roomB, fileId)).blocks, 0)
  t.ok((await a.messages.removeFiles(roomA, fileId)).blocks > 0, 'your own too (9.9)')
  const uploadId = await a.transfers.startFile(
    roomA,
    { name: 'p', type: 'text/plain', size: 1 },
    {}
  )
  a.transfers.abortFile(roomA, uploadId)
  a.transfers.abortFile(roomA, uploadId) // twice is nothing
  await a.messages.deleteMessage(roomA, fileId)
  await until(async () => (await b.roomOpen._room(roomB).getMessage(fileId)).deleted, 'deleted')
  await b.roomOpen._room(roomB).messageKeys.settled()
  t.is(b.roomOpen._blobsOf(file.blob.key), null, 'its core is served to nobody')
  const other = idEnc.normalize(crypto.randomBytes(32))
  t.is(b.roomOpen._blobsOf(other), null, 'nor a core no room opened')

  // A message the view has whose key comes later is sent again, readable. What else came unlocked
  // in the same UNLOCK_BATCH may go with it, never an id the view doesn't have
  const room = b.roomOpen._room(roomB)
  const changedAgain = nextChange(b, (m) => m.id === message.id)
  room.emit('unlocked', [message.id, 'not-in-the-view'])
  const again = await changedAgain
  t.is(again.filter((m) => m.id === message.id).length, 1)
  t.absent(
    again.some((m) => m.id === 'not-in-the-view'),
    'only what the view has'
  )

  // No identity, no deleting
  const nobody = await openAccount(t, (await createSwarms(t, 1))[0])
  const own = await nobody.roomList.addRoom('Mine', { at: 1 })
  await t.exception(nobody.messages.deleteMessage(own, message.id), /needs an identity/)
})

test('should ask for the keys of what the view shows and can’t read', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const a = await openAccount(t, swarm, { identity: await newIdentity() })
  const roomId = await a.roomList.addRoom('Locked', { at: 1 })
  const room = a.roomOpen._room(roomId)
  const id = await room.messages.addMessage('sealed', { at: Date.now() })
  await room.keys.drop([id]) // as if it came from someone whose key never reached here
  room._opened.clear()
  const [view] = await a.messages.getOlder(roomId, 'z')
  t.ok(view.locked, 'the view shows it can’t be read yet')
  t.is(view.text, '')
  t.alike(room.messageKeys.missingKeys(), [id], 'and its key is asked for')
  // Still on screen, first in the next round (keyrounds.js); a closed room, or no list,
  // asks nothing
  await a.messages.wantKeys(roomId, [id, 'not-an-id'])
  t.ok(a._live.get(roomId).asking._first.has(id))
  t.alike(room.messageKeys.missingKeys(), [id])
  await a.messages.wantKeys('no-such-room', [id])
  await a.messages.wantKeys(roomId, 'not a list')
})

test('should route deleting from the view', async (t) => {
  const calls = []
  const written = []
  const account = {
    messages: {
      deleteMessage: (roomId, messageId) => calls.push(['deleteMessage', roomId, messageId]),
      removeFiles: (roomId, messageId) => {
        calls.push(['removeFiles', roomId, messageId])
        return { blocks: 3, freed: 196608 }
      },
      getFileSpace: (roomId, messageId) => {
        calls.push(['getFileSpace', roomId, messageId])
        return { blocks: 1, length: 2 }
      }
    },
    transfers: {
      addFilePath: (roomId, filePath, { draft }) => {
        calls.push(['addFilePath', draft])
        return {}
      },
      startFile: (roomId, file, { draft }) => {
        calls.push(['startFile', draft])
        return 'ab'.repeat(16)
      },
      addFiles: (roomId, message, ref) => {
        calls.push(['addFiles', ref])
        return 'm1'
      }
    }
  }
  const handle = createIPCHandler({
    session: { requireAccount: () => account },
    pear: {},
    write: (data) => written.push(JSON.parse(data)),
    exit: () => {},
    log: () => {}
  })
  const send = (message) => handle(JSON.stringify(message))
  await send({ type: 'delete-message', roomId: 'r1', messageId: 'm1' })
  await send({ type: 'remove-files', roomId: 'r1', messageId: 'm1' })
  await send({ type: 'get-file-space', roomId: 'r1', messageId: 'm1' })
  await send({ type: 'file-add', roomId: 'r1', ref: 'f', path: '/tmp/x', draft: 'job-1' })
  await send({
    type: 'file-start',
    roomId: 'r1',
    ref: 'f',
    name: 'x',
    mime: 'text/plain',
    size: 1,
    draft: 7
  })
  const blob = {
    key: idEnc.normalize(crypto.randomBytes(32)),
    blockOffset: 0,
    blockLength: 1,
    byteOffset: 0,
    byteLength: 1
  }
  await send({
    type: 'add-files',
    roomId: 'r1',
    ref: 'x'.repeat(101),
    files: [{ name: 'x', size: 1, blob }]
  })
  t.alike(calls, [
    ['deleteMessage', 'r1', 'm1'],
    ['removeFiles', 'r1', 'm1'],
    ['getFileSpace', 'r1', 'm1'],
    ['addFilePath', 'job-1'],
    ['startFile', ''],
    ['addFiles', '']
  ])
  t.alike(written.slice(0, 2), [
    { type: 'files-removed', roomId: 'r1', messageId: 'm1', blocks: 3, freed: 196608 },
    { type: 'file-space', roomId: 'r1', messageId: 'm1', blocks: 1, length: 2 }
  ])
})

test('should keep each identity’s message keys in a folder of its own', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const store = new Corestore(dir)
  const keysDir = path.join(dir, 'message-keys')
  const session = new Session(store, swarm, memoryWords(), { keysDir })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  session.newWords()
  await session.create({ name: 'lia', look: 0 })
  t.is(session.account.keysDir, path.join(keysDir, session.me.key))
  const roomId = await session.account.roomList.addRoom('Mine', { at: 1 })
  await session.account.messages.addMessage(roomId, 'hello', { at: Date.now() })
  t.ok(fs.existsSync(path.join(keysDir, session.me.key, roomId + '.json')), 'a file per room')
})

test('should delete unsigned and odd messages the way each was written', async (t) => {
  const [a, b] = await people(t, 2)
  // Messages no identity signed (before 1.6): only the device that wrote them, or the owner
  const unsigned = (id, text, info = { at: 4 }) =>
    Dispatch.encode('@capy/add-message', { id, text, info, proof: null })
  const mine = '000000000000004-11111111'
  const theirs = '000000000000004-22222222'
  await b.room.base.append([unsigned(mine, 'b wrote it'), unsigned(theirs, 'also b')])
  await until(async () => (await messageOf(a, theirs))?.text === 'also b', 'a reads them')
  t.ok(await b.room.edits.mayDelete(mine), 'its own device may')
  await b.room.edits.deleteMessage(mine)
  await a.room.edits.deleteMessage(theirs) // the owner
  for (const person of [a, b]) {
    await until(async () => (await messageOf(person, theirs))?.deleted, 'both')
    await until(async () => (await messageOf(person, mine))?.deleted, 'both')
    t.is((await messageOf(person, mine)).deleted.author, null, 'nobody signed it')
  }

  // Files records an older app wrote wrong lead nowhere, and odd cores are skipped
  const odd = '000000000000005-33333333'
  const at = { blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: 1 }
  const files = [
    { name: 'x' },
    { name: 'hex', blob: { key: 'ab'.repeat(32), ...at } },
    { name: 'nowhere', blob: { key: idEnc.normalize(crypto.randomBytes(32)), ...at } }
  ]
  await a.room.base.append(plainRecord(a.room, a.identity, odd, 'odd files', { at: 5, files }))
  await until(async () => (await messageOf(a, odd))?.text === 'odd files', 'the odd message')
  t.alike(await a.room.space.fileSpace(odd), { blocks: 0, length: 0 }, 'nothing here of it')
  t.is(await a.room.space.removeLocal(odd), 0)

  // A key for a message that has no box, and the same key twice at once
  t.alike(await a.room.messageKeys.addKeys([{ id: odd, secret: newSecret() }]), [])
  const sealed = await a.room.messages.addMessage('twice', { at: Date.now() })
  await until(async () => (await messageOf(b, sealed))?.text === 'twice', 'b reads it')
  const [entry] = await a.room.messageKeys.keysFor([sealed])
  await b.room.keys.drop([sealed])
  b.room._opened.clear()
  const both = await Promise.all([
    b.room.messageKeys.addKeys([entry]),
    b.room.messageKeys.addKeys([entry])
  ])
  t.is(both.flat().length, 1, 'kept once')

  // The room's own shared core still opens with the room's key; a dropped secret serves nothing
  t.ok(a.room.clips.hasBlobs(idEnc.normalize(a.room.blobs.core.key)))
  t.alike(a.room.clips.blobKeyOf(idEnc.normalize(a.room.blobs.core.key)), a.room.base.encryptionKey)
  const draft = await a.room.clips.draftFor('send')
  const filePath = path.join(await t.tmp(), 'f.txt')
  await fs.promises.writeFile(filePath, 'f')
  const file = await draft.uploads.fromPath(filePath)
  const withFile = await a.room.clips.addFiles('', { at: Date.now(), files: [file] }, 'send')
  await a.room.keys.drop([withFile])
  t.absent(a.room.clips.hasBlobs(file.blob.key), 'its key gone, its core isn’t served')

  // Boxes kept open: no more than a thousand
  for (let i = 0; i < 1000; i++) a.room._opened.set('fake-' + i, { text: '' })
  a.room._opened.delete(sealed)
  await a.room.getMessage(sealed)
  t.is(a.room._opened.size, 1000)

  // A send whose message fails keeps its files for the next try; one with no files is fine
  const again = await a.room.clips.draftFor('retry')
  const addMessage = a.room.messages.addMessage
  a.room.messages.addMessage = () => Promise.reject(new Error('the disk is full'))
  await t.exception(a.room.clips.addFiles('', { at: 1, files: [] }, 'retry'), /the disk is full/)
  a.room.messages.addMessage = addMessage
  t.is(a.room._drafts.get('retry'), again, 'the send is still there')
  t.ok(await a.room.clips.addFiles('', { at: 1 }, 'retry'))

  // An oversized box is skipped, and a sealed clip's piece from elsewhere too
  const big = '000000000000006-44444444'
  await b.room.base.append(
    Dispatch.encode('@capy/add-message', {
      id: big,
      text: '',
      info: { at: 6 },
      proof: null,
      box: b4a.alloc(2 * 1024 * 1024 + 1)
    })
  )
  const clipId = await a.room.clips.addClip({ at: Date.now() })
  await a.room.clips.addFragment(clipId, b4a.from('piece'))
  await a.room.base.append(
    Dispatch.encode('@capy/add-video', {
      id: clipId + '/000009',
      blob: { key: idEnc.normalize(crypto.randomBytes(32)), ...at },
      info: { clip: clipId, fragIdx: 9 }
    })
  )
  await a.room.clips.endClip(clipId)
  t.is((await a.room.clips.getClip(clipId)).fragments.length, 1, 'only the pieces in its own core')
  await until(async () => await messageOf(b, clipId), 'b has the clip')
  await a.room.base.update()
  t.is(await messageOf(a, big), null, 'too big a box is skipped')
})

test('should show a sealed clip only once its key is here', async (t) => {
  const [a, b] = await people(t, 2, { link: false })
  const clipId = await a.room.clips.addClip({ at: Date.now(), kind: 'voice' })
  await a.room.clips.addFragment(clipId, b4a.from('opus'))
  await a.room.clips.endClip(clipId, { duration: 1000, waveform: [1] })
  await until(async () => (await messageOf(b, clipId))?.locked, 'the locked clip')
  t.alike(
    await b.room.clips.getClip(clipId),
    { fragments: [], done: false, meta: null },
    'nothing yet'
  )
  t.is(await b.room.clips.getFiles(clipId), null)
  await b.room.messageKeys.addKeys(await a.room.messageKeys.keysFor([clipId]))
  await until(async () => (await b.room.clips.getClip(clipId)).done, 'the clip')
  t.is((await b.room.clips.getClip(clipId)).fragments.length, 1)
})

test('should show the view a deleted message nobody signed', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const a = await openAccount(t, swarm, { identity: await newIdentity() })
  const roomId = await a.roomList.addRoom('Old', { at: 1 })
  const room = a.roomOpen._room(roomId)
  const id = '000000000000004-55555555'
  const record = { id, text: 'unsigned', info: { at: 4 }, proof: null }
  await room.base.append(Dispatch.encode('@capy/add-message', record))
  await room.base.update()
  await a.messages.deleteMessage(roomId, id) // the owner may
  await until(async () => (await room.getMessage(id))?.deleted, 'the delete')
  const [view] = await a.messages.getOlder(roomId, 'z')
  t.alike(view, {
    id,
    text: '',
    at: 4,
    from: b4a.toString(room.base.local.key, 'hex'),
    mine: true,
    verified: false,
    deleted: true
  })
  // The room's shared core still takes files the way it did before 9.2
  const filePath = path.join(await t.tmp(), 'old.txt')
  await fs.promises.writeFile(filePath, 'old')
  t.ok((await room.uploads.fromPath(filePath)).blob.encrypted, 'with the room’s key')
})

test('should keep a secure room’s message keys in its directory, and serve none of its files', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const store = new Corestore(dir)
  const identity = await newIdentity()
  const keysDir = dir + '-keys'
  const secureDir = path.join(dir, 'secure-rooms')
  const account = new Account(store.namespace('account'), swarm, { identity, secureDir, keysDir })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  const open = await account.roomList.addRoom('Open', { at: 1 })
  const roomId = await account.roomList.addRoom('Hush', { at: 1 }, { secure: true, capacity: 2 })
  const room = account.roomOpen._room(roomId)
  const id = await room.messages.addMessage('only here', { at: Date.now() })
  t.is((await room.getMessage(id)).text, 'only here', 'sealed like any other')
  t.ok(room.keys.has(id))
  t.absent(fs.existsSync(path.join(keysDir, roomId + '.json')), 'its keys are not with the others')
  const kept = path.join(secureDir, roomId, 'message-keys.json')
  t.ok(
    fs.readFileSync(kept, 'utf8').includes(b4a.toString(room.keys.get(id), 'hex')),
    'but in its own'
  )
  t.is(fs.statSync(kept).mode & 0o777, 0o600, 'readable only by this user')
  await account.messages.addMessage(open, 'kept', { at: Date.now() })
  t.ok(fs.existsSync(path.join(keysDir, open + '.json')), 'an open room’s do')
  t.absent(room.clips.hasBlobs(idEnc.normalize(crypto.randomBytes(32))), 'it has no files to serve')
  t.is(account.roomOpen._blobsOf(idEnc.normalize(crypto.randomBytes(32))), null)
})

test('should quote a message not here yet as such', (t) => {
  const { quoteOf } = require('../workers/lib/actions')
  const view = { id: '001700000000000-0a1b2c3d', from: 'ab', mine: false, verified: true, text: '' }
  t.alike(quoteOf({ ...view, locked: true }), { ...view, locked: true })
})
