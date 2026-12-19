// Deleting a sent message, after tombstone (https://github.com/ciranda-dev/tombstone): a
// signed tombstone checked in apply, and crypto-shredding of the text and the files. Peers
// here may run a modified app: they append what an honest one never would
const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const crypto = require('hypercore-crypto')
const Hyperblobs = require('hyperblobs')
const idEnc = require('hypercore-id-encoding')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { open, seal, newSecret } = require('../workers/lib/shred')
const { newIdentity, until, filesHaving, counter, sleep } = require('./helpers')
const { openRoom, people, messageOf, plainRecord } = require('./helpers/delete')

function deleteRecord(room, identity, id, { at = Date.now(), roomKey = room.hex, key } = {}) {
  const record = { id, at, key: key || identity.key }
  record.proof = identity.sign(signable.deletion(roomKey, record))
  return Dispatch.encode('@capy/delete-message', record)
}

test('should delete a message for everyone as its author, and shred it on every device', async (t) => {
  const [a, b] = await people(t, 2)
  const id = await a.room.messages.addMessage('the budget is 42', { at: Date.now() })
  await until(async () => (await messageOf(b, id))?.text === 'the budget is 42', 'b reads it')
  const secret = b4a.from(a.keys.get(id))
  const hex = b4a.toString(secret, 'hex')
  for (const person of [a, b]) {
    const file = person.dir + '-keys.json' // written as the key came, on its own time
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(hex), 'saved')
    t.ok(fs.readFileSync(file, 'utf8').includes(hex), 'its key is on disk')
    t.alike(filesHaving(person.dir, b4a.from('the budget is 42')), [], 'never its text')
  }
  t.ok(await a.room.edits.mayDelete(id))
  t.absent(await b.room.edits.mayDelete(id), 'not B’s to delete')
  const raw = await a.room.base.view.get('@capy/messages', { id })
  const original = { id, text: '', info: { at: raw.info.at }, proof: raw.proof, box: raw.box }

  await a.room.edits.deleteMessage(id)
  for (const person of [a, b]) {
    await until(async () => (await messageOf(person, id))?.deleted, 'the tombstone')
    await person.room.messageKeys.settled()
    const message = await messageOf(person, id)
    t.alike(message.deleted, { by: a.identity.hex, at: message.deleted.at, author: a.identity.hex })
    t.is(message.text, '')
    t.is(message.box, null, 'the view keeps no box')
    t.absent(person.keys.has(id), 'the key is dropped')
    t.ok(person.keys.isShredded(id))
    t.alike(filesHaving(person.dir, b4a.from(hex)), [], 'the key is in no file')
    t.alike(filesHaving(person.dir, secret), [], 'not even as bytes')
    t.alike(await person.room.messageKeys.keysFor([id]), [], 'nobody gets it from here')
    t.absent(await person.room.edits.mayDelete(id))
  }

  // The box stays in A's log, as every log keeps what it was given: noise without the key
  let inLog = false
  for (let i = 0; i < a.room.base.local.length; i++) {
    const block = await a.room.base.local.get(i, { valueEncoding: 'binary' })
    if (b4a.includes(block, original.box)) inLog = true
  }
  t.ok(inLog, 'the sealed box is still in the log')
  t.is(
    open(original.box, secret, a.room.messageKeys._aad(id)).text,
    'the budget is 42',
    'only the key opened it'
  )

  // A late copy of the message, or of its key, never brings it back
  await b.room.base.append(Dispatch.encode('@capy/add-message', original))
  t.alike(await b.room.messageKeys.addKeys([{ id, secret }]), [], 'its key is refused')
  await b.room.base.update()
  await a.room.base.update()
  t.ok((await messageOf(b, id)).deleted, 'still deleted')
  t.ok((await messageOf(a, id)).deleted)
  t.absent(b.keys.has(id))
  // and a second tombstone for it changes nothing
  await a.room.edits.deleteMessage(id)
  await a.room.base.update()
  t.is(await counter(a.room, 'deleted'), 1)
})

