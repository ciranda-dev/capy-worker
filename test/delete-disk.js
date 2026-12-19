// "se o cara apertou excluir desse computador, tem que excluir desse computador". One
// scenario per delete path, between two accounts built as main.js builds them: N MB go in through
// that path (beside a file that stays, written at the same time so their blocks share the
// database's files), come to the other device, are deleted, and each device's store folder is
// measured before and after, and scanned for the deleted file's own stored bytes (encrypted, as
// they are on the disk), then once more after a restart
const test = require('brittle')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const b4a = require('b4a')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const { BigFiles } = require('../workers/lib/bigfiles')
const { Reclaim, sizeOf } = require('../workers/lib/reclaim')
const { createSwarms, newIdentity, linkKeys } = require('./helpers')

const MB = 1e6
const N = 6 * MB // what each scenario deletes
const BIG_OVER = 4096 // a big file here is over 4 KB (10 MB in the app)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, what = 'it', ms = 60000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await sleep(25)
  }
}

// Every file under `dir` that holds `needle`. The store may be open and compacting (reclaim.js):
// RocksDB removes a file it rewrote, so one listed can be gone before it is read. A walk that
// saw one go is done again, until one sees the folder as it is
function filesHaving(dir, needle) {
  while (true) {
    const found = []
    let gone = false
    const walk = (at) => {
      for (const name of fs.readdirSync(at)) {
        const file = path.join(at, name)
        try {
          if (fs.statSync(file).isDirectory()) walk(file)
          else if (fs.readFileSync(file).includes(needle)) found.push(file)
        } catch (err) {
          if (err.code !== 'ENOENT') throw err
          gone = true
        }
      }
    }
    walk(dir)
    if (!gone) return found
  }
}

// Where what a store still owes is kept, as main.js keeps it
const owedFile = (user, which) => path.join(user.dir, 'reclaim', which + '.json')

// A device as main.js builds one: the app's store, the big files' store beside it, each with what
// gives its disk back (reclaim.js), and the account
async function openUser(t, swarm, { bigOver = null } = {}) {
  const dir = await t.tmp()
  const appDir = path.join(dir, 'app')
  const bigDir = path.join(dir, 'big')
  const store = new Corestore(appDir)
  const bigStore = new Corestore(bigDir)
  const file = (which) => path.join(dir, 'reclaim', which + '.json')
  const reclaim = new Reclaim(store, { dir: appDir, file: file('app'), wait: 0, retry: 50 })
  const bigReclaim = new Reclaim(bigStore, { dir: bigDir, file: file('big'), wait: 0, retry: 50 })
  const bigFiles = new BigFiles(bigStore, { dir, reclaim: bigReclaim })
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const account = new Account(store.namespace('account'), swarm, {
    identity: await newIdentity(),
    bigFiles,
    reclaim,
    ...(bigOver !== null && { bigOver }),
    keysDir: dir + '-keys'
  })
  const user = { dir, appDir, bigDir, store, bigStore, bigFiles, reclaim, bigReclaim, account }
  user.closed = false
  user.close = async () => {
    if (user.closed) return
    user.closed = true
    await account.close()
    await reclaim.close() // as main.js's goodbye does
    await bigFiles.close()
    await bigReclaim.close()
    await bigStore.close()
    await store.close()
  }
  t.teardown(user.close)
  await bigFiles.ready()
  await account.ready()
  return user
}

async function pair(t, { profiles = false, ...opts } = {}) {
  const swarms = await createSwarms(t, 2)
  const a = await openUser(t, swarms[0], opts)
  const b = await openUser(t, swarms[1], opts)
  if (profiles) {
    await a.account.roomList.setProfile({ name: 'Ana', look: 0, status: '' })
    await b.account.roomList.setProfile({ name: 'Bruno', look: 1, status: '' })
  }
  const roomA = await a.account.roomList.addRoom('Deletes', { at: 1 })
  const [{ invite }] = await a.account.roomList.getRooms()
  const roomB = await b.account.roomList.joinRoom(invite)
  linkKeys(t, a.account.roomOpen._room(roomA))
  linkKeys(t, b.account.roomOpen._room(roomB))
  return { a, b, roomA, roomB }
}

