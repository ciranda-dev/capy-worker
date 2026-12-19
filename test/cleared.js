// "Free up space on this device" that lasts: anyone's files, yours too, cleared here and
// kept cleared after a restart until "Download again" brings them back from a peer that has
// them. And a deleted message: nothing about it can be fetched or brought back anywhere
const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const Corestore = require('corestore')
const Hyperblobs = require('hyperblobs')
const Room = require('../workers/lib/room')
const Account = require('../workers/lib/account')
const Session = require('../workers/lib/session')
const createIPCHandler = require('../workers/lib/ipc')
const { KeyStore } = require('../workers/lib/shred')
const { Cleared } = require('../workers/lib/cleared')
const { createSwarms, newIdentity, linkKeys, memoryWords } = require('./helpers')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, what = 'it') {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > 60000) throw new Error('timed out waiting for ' + what)
    await sleep(20)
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

async function openRoom(t, swarm, { dir, invite, identity } = {}) {
  dir = dir || (await t.tmp())
  const store = new Corestore(dir)
  replicate(swarm, store)
  const keys = new KeyStore(dir + '-keys.json')
  const cleared = new Cleared(dir + '-cleared.json')
  const room = new Room(store, swarm, { invite, identity, keys, cleared })
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await room.close()
    await store.close()
  }
  t.teardown(close)
  await room.ready()
  linkKeys(t, room)
  return { room, store, keys, dir, close, identity, swarm }
}

async function two(t) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openRoom(t, swarmA, { identity: await newIdentity() })
  await a.room.people.setOwner()
  const b = await openRoom(t, swarmB, {
    invite: await a.room.getInvite(),
    identity: await newIdentity()
  })
  return [a, b]
}

// A file message from `person`, which `other` reads all of
async function sendFile(t, person, other, text = 'a photo, in the clear ') {
  const filePath = path.join(await t.tmp(), 'photo.txt')
  await fs.promises.writeFile(filePath, text.repeat(3000))
  const ref = 'send-' + Math.random().toString(36).slice(2)
  const draft = await person.room.clips.draftFor(ref)
  const file = await draft.uploads.fromPath(filePath)
  const id = await person.room.clips.addFiles('', { at: Date.now(), files: [file] }, ref)
  await until(async () => (await other.room.clips.getFiles(id))?.[0]?.blob, 'the other reads it')
  await new Hyperblobs(other.room.media.get(file.blob.key).core).get(file.blob)
  return { id, file }
}

test('should keep the files it cleared on a list of its own, and nothing else', async (t) => {
  const dir = await t.tmp()
  const file = path.join(dir, 'room.json')
  const cleared = new Cleared(file)
  await cleared.load() // none yet
  t.absent(cleared.has('001-a'))
  const core = 'y'.repeat(52)
  await cleared.add('001-a', [core, core, 'not a key'])
  t.ok(cleared.has('001-a'))
  t.ok(cleared.hasCore(core))
  t.absent(cleared.hasCore('b'.repeat(52)))
  t.is((fs.statSync(file).mode & 0o777).toString(8), '600', 'readable only by this user')
  const again = new Cleared(file)
  await again.load()
  t.alike([...again.ids], [['001-a', [core]]], 'after a restart, each core once')
  await again.delete(['001-a', 'never-there'])
  await again.delete(['never-there']) // nothing to write
  const third = new Cleared(file)
  await third.load()
  t.is(third.ids.size, 0)

  fs.writeFileSync(file, '{ not json')
  await third.load()
  fs.writeFileSync(file, JSON.stringify({ v: 1, cleared: { '../x': [core], '002-b': 'nope' } }))
  await third.load()
  fs.writeFileSync(file, JSON.stringify({ v: 1, cleared: null }))
  await third.load()
  t.is(third.ids.size, 0, 'nothing odd is taken')
  const memory = new Cleared()
  await memory.load()
  await memory.add('003-c', [core])
  t.ok(memory.has('003-c'), 'in memory only')
  await memory.close()
  // a disk that refuses the write: the change fails, and the next one still runs
  const blocked = new Cleared(path.join(file, 'under-a-file.json'))
  await t.exception(blocked.add('004-d', [core]))
  await t.exception(blocked.add('005-e', [core]))
  await blocked.close()
})