test('should let the room’s owner delete anyone’s message, and nobody else', async (t) => {
  const [a, b, c] = await people(t, 3)
  const fromB = await b.room.messages.addMessage('from b', { at: Date.now() })
  const fromA = await a.room.messages.addMessage('from a', { at: Date.now() + 1 })
  await until(async () => (await messageOf(c, fromA))?.text === 'from a', 'c reads both')
  await until(async () => (await messageOf(c, fromB))?.text === 'from b', 'c reads both')

  // C is neither the author nor the owner: its app can write the tombstone, apply refuses it
  t.absent(await c.room.edits.mayDelete(fromB))
  await c.room.edits.deleteMessage(fromB)
  await b.room.edits.deleteMessage(fromA) // B isn't A's message's author
  for (const person of [a, b, c]) {
    await until(() => person.room.base.view.core.length > 0, 'the view')
  }
  await sleep(300)
  for (const person of [a, b, c]) {
    await person.room.base.update()
    t.is((await messageOf(person, fromB)).text, 'from b', 'a stranger’s delete counts for nothing')
    t.is((await messageOf(person, fromA)).text, 'from a')
  }

  t.ok(await a.room.edits.mayDelete(fromB), 'the owner may')
  await a.room.edits.deleteMessage(fromB)
  for (const person of [a, b, c]) {
    await until(async () => (await messageOf(person, fromB))?.deleted, 'the owner’s delete')
    const { deleted } = await messageOf(person, fromB)
    t.is(deleted.by, a.identity.hex, 'deleted by the owner')
    t.is(deleted.author, b.identity.hex, 'written by B')
    await person.room.messageKeys.settled()
    t.absent(person.keys.has(fromB))
  }
})

test('should refuse forged, malformed and garbage tombstones', async (t) => {
  const [a, b] = await people(t, 2)
  const id = await a.room.messages.addMessage('keep me', { at: Date.now() })
  await until(async () => (await messageOf(b, id))?.text === 'keep me', 'b reads it')
  const forger = await newIdentity()
  const records = [
    // B claims to be A: the key says A, the proof is B's
    deleteRecord(b.room, b.identity, id, { key: a.identity.key }),
    // A's identity, but signed for another room
    deleteRecord(b.room, a.identity, id, { roomKey: 'ff'.repeat(32) }),
    // signed by someone who isn't in the room at all
    deleteRecord(b.room, forger, id),
    Dispatch.encode('@capy/delete-message', {
      id,
      at: 1,
      key: a.identity.key,
      proof: crypto.randomBytes(64)
    }),
    Dispatch.encode('@capy/delete-message', {
      id,
      at: 1,
      key: a.identity.key,
      proof: crypto.randomBytes(5000) // too big a proof
    }),
    Dispatch.encode('@capy/delete-message', {
      id,
      at: 1,
      key: crypto.randomBytes(31),
      proof: crypto.randomBytes(64)
    }),
    deleteRecord(b.room, b.identity, '../../etc'),
    deleteRecord(b.room, b.identity, 'x'.repeat(65)),
    crypto.randomBytes(100), // not a record at all
    b4a.from([22]) // a delete cut short
  ]
  await b.room.base.append(records)
  await b.room.base.update()
  await sleep(300)
  for (const person of [a, b]) {
    await person.room.base.update()
    t.is((await messageOf(person, id)).text, 'keep me', 'nothing forged deletes it')
    t.is(await counter(person.room, 'deleted'), 0)
    t.is(await counter(person.room, 'pending-deletes'), 0, 'and nothing waits')
    t.ok(person.keys.has(id))
  }
  // and the room keeps going
  const next = await b.room.messages.addMessage('still here', { at: Date.now() + 5 })
  await until(async () => (await messageOf(a, next))?.text === 'still here', 'a new message')
  t.pass('the room keeps going')
})