// A sends a message with one file of `size` random bytes (type `type`)
async function sendFile(t, a, roomA, { size = N, type = 'application/octet-stream', ref }) {
  const filePath = path.join(await t.tmp(), ref + '.bin')
  await fs.promises.writeFile(filePath, crypto.randomBytes(size))
  const file = await a.account.transfers.addFilePath(roomA, filePath, { draft: ref })
  file.type = type
  const id = await a.account.transfers.addFiles(roomA, { text: ref, files: [file] }, ref)
  return { id, file }
}

// A voice or video message of `size` random bytes, in pieces of 256 KB
async function sendClip(a, roomA, { size, kind, meta = null }) {
  const clipId = await a.account.transfers.startClip(roomA, kind ? { kind } : {})
  for (let at = 0; at < size; at += 256 * 1024) {
    await a.account.transfers.addClipChunk(
      roomA,
      clipId,
      crypto.randomBytes(Math.min(256 * 1024, size - at))
    )
  }
  await a.account.transfers.endClip(roomA, clipId, meta)
  return clipId
}

// B has every block of a message's files (or a clip's pieces)
async function fetched(user, roomId, id) {
  const room = user.account.roomOpen._room(roomId)
  await until(async () => {
    const message = await room.getMessage(id)
    return message && !message.locked
  }, 'its key')
  await until(async () => (await room.clips.fileParts(id)).parts.length > 0, 'its parts')
  for (const { core, blob } of (await room.clips.fileParts(id)).parts) {
    const end = blob.blockOffset + blob.blockLength
    await core.download({ start: blob.blockOffset, end }).done()
  }
}

// A piece of a message's file as the disk stores it (encrypted), to look for
async function storedPiece(user, roomId, id) {
  const room = user.account.roomOpen._room(roomId)
  const [{ core, blob }] = (await room.clips.fileParts(id)).parts
  const block = await core.get(blob.blockOffset + Math.floor(blob.blockLength / 2), { raw: true })
  return block.subarray(64, 128)
}

// Writes what is in memory to the disk, as the database does in time
async function settle(user) {
  await user.store.storage.compact()
  await user.bigStore.storage.compact()
}

// After a restart: the store opened again on its folder, with the run it still owes (as
// workers/main.js does at a start); its size then
async function reopened(t, user, which = 'app') {
  const dir = which === 'app' ? user.appDir : user.bigDir
  const store = new Corestore(dir)
  await store.ready()
  const reclaim = new Reclaim(store, { dir, file: owedFile(user, which), wait: 0 })
  await reclaim.ready()
  if (reclaim.timer) await until(() => reclaim.last !== null, 'the run a start owes')
  await reclaim.running
  const size = await sizeOf(dir)
  await reclaim.close()
  await store.close()
  return size
}

// The space a delete took comes back (what a view's snapshot kept, once it changed): nothing owed
async function givenBack(user, which = 'app') {
  const reclaim = which === 'app' ? user.reclaim : user.bigReclaim
  await until(
    () => reclaim.owed === 0 && !reclaim.timer && reclaim.last?.complete,
    'the space to come back'
  )
  await reclaim.running
  return reclaim
}

// The run asked for after a delete has happened
async function ran(user, which = 'app') {
  const reclaim = which === 'app' ? user.reclaim : user.bigReclaim
  await until(() => !reclaim.timer && reclaim.last !== null, 'a run')
  await reclaim.running
  return reclaim.last
}