test('should keep each identity’s list in a folder of its own', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const store = new Corestore(dir)
  const clearedDir = path.join(dir, 'cleared-files')
  const session = new Session(store, swarm, memoryWords(), { clearedDir })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  session.newWords()
  await session.create({ name: 'ana', look: 0 })
  t.is(session.account.clearedDir, path.join(clearedDir, session.me.key))
})

test('should free up your own file, keep it cleared after a restart, and download it again', async (t) => {
  const [a, b] = await two(t)
  const { id, file } = await sendFile(t, a, b)
  const key = file.blob.key
  const length = (await a.room.space.fileSpace(id)).length
  t.ok(a.room.clips.hasBlobs(key))

  t.ok((await a.room.space.removeLocal(id)) > 0, 'your own files too (9.9)')
  t.is((await a.room.space.fileSpace(id)).blocks, 0)
  t.ok(a.room.cleared.has(id))
  t.absent(a.room.clips.hasBlobs(key), 'the blob server doesn’t serve it (that would fetch it)')
  t.is((await a.room.clips.getFiles(id))[0].blob, null, 'no link for the view')
  t.ok((await b.room.space.fileSpace(id)).blocks > 0, 'bruno still has it')

  // A restart: it stays cleared, and nothing fetches it
  await a.close()
  const again = await openRoom(t, a.swarm, { dir: a.dir, identity: a.identity })
  await again.room.messageKeys.settled()
  t.ok(again.room.cleared.has(id), 'still cleared after a restart')
  t.is((await again.room.clips.getFiles(id))[0].blob, null)
  await sleep(300)
  t.is((await again.room.space.fileSpace(id)).blocks, 0, 'nothing came back on its own')

  // Download again: from bruno, who has it
  t.alike(await again.room.space.restoreLocal(id), { blocks: length, length })
  t.absent(again.room.cleared.has(id))
  t.ok((await again.room.clips.getFiles(id))[0].blob, 'a link again')
  t.ok(again.room.clips.hasBlobs(key))
  await t.exception(again.room.space.restoreLocal(id), /on this device/)
  await t.exception(again.room.space.restoreLocal('nope'), /Message not found/)
})

test('should keep it cleared when nobody online has it', async (t) => {
  const [a, b] = await two(t)
  const { id } = await sendFile(t, a, b)
  t.ok((await b.room.space.removeLocal(id)) > 0)
  await a.close() // the only other one who has it goes
  await t.exception(b.room.space.restoreLocal(id, { idle: 300 }), /Nobody online has these files/)
  t.ok(b.room.cleared.has(id), 'still cleared')
  t.is((await b.room.space.fileSpace(id)).blocks, 0, 'and nothing half kept')
})

test('should fetch nothing of a cleared clip', async (t) => {
  const [a, b] = await two(t)
  const clipId = await a.room.clips.addClip({ at: Date.now(), kind: 'voice' })
  await a.room.clips.addFragment(clipId, b4a.from('header'))
  await a.room.clips.endClip(clipId, { duration: 1000, waveform: [1, 2] })
  await until(async () => (await b.room.clips.getClip(clipId)).done, 'the clip')
  const clip = await b.room.clips.getClip(clipId)
  t.is(clip.fragments.length, 1)
  await b.room.space.removeLocal(clipId)
  const cleared = await b.room.clips.getClip(clipId)
  t.alike(cleared.fragments, [], 'no pieces to fetch')
  t.ok(cleared.done)
  t.alike(cleared.meta, { duration: 1000, waveform: [1, 2] }, 'its length and waveform stay')
})

test('should leave nothing of a deleted message to fetch or bring back, on any device', async (t) => {
  const [a, b] = await two(t)
  const { id, file } = await sendFile(t, a, b)
  await b.room.space.removeLocal(id) // freed up on bruno's, then deleted by ana
  await a.room.edits.deleteMessage(id)
  for (const person of [a, b]) {
    await until(async () => (await person.room.getMessage(id))?.deleted, 'the delete')
    await person.room.messageKeys.settled()
    t.absent(person.room.cleared.has(id), 'off the list: there’s nothing to bring back')
    await t.exception(person.room.space.restoreLocal(id), /Message not found/)
    await t.exception(person.room.space.removeLocal(id), /Message not found/)
    t.is(await person.room.clips.getFiles(id), null)
    t.absent(person.room.clips.hasBlobs(file.blob.key), 'its core is served to nobody')
    t.alike(await person.room.messageKeys.keysFor([id]), [], 'its key goes to nobody')
    t.alike(
      await person.room.messageKeys.addKeys([{ id, secret: b4a.alloc(32, 1) }]),
      [],
      'nor comes back'
    )
    t.is((await person.room.space.fileSpace(id)).blocks, 0)
  }
  const raw = await b.room.base.view.get('@capy/messages', { id })
  t.is(raw.box, null, 'no box in the view')
})