test('should hold a delete that comes before its message, and apply it only if allowed', async (t) => {
  const [a, b, c] = await people(t, 3)
  // B's modified app writes the delete of its own message before the message
  const early = '000000000000005-aabbccdd'
  await b.room.base.append(deleteRecord(b.room, b.identity, early))
  // C writes a delete for B's next message before it exists: C isn't its author
  const other = '000000000000006-aabbccdd'
  await c.room.base.append(deleteRecord(c.room, c.identity, other))
  for (const person of [a, b, c]) {
    await until(async () => (await counter(person.room, 'pending-deletes')) === 2, 'both wait')
  }
  t.pass('both wait, on every device')

  await b.room.base.append(plainRecord(b.room, b.identity, early, 'gone before it came'))
  await b.room.base.append(plainRecord(b.room, b.identity, other, 'stays'))
  for (const person of [a, b, c]) {
    await until(async () => (await messageOf(person, other))?.text === 'stays', 'the messages')
    t.ok((await messageOf(person, early)).deleted, 'its author’s early delete applies')
    t.is((await messageOf(person, other)).text, 'stays', 'someone else’s early delete does not')
    t.is(await counter(person.room, 'pending-deletes'), 0, 'nothing waits any more')
  }
})

test('should stay bounded under a flood of deletes for messages that never come', async (t) => {
  const [a, b] = await people(t, 2)
  const flood = []
  for (let i = 0; i < 300; i++) {
    flood.push(deleteRecord(b.room, b.identity, String(i).padStart(15, '0') + '-deadbeef'))
  }
  await b.room.base.append(flood)
  // the same ids again change nothing
  await b.room.base.append(flood.slice(0, 10))
  for (const person of [a, b]) {
    await until(async () => (await counter(person.room, 'pending-deletes')) === 256, 'the cap')
    await sleep(200)
    await person.room.base.update()
    const waiting = await person.room.base.view.find('@capy/pending-deletes', {}).toArray()
    t.is(waiting.length, 256, 'at most 256 wait, on every device')
  }
  // and deleting still works for everyone
  const id = await a.room.messages.addMessage('after the flood', { at: Date.now() })
  await until(async () => (await messageOf(b, id))?.text === 'after the flood', 'b reads it')
  await a.room.edits.deleteMessage(id)
  await until(async () => (await messageOf(b, id))?.deleted, 'the delete')
  t.pass('a real delete still applies')
})

test('should get a key from any member that has it, and wait out one that withholds it', async (t) => {
  const [a, b, c] = await people(t, 3, { link: false, box: false })
  const missing = []
  c.room.on('missing', (ids) => missing.push(...ids))
  const id = await a.room.messages.addMessage('for everyone', { at: Date.now() })
  for (const person of [b, c]) {
    await until(async () => (await messageOf(person, id))?.locked, 'the sealed message')
  }
  await until(() => missing.includes(id), 'c asks for its key')
  t.is((await messageOf(c, id)).text, '', 'nothing to read without its key')
  t.ok(c.room.messageKeys.missingKeys().includes(id))

  // B gets it from A; then A goes away
  t.alike(await b.room.messageKeys.addKeys(await a.room.messageKeys.keysFor([id])), [id])
  t.is((await messageOf(b, id)).text, 'for everyone')
  await a.close()

  // W withholds it (a modified app that answers nothing), and one sends a wrong key
  const withheld = [] // what W answers
  t.alike(await c.room.messageKeys.addKeys(withheld), [])
  t.alike(
    await c.room.messageKeys.addKeys([{ id, secret: newSecret() }]),
    [],
    'a wrong key is refused'
  )
  t.ok((await messageOf(c, id)).locked, 'still waiting')
  // then B answers
  const unlocked = new Promise((resolve) => c.room.once('unlocked', resolve))
  t.alike(
    await c.room.messageKeys.addKeys(
      await b.room.messageKeys.keysFor(c.room.messageKeys.missingKeys())
    ),
    [id]
  )
  t.alike(await unlocked, [id])
  t.is((await messageOf(c, id)).text, 'for everyone', 'from any member that has it')
  t.alike(c.room.messageKeys.missingKeys(), [])
  t.alike(
    await c.room.messageKeys.addKeys([{ id, secret: newSecret() }]),
    [],
    'and never over the one it has'
  )

  // A key that comes before its message is held a while, then used
  const later = await b.room.messages.addMessage('sent while c looks away', { at: Date.now() + 10 })
  const keys = await b.room.messageKeys.keysFor([later])
  const held = await c.room.messageKeys.addKeys([
    ...keys,
    ...keys,
    { id: later, secret: newSecret() }
  ])
  if (held.length === 0) {
    await until(async () => (await messageOf(c, later))?.text === 'sent while c looks away', 'it')
  }
  t.is((await messageOf(c, later)).text, 'sent while c looks away')

  // A flood of keys for messages that never come stays bounded
  const flood = []
  for (let i = 0; i < 400; i++) {
    flood.push({ id: String(i).padStart(15, '0') + '-deadbeef', secret: newSecret() })
  }
  for (let i = 0; i < 6; i++) flood.push({ id: flood[0].id, secret: newSecret() })
  await c.room.messageKeys.addKeys(flood)
  t.ok(c.room._early.size <= 256, c.room._early.size + ' held')
  t.ok(c.room._early.get(flood[399].id).length === 1)
  t.ok(c.room._early.get(flood[0].id) === undefined || c.room._early.get(flood[0].id).length <= 4)
  c.room.messageKeys.wantKeys([id, 'nothing-here'])
  t.ok(
    c.room.messageKeys.missingKeys().includes('nothing-here'),
    'what the view can’t read is asked for'
  )
})