test('should take a deleted message’s files off every device’s disk, and give the space back', async (t) => {
  t.timeout(180000)
  const { a, b, roomA, roomB } = await pair(t)
  const keep = await sendFile(t, a, roomA, { ref: 'keep', size: N })
  const gone = await sendFile(t, a, roomA, { ref: 'gone', size: N })
  const gif = await sendFile(t, a, roomA, { ref: 'gif', size: 2 * MB, type: 'image/gif' })
  for (const { id } of [keep, gone, gif]) await fetched(b, roomB, id)
  const needles = [await storedPiece(a, roomA, gone.id), await storedPiece(a, roomA, gif.id)]
  for (const user of [a, b]) await settle(user)
  const before = [await sizeOf(a.appDir), await sizeOf(b.appDir)]
  for (const user of [a, b]) {
    for (const needle of needles) t.ok(filesHaving(user.appDir, needle).length > 0, 'on the disk')
  }

  await a.account.messages.deleteMessage(roomA, gone.id)
  await a.account.messages.deleteMessage(roomA, gif.id)
  for (const [user, roomId] of [
    [a, roomA],
    [b, roomB]
  ]) {
    const room = user.account.roomOpen._room(roomId)
    await until(async () => (await room.getMessage(gif.id))?.deleted, 'the deletes')
    await room.messageKeys.settled()
    await ran(user)
  }
  // The room's view still holds a snapshot of the database from its delete: its next change lets
  // it go, and the run asked again then takes the rest
  const next = await a.account.messages.addMessage(roomA, 'and life goes on', { at: Date.now() })
  await until(
    async () => await b.account.roomOpen._room(roomB).getMessage(next),
    'the next message'
  )
  for (const user of [a, b]) await givenBack(user)
  const after = [await sizeOf(a.appDir), await sizeOf(b.appDir)]
  for (const i of [0, 1]) {
    const freed = before[i] - after[i]
    t.comment(['A', 'B'][i] + ': ' + before[i] + ' → ' + after[i] + ' bytes, ' + freed + ' freed')
    t.ok(freed > 0.9 * (N + 2 * MB), 'the 8 MB came back on ' + ['A', 'B'][i])
  }
  for (const user of [a, b]) {
    for (const needle of needles) t.alike(filesHaving(user.appDir, needle), [], 'none of it left')
  }
  t.ok(
    (await a.account.roomOpen._room(roomA).space.fileSpace(keep.id)).blocks > 0,
    'the file that stays stays'
  )

  for (const user of [a, b]) await user.close()
  t.ok((await reopened(t, a)) <= after[0] + MB, 'still freed after a restart')
  t.ok((await reopened(t, b)) <= after[1] + MB)
  for (const user of [a, b]) {
    for (const needle of needles) t.alike(filesHaving(user.appDir, needle), [])
  }
})

test('should owe what a snapshot still keeps to the next start, and take it then', async (t) => {
  t.timeout(180000)
  const { a, b, roomA, roomB } = await pair(t)
  await sendFile(t, a, roomA, { ref: 'keep', size: N })
  const gone = await sendFile(t, a, roomA, { ref: 'gone', size: N })
  await fetched(b, roomB, gone.id)
  const needle = await storedPiece(b, roomB, gone.id)
  await settle(b)
  const before = await sizeOf(b.appDir)
  await a.account.messages.deleteMessage(roomA, gone.id)
  const room = b.account.roomOpen._room(roomB)
  await until(async () => (await room.getMessage(gone.id))?.deleted, 'the delete')
  await room.messageKeys.settled()
  const run = await ran(b)
  t.absent(run.complete, 'nothing changed in the room since: its view’s snapshot still has it')
  t.ok(b.reclaim.owed > 0.9 * N, 'owed')
  await b.reclaim.keeping
  const marker = owedFile(b, 'app')
  t.ok(fs.existsSync(marker), 'owed, on disk')
  await b.close() // Capy quits before the room changes again
  const size = await reopened(t, b)
  t.comment('B: ' + before + ' → ' + size + ' bytes after the restart')
  t.ok(before - size > 0.9 * N, 'the next start takes it')
  t.alike(filesHaving(b.appDir, needle), [])
  t.absent(fs.existsSync(marker), 'nothing owed any more')
})

test('should take a freed-up file off this disk only, say how much came back, and fetch it again', async (t) => {
  t.timeout(180000)
  const { a, b, roomA, roomB } = await pair(t)
  await sendFile(t, a, roomA, { ref: 'keep', size: N })
  const gone = await sendFile(t, a, roomA, { ref: 'gone', size: N })
  await fetched(b, roomB, gone.id)
  const needle = await storedPiece(b, roomB, gone.id)
  await settle(b)
  const before = await sizeOf(b.appDir)

  const { blocks, freed } = await b.account.messages.removeFiles(roomB, gone.id)
  t.ok(blocks > 0)
  const after = await sizeOf(b.appDir)
  t.comment('B: ' + before + ' → ' + after + ' bytes; the account says ' + freed + ' freed')
  t.ok(before - after > 0.9 * N, 'the 6 MB came back')
  t.ok(freed > 0.9 * N, 'and the account says so, as measured')
  t.alike(filesHaving(b.appDir, needle), [], 'none of its bytes are left')
  t.ok(filesHaving(a.appDir, needle).length > 0, 'the sender keeps its copy')

  await b.close()
  t.ok((await reopened(t, b)) <= after + MB, 'still freed after a restart')
  t.alike(filesHaving(b.appDir, needle), [])
})