// Through the account and the pipe, as the view asks -------------------------------------

async function openAccount(t, swarm, { dir, identity }) {
  dir = dir || (await t.tmp())
  const store = new Corestore(dir)
  replicate(swarm, store)
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    keysDir: dir + '-keys',
    clearedDir: dir + '-cleared'
  })
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await account.close()
    await store.close()
  }
  t.teardown(close)
  await account.ready()
  return { account, dir, close }
}

function next(emitter, name, filter = () => true) {
  return new Promise((resolve) => {
    emitter.on(name, function onevent(...args) {
      if (!filter(...args)) return
      emitter.removeListener(name, onevent)
      resolve(args)
    })
  })
}

test('should tell the view what it freed up, after a restart too, and route it', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const idA = await newIdentity()
  const a = await openAccount(t, swarmA, { identity: idA })
  const b = await openAccount(t, swarmB, { identity: await newIdentity() })
  const roomA = await a.account.roomList.addRoom('Photos', { at: 1 })
  const roomB = await b.account.roomList.joinRoom((await a.account.roomList.getRooms())[0].invite)
  const filePath = path.join(await t.tmp(), 'photo.txt')
  await fs.promises.writeFile(filePath, 'pixels '.repeat(3000))
  const file = await a.account.transfers.addFilePath(roomA, filePath, { draft: 'job' })
  const fileId = await a.account.transfers.addFiles(roomA, { text: '', files: [file] }, 'job')
  await until(
    async () => (await b.account.transfers.getFiles(roomB, fileId).catch(() => []))[0]?.link,
    'b'
  )
  const room = b.account.roomOpen._room(roomB)
  await new Hyperblobs(room.media.get(file.blob.key).core).get(file.blob)

  const sent = []
  const handle = createIPCHandler({
    session: { requireAccount: () => a.account },
    write: (data) => sent.push(JSON.parse(data))
  })
  const changed = next(a.account, 'messages-changed', (id, list) =>
    list.some((m) => m.id === fileId && m.removedHere)
  )
  await handle(JSON.stringify({ type: 'remove-files', roomId: roomA, messageId: fileId }))
  await changed
  t.is(sent[0].type, 'files-removed')
  t.ok(sent[0].blocks > 0, 'your own file, freed up')
  t.alike(
    await a.account.transfers.getFiles(roomA, fileId),
    [{ link: null }],
    'no link while it’s cleared'
  )

  // After a restart the view still hears it's cleared
  await a.close()
  const again = await openAccount(t, swarmA, { dir: a.dir, identity: idA })
  const view = (await again.account.messages.getOlder(roomA, 'z')).find((m) => m.id === fileId)
  t.ok(view.removedHere, 'the message says so')
  t.alike(await again.account.transfers.getFiles(roomA, fileId), [{ link: null }])

  const back = []
  const handleAgain = createIPCHandler({
    session: { requireAccount: () => again.account },
    write: (data) => back.push(JSON.parse(data))
  })
  const restored = next(again.account, 'messages-changed', (id, list) =>
    list.some((m) => m.id === fileId && !m.removedHere)
  )
  await handleAgain(JSON.stringify({ type: 'restore-files', roomId: roomA, messageId: fileId }))
  await restored
  t.is(back[0].type, 'files-restored')
  t.is(back[0].blocks, back[0].length, 'all of it came back from bruno')
  t.ok((await again.account.transfers.getFiles(roomA, fileId))[0].link)
  await handleAgain(JSON.stringify({ type: 'restore-files', roomId: roomA, messageId: fileId }))
  t.is(back[1].type, 'error')
  t.is(back[1].request, 'restore-files')
})