test('should look through every message when many came at once', async (t) => {
  const [a, b] = await people(t, 2, { link: false, box: false })
  const ids = []
  for (let i = 0; i < 60; i++) ids.push(await a.room.messages.addMessage('m' + i, { at: 1000 + i }))
  await until(() => ids.every((id) => b.room.messageKeys.missingKeys().includes(id)), 'every key')
  t.pass('every one of the 60 is asked for')
  // and a device that opens with them looks through all of its messages
  await b.close()
  const again = await openRoom(t, b.swarm, { dir: b.dir, identity: b.identity, link: false })
  await again.room.messageKeys.settled()
  t.ok(
    ids.every((id) => again.room.messageKeys.missingKeys().includes(id)),
    'all 60 again, on open'
  )
})

test('should clear a deleted file’s blocks on every device, and remove a file here only', async (t) => {
  const [a, b] = await people(t, 2)
  const dir = await t.tmp()
  const filePath = path.join(dir, 'plan.txt')
  const bytes = 'the plan, in the clear '.repeat(5000)
  await fs.promises.writeFile(filePath, bytes)
  const draft = await a.room.clips.draftFor('send-1')
  t.is(await a.room.clips.draftFor('send-1'), draft, 'one core per send')
  const file = await draft.uploads.fromPath(filePath)
  await t.exception(
    a.room.clips.addFiles('', { at: 1, files: [file] }, 'other'),
    /Send the files again/
  )
  const wrong = { ...file, blob: { ...file.blob, key: idEnc.normalize(crypto.randomBytes(32)) } }
  await t.exception(
    a.room.clips.addFiles('', { at: 1, files: [wrong] }, 'send-1'),
    /Send the files again/
  )
  const id = await a.room.clips.addFiles('the plan', { at: Date.now(), files: [file] }, 'send-1')
  await t.exception(
    a.room.clips.addFiles('', { at: 1, files: [file] }, 'send-1'),
    /Send the files again/
  )

  await until(async () => (await messageOf(b, id))?.text === 'the plan', 'b reads it')
  const [shared] = await b.room.clips.getFiles(id)
  t.is(shared.blob.key, file.blob.key)
  const read = async () => {
    const core = b.room.media.get(shared.blob.key).core
    return b4a.toString(await new Hyperblobs(core).get(shared.blob))
  }
  t.is(await read(), bytes, 'B reads the file with its message’s secret')
  const before = await b.room.space.fileSpace(id)
  t.ok(before.blocks > 0 && before.blocks === before.length, 'all of it is here')
  t.ok(b.room.clips.hasBlobs(shared.blob.key), 'the blob server may serve it')
  t.is(b.room.clips.blobKeyOf(shared.blob.key).byteLength, 32)
  t.absent(b.room.clips.blobKeyOf(shared.blob.key).equals(b.room.base.encryptionKey))

  // Remove from this device: here only, and back from A when it's read again
  t.ok((await b.room.space.removeLocal(id)) > 0)
  t.is((await b.room.space.fileSpace(id)).blocks, 0, 'gone from B')
  t.ok((await a.room.space.fileSpace(id)).blocks > 0, 'A still has it')
  t.is(await read(), bytes, 'and it comes back from a peer')
  t.ok((await b.room.space.fileSpace(id)).blocks > 0)

  await a.room.edits.deleteMessage(id)
  for (const person of [a, b]) {
    await until(async () => (await messageOf(person, id))?.deleted, 'the delete')
    await person.room.messageKeys.settled()
    t.is((await person.room.space.fileSpace(id)).blocks, 0, 'its blocks are cleared')
    t.is(await person.room.clips.getFiles(id), null)
    t.absent(person.room.media.has(file.blob.key), 'its core is closed')
    t.alike(filesHaving(person.dir, b4a.from('the plan, in the clear')), [])
  }
  await t.exception(b.room.space.removeLocal(id), /Message not found/)
  await t.exception(b.room.space.fileSpace('nope'), /Message not found/)
  const text = await a.room.messages.addMessage('no files', { at: Date.now() })
  await t.exception(a.room.space.removeLocal(text), /no files/)
  t.alike(await a.room.space.fileSpace(text), { blocks: 0, length: 0 })
  t.exception(() => a.room.clips.uploadOf('ab'.repeat(16)), /No file is being sent/)
  for (let i = 0; i < 32; i++) await a.room.clips.draftFor('many-' + i)
  await t.exception(a.room.clips.draftFor('one-too-many'), /Too many sends/)
})