test('should take deleted and freed-up voice and video messages off the disk', async (t) => {
  t.timeout(180000)
  const { a, b, roomA, roomB } = await pair(t)
  const meta = { duration: 120000, waveform: [10, 20, 30] }
  const keep = await sendClip(a, roomA, { size: 2 * MB, kind: 'voice', meta })
  const voice = await sendClip(a, roomA, { size: 3 * MB, kind: 'voice', meta })
  const video = await sendClip(a, roomA, { size: N })
  for (const id of [keep, voice, video]) await fetched(b, roomB, id)
  const needles = [await storedPiece(b, roomB, voice), await storedPiece(b, roomB, video)]
  await settle(b)
  const before = await sizeOf(b.appDir)

  await b.account.messages.removeFiles(roomB, video) // freed up on B
  await a.account.messages.deleteMessage(roomA, voice) // and deleted for everyone
  const room = b.account.roomOpen._room(roomB)
  await until(async () => (await room.getMessage(voice))?.deleted, 'the delete')
  await room.messageKeys.settled()
  await ran(b)
  const next = await a.account.messages.addMessage(roomA, 'next', { at: Date.now() }) // the room changes
  await until(async () => await room.getMessage(next), 'the next message')
  await givenBack(b)
  const after = await sizeOf(b.appDir)
  t.comment('B: ' + before + ' → ' + after + ' bytes')
  t.ok(before - after > 0.9 * (N + 3 * MB), 'the 9 MB came back')
  for (const needle of needles) t.alike(filesHaving(b.appDir, needle), [])
  t.ok((await room.space.fileSpace(keep)).blocks > 0, 'the voice message that stays stays')

  await b.close()
  t.ok((await reopened(t, b)) <= after + MB, 'still freed after a restart')
  for (const needle of needles) t.alike(filesHaving(b.appDir, needle), [])
})

test('should take a big file off the disk when it’s deleted, freed up or its download cancelled', async (t) => {
  t.timeout(180000)
  const { a, b, roomA, roomB } = await pair(t, { bigOver: BIG_OVER })
  const big = await sendFile(t, a, roomA, { ref: 'big', size: N })
  await until(
    async () => (await b.account.roomOpen._room(roomB).clips.bigFile(big.id)) !== null,
    'its key'
  )
  const download = async () => {
    await b.account.transfers.downloadBig(roomB, big.id)
    await until(
      async () => (await b.account.transfers.bigStatus(roomB, big.id)).state === 'done',
      'it'
    )
  }
  const piece = async (user, roomId) => {
    const found = await user.account.roomOpen._room(roomId).clips.bigFile(big.id)
    const core = await user.bigFiles.get(
      found.key,
      found.encryption,
      user.account.roomOpen._room(roomId).hex
    )
    const block = await core.get(Math.floor(core.length / 2), { raw: true })
    await core.close()
    return block.subarray(64, 128)
  }
  await download()
  const needle = await piece(b, roomB)
  await settle(b)
  const full = await sizeOf(b.bigDir)

  // Cancel: what came goes
  await b.account.transfers.cancelBig(roomB, big.id)
  await givenBack(b, 'big')
  t.ok(full - (await sizeOf(b.bigDir)) > 0.9 * N, 'a cancelled download gives its space back')
  t.alike(filesHaving(b.bigDir, needle), [])

  // Free up space: the same
  await download()
  await settle(b)
  const { freed } = await b.account.messages.removeFiles(roomB, big.id)
  t.ok(freed > 0.9 * N, 'freed up: ' + freed)
  t.alike(filesHaving(b.bigDir, needle), [])

  // Deleted for everyone: purged on both
  await settle(a)
  const sent = await sizeOf(a.bigDir)
  await a.account.messages.deleteMessage(roomA, big.id)
  const room = b.account.roomOpen._room(roomB)
  await until(async () => (await room.getMessage(big.id))?.deleted, 'the delete')
  await room.messageKeys.settled()
  await a.account.roomOpen._room(roomA).messageKeys.settled()
  await givenBack(a, 'big')
  t.ok(sent - (await sizeOf(a.bigDir)) > 0.9 * N, 'the sender’s copy leaves its disk too')
  t.alike(filesHaving(a.bigDir, needle), [])
  await a.close()
  t.ok((await reopened(t, a, 'big')) < sent - 0.9 * N, 'still freed after a restart')
})