test('should keep a core of files for the first message that names it', async (t) => {
  const [a, b] = await people(t, 2)
  const draft = await a.room.clips.draftFor('send')
  const filePath = path.join(await t.tmp(), 'a.txt')
  await fs.promises.writeFile(filePath, 'mine')
  const file = await draft.uploads.fromPath(filePath)
  const id = await a.room.clips.addFiles('', { at: Date.now(), files: [file] }, 'send')
  await until(async () => (await messageOf(b, id))?.info.files, 'b reads it')
  // B's modified app claims A's core for a message of its own
  const secret = newSecret()
  const claim = '000000000000009-cafebabe'
  const info = { at: 9, media: file.blob.key }
  const box = b4a.from(
    seal({ text: 'mine now', files: [file] }, secret, b.room.messageKeys._aad(claim))
  )
  const proof = b.identity.sign(signable.sealed(b.room.hex, claim, info, box))
  await b.room.base.append(
    Dispatch.encode('@capy/add-message', { id: claim, text: '', info, proof, box })
  )
  // and one names a core that isn't a key
  const odd = '000000000000010-cafebabe'
  const oddInfo = { at: 10, media: 'not a key' }
  const oddBox = seal({ text: 'odd' }, secret, b.room.messageKeys._aad(odd))
  await b.room.base.append(
    Dispatch.encode('@capy/add-message', {
      id: odd,
      text: '',
      info: oddInfo,
      proof: b.identity.sign(signable.sealed(b.room.hex, odd, oddInfo, oddBox)),
      box: oddBox
    })
  )
  await b.room.messageKeys.addKeys([
    { id: claim, secret },
    { id: odd, secret }
  ])
  await until(async () => (await messageOf(a, odd)) !== null, 'a sees both')
  await a.room.messageKeys.addKeys([
    { id: claim, secret },
    { id: odd, secret }
  ])
  const taken = await messageOf(a, claim)
  t.is(taken.info.media, undefined, 'the core stays A’s message’s')
  t.is(a.room.messages.verifyMessage(taken), null, 'and the claim no longer checks out')
  t.alike(
    (await a.room.clips.getFiles(claim)).map((f) => f.blob),
    [null],
    'its files lead nowhere'
  )
  t.is((await a.room.clips.getFiles(id))[0].blob.key, file.blob.key, 'A’s files are as they were')
  t.alike(await a.room.clips.getClip(claim), { fragments: [], done: false, meta: null })
})