test('should take a left room’s files off the disk', async (t) => {
  t.timeout(180000)
  const { a, b, roomA, roomB } = await pair(t)
  const gone = await sendFile(t, a, roomA, { ref: 'gone', size: N })
  await fetched(b, roomB, gone.id)
  const needle = await storedPiece(b, roomB, gone.id)
  await settle(b)
  const before = await sizeOf(b.appDir)
  await b.account.roomSettings.leaveRoom(roomB)
  const run = await ran(b)
  // a core it names that isn't here any more weighs nothing
  await b.account.roomList._free('gone-' + roomB, [require('hypercore-crypto').randomBytes(32)])
  t.comment('B: ' + before + ' → ' + run.size + ' bytes, ' + b.reclaim.owed + ' still owed')
  // the account's own view changed with the leave (its list forgets the room) and keeps what it
  // saw until its next change, or the next start
  await b.close()
  const size = await reopened(t, b)
  t.comment('B: ' + size + ' bytes after a restart')
  t.ok(before - size > 0.9 * N, 'the room’s 6 MB came back')
  t.alike(filesHaving(b.appDir, needle), [])
})

test('should take a muted person’s messages and files off every device’s disk (16bb)', async (t) => {
  t.timeout(180000)
  const { a, b, roomA, roomB } = await pair(t, { profiles: true })
  const keep = await sendFile(t, a, roomA, { ref: 'keep', size: N }) // the owner's: it stays
  const gone = await sendFile(t, b, roomB, { ref: 'gone', size: N }) // b's
  const said = await b.account.messages.addMessage(roomB, 'something b said', { at: Date.now() })
  await fetched(a, roomA, gone.id)
  await until(async () => await a.account.roomOpen._room(roomA).getMessage(said), 'b’s message')
  const needles = [await storedPiece(a, roomA, gone.id), await storedPiece(b, roomB, gone.id)]
  for (const user of [a, b]) await settle(user)
  const before = [await sizeOf(a.appDir), await sizeOf(b.appDir)]
  for (const [user, needle] of [
    [a, needles[0]],
    [b, needles[1]]
  ]) {
    t.ok(filesHaving(user.appDir, needle).length > 0, 'on the disk')
  }

  // The owner mutes b: every message b wrote is deleted on both devices, b's own too
  const roomOfA = a.account.roomOpen._room(roomA)
  await until(async () => await roomOfA.people.getProfile(b.account.identity.key), 'b’s profile')
  await a.account.members.setMuted(roomA, b.account.me, true)
  for (const [user, roomId] of [
    [a, roomA],
    [b, roomB]
  ]) {
    const room = user.account.roomOpen._room(roomId)
    for (const id of [gone.id, said]) {
      await until(async () => (await room.getMessage(id))?.deleted, 'the purge')
    }
    await room.messageKeys.settled()
    for (const id of [gone.id, said]) t.absent(room.keys.has(id), 'no key for it here')
    await ran(user)
  }
  await t.exception(b.account.messages.addMessage(roomB, 'hi', { at: Date.now() }), /You’re muted/)
  const next = await a.account.messages.addMessage(roomA, 'and life goes on', { at: Date.now() })
  await until(
    async () => await b.account.roomOpen._room(roomB).getMessage(next),
    'the next message'
  )
  for (const user of [a, b]) await givenBack(user)
  const after = [await sizeOf(a.appDir), await sizeOf(b.appDir)]
  for (const i of [0, 1]) {
    const freed = before[i] - after[i]
    t.comment(['A', 'B'][i] + ': ' + before[i] + ' → ' + after[i] + ' bytes, ' + freed + ' freed')
    t.ok(freed > 0.9 * N, 'b’s 6 MB came back on ' + ['A', 'B'][i])
  }
  for (const user of [a, b]) {
    for (const needle of needles) t.alike(filesHaving(user.appDir, needle), [], 'none of it left')
  }
  t.ok(
    (await a.account.roomOpen._room(roomA).space.fileSpace(keep.id)).blocks > 0,
    'the owner’s file stays'
  )

  // Unmuted, b writes again; what went stays gone
  await a.account.members.setMuted(roomA, b.account.me, false)
  await until(
    async () => !(await b.account.roomOpen._room(roomB).people.isMuted(b.account.identity.key))
  )
  const back = await b.account.messages.addMessage(roomB, 'back', { at: Date.now() })
  await until(
    async () => (await a.account.roomOpen._room(roomA).getMessage(back))?.text === 'back',
    'it'
  )
  t.ok((await a.account.roomOpen._room(roomA).getMessage(gone.id)).deleted, 'deleted stays deleted')

  for (const user of [a, b]) await user.close()
  t.ok((await reopened(t, a)) <= after[0] + MB, 'still freed after a restart')
  t.ok((await reopened(t, b)) <= after[1] + MB)
  for (const user of [a, b]) {
    for (const needle of needles) t.alike(filesHaving(user.appDir, needle), [])
  }
})

// An edit replaces a message's text: what kept the first one leaves the disk, its secret
// (from the keys file, written whole) and this device's copy of its secret wrapped to its prekey
// (the key box's block, cleared and given back), as a delete's do; and a photo's first secret goes
// while the key of its files stays
test('should take what an edit replaced off every device’s disk, and keep a photo’s files', async (t) => {
  t.timeout(180000)
  const { a, b, roomA, roomB } = await pair(t)
  const room = b.account.roomOpen._room(roomB)
  const writer = a.account.roomOpen._room(roomA).base.local.key
  await until(() => room.base.view.get('@capy/prekeys', { writer }), 'A’s prekey on B')
  const id = await a.account.messages.addMessage(roomA, 'the first text, said once', {
    at: Date.now()
  })
  await until(async () => (await room.getMessage(id))?.text === 'the first text, said once')
  // B holds its block of copies, as it does when it read one sealed while A was away
  const { info } = await room.base.view.get('@capy/messages', { id })
  const prekey = await room.base.view.get('@capy/prekeys', { writer })
  const copies = room.store.get({ key: prekey.core, encryption: room.base.encryptionKey })
  await copies.ready()
  const stored = (await copies.get(info.wrapped, { raw: true })).subarray(16, 80)
  await copies.close()
  const first = b4a.toString(room.keys.get(id), 'hex')
  await settle(b)
  t.ok(filesHaving(b.appDir, stored).length > 0, 'its copies are on B’s disk')
  const photo = await sendFile(t, a, roomA, { ref: 'photo', size: 64 * 1024 })
  await fetched(b, roomB, photo.id)
  const photoFirst = b4a.from(room.keys.get(photo.id))

  await a.account.messages.editMessage(roomA, id, 'the second text')
  await a.account.messages.editMessage(roomA, photo.id, 'the photo, captioned')
  await until(async () => (await room.getMessage(id))?.text === 'the second text')
  await until(async () => (await room.getMessage(photo.id))?.text === 'the photo, captioned')
  await room.messageKeys.settled()
  // the room changes again, so its view lets go of the snapshot from before the edits (reclaim.js);
  // a few hundred bytes are too few to measure, so it's the bytes themselves that are looked for
  const marker = await a.account.messages.addMessage(roomA, 'and one more', { at: Date.now() })
  await until(async () => (await room.getMessage(marker))?.text === 'and one more')
  b.reclaim.soon(1)
  await until(() => filesHaving(b.appDir, stored).length === 0, 'its copies to leave B’s disk')
  t.alike(filesHaving(b.appDir, stored), [], 'its copies are gone from B’s disk')
  t.alike(filesHaving(b.dir + '-keys', b4a.from(first)), [], 'and its secret from its keys file')
  t.alike(filesHaving(b.dir + '-keys', b4a.from(photoFirst.toString('hex'))), [], 'the photo’s too')
  t.ok(filesHaving(b.dir + '-keys', b4a.from(room.keys.getMedia(photo.id).toString('hex'))).length)
  t.ok((await room.space.fileSpace(photo.id)).blocks > 0, 'its photo stays, and opens')
  // and after a restart
  await b.close()
  await reopened(t, b)
  t.alike(filesHaving(b.appDir, stored), [], 'still gone')
})