test('should hide a message from before 9.2 and clear its files, though its text stays in the log', async (t) => {
  const [a, b] = await people(t, 2)
  // An older app's file: in the room's shared core, its record in the clear
  const blob = await a.room.blobs.put(b4a.from('an old file '.repeat(2000)))
  const ref = { key: idEnc.normalize(a.room.blobs.core.key), ...blob, encrypted: true }
  const file = { name: 'old.txt', type: 'text/plain', size: blob.byteLength, blob: ref }
  const old = '000000000000002-0123abcd'
  await a.room.base.append(
    plainRecord(a.room, a.identity, old, 'old words', { at: 2, files: [file] })
  )
  // and an older clip, its piece in the same core
  const clip = '000000000000003-0123abcd'
  const piece = await a.room.blobs.put(b4a.from('an old clip'))
  await a.room.base.append([
    plainRecord(a.room, a.identity, clip, 'Video message', { at: 3, clip: true }),
    Dispatch.encode('@capy/add-video', {
      id: clip + '/000000',
      blob: { key: ref.key, ...piece, encrypted: true },
      info: { clip, fragIdx: 0 }
    })
  ])
  await until(async () => (await messageOf(b, clip))?.text === 'Video message', 'b reads them')
  const [shared] = await b.room.clips.getFiles(old)
  await new Hyperblobs(b.room.blobCores.get(shared.blob.key)).get(shared.blob)
  t.ok((await b.room.space.fileSpace(old)).blocks > 0)
  const fragments = (await b.room.clips.getClip(clip)).fragments
  await new Hyperblobs(b.room.blobCores.get(ref.key)).get(fragments[0].blob)
  t.ok((await b.room.space.fileSpace(clip)).blocks > 0)

  await a.room.edits.deleteMessage(old)
  await a.room.edits.deleteMessage(clip)
  for (const person of [a, b]) {
    await until(async () => (await messageOf(person, clip))?.deleted, 'the deletes')
    await person.room.messageKeys.settled()
    const message = await messageOf(person, old)
    t.ok(message.deleted, 'hidden for everyone')
    t.is(message.text, '', 'and gone from the view')
    t.is((await person.room.space.fileSpace(old)).blocks, 0, 'its file’s blocks are cleared')
    t.is((await person.room.space.fileSpace(clip)).blocks, 0, 'and its clip’s')
    t.alike(await person.room.clips.getClip(clip), { fragments: [], done: true, meta: null })
  }
  // An older message had no key of its own: its words stay in its author's log
  let found = false
  for (let i = 0; i < a.room.base.local.length; i++) {
    const block = await a.room.base.local.get(i, { valueEncoding: 'binary' })
    if (b4a.includes(block, b4a.from('old words'))) found = true
  }
  t.ok(found, 'not shredded: the log still has it, readable with the room’s key')
})

test('should stay deleted after a restart, and finish shredding what a crash left', async (t) => {
  const [a, b] = await people(t, 2)
  const id = await a.room.messages.addMessage('gone for good', { at: Date.now() })
  await until(async () => (await messageOf(b, id))?.text === 'gone for good', 'b reads it')
  const secret = b4a.from(b.keys.get(id))
  await a.room.edits.deleteMessage(id)
  await until(async () => (await messageOf(b, id))?.deleted, 'the delete')
  await b.room.messageKeys.settled()
  await b.close()

  // A crash left its key in the file, as if B had stopped between the delete and the shred
  const file = b.dir + '-keys.json'
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  saved.keys[id] = b4a.toString(secret, 'hex')
  saved.shredded = []
  fs.writeFileSync(file, JSON.stringify(saved))

  const again = await openRoom(t, b.swarm, { dir: b.dir, identity: b.identity })
  await again.room.messageKeys.settled()
  t.ok((await messageOf(again, id)).deleted, 'still deleted')
  t.absent(again.keys.has(id), 'the key the crash left is dropped when it opens')
  t.absent(fs.readFileSync(file, 'utf8').includes(b4a.toString(secret, 'hex')))
  // and a room that is closing acts on nothing more
  const closing = again.room.close()
  await again.room.messageKeys.settled()
  await closing
})
