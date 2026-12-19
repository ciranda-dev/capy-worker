const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Room = require('../workers/lib/room')
const { KeyStore, seal, open, newSecret, editKeyId, mediaKeyOf } = require('../workers/lib/shred')
const { COUNT } = require('../workers/lib/limits')
const { createSwarms, newIdentity, until, filesHaving, counter } = require('./helpers')
const {
  openRoom,
  people,
  textOf,
  newSwarm,
  keysFile,
  editRecord,
  sealedEdit,
  sealedMessage,
  editBlock
} = require('./helpers/edit')

// The files' key (the plan's hard part): a message with files keeps their key through an edit,
// never its first secret, so its first text goes and its files stay
test('should keep only a photo’s key through an edit, never its first secret', async (t) => {
  t.timeout(120000)
  const all = await people(t, 2)
  const [a, b] = all
  const filePath = path.join(await t.tmp(), 'photo.jpg')
  const bytes = 'a photo of the whiteboard '.repeat(2000)
  await fs.promises.writeFile(filePath, bytes)
  const draft = await a.room.clips.draftFor('send')
  const file = await draft.uploads.fromPath(filePath)
  const id = await a.room.clips.addFiles(
    'the whiteboard',
    { at: Date.now(), files: [file] },
    'send'
  )
  await until(async () => (await textOf(b, id)) === 'the whiteboard', 'b reads it')
  await until(() => b.keys.has(id), 'b keeps its secret')
  const first = b4a.from(a.keys.get(id))
  const media = mediaKeyOf(first)

  const edited = await a.room.edits.editMessage(id, 'the whiteboard, after the call')
  for (const person of [a, b]) {
    await until(async () => (await textOf(person, id)) === 'the whiteboard, after the call')
    await person.room.messageKeys.settled()
    t.absent(person.keys.has(id), 'the first secret goes')
    t.alike(person.keys.getMedia(id), media, 'and only its files’ key stays')
    await until(() => keysFile(person).media?.[id] === b4a.toString(media, 'hex'), 'on disk')
    t.absent(fs.readFileSync(person.dir + '-keys.json', 'utf8').includes(first.toString('hex')))
    t.alike(filesHaving(person.dir, first), [], 'its first secret is in no file')
    const [shared] = await person.room.clips.getFiles(id)
    t.is(shared.blob.key, file.blob.key, 'its file is still the first one')
    t.ok(person.room.clips.hasBlobs(file.blob.key))
    t.alike(person.room.clips.blobKeyOf(file.blob.key), media, 'and opens with that key')
    const core = person.room.media.get(file.blob.key).core
    t.is(b4a.toString(await new (require('hyperblobs'))(core).get(shared.blob)), bytes)
  }
  // free it up on B and download it again, edited
  t.ok((await b.room.space.removeLocal(id)) > 0)
  t.alike((await b.room.clips.getFiles(id))[0].blob, null, 'freed up here')
  t.ok((await b.room.space.restoreLocal(id)).blocks > 0, 'and back from A')

  // a device that never had the first secret opens the files with the key the edit's box says
  const swarm = newSwarm(t, all.swarms.bootstrap)
  const c = await openRoom(t, swarm, { invite: all.invite, identity: await newIdentity() })
  await until(async () => (await textOf(c, id)) === 'the whiteboard, after the call', 'c reads it')
  await c.room.messageKeys.settled()
  t.absent(c.keys.has(id))
  t.alike(c.keys.getMedia(id), media)
  t.alike(await a.room.messageKeys.keysFor([id]), [], 'nobody gives the first secret out')
  // and one that gets it from an app before 1.0.21 keeps only its files' key from it
  c.keys.media.delete(id)
  t.alike(await c.room.messageKeys.addKeys([{ id, secret: first }]), [id], 'its files open')
  t.absent(c.keys.has(id))
  t.alike(c.keys.getMedia(id), media)
  t.alike(await c.room.messageKeys.addKeys([{ id, secret: first }]), [], 'once')

  // a second edit keeps the same files and key; a delete takes the key with it
  await a.room.edits.editMessage(id, 'the whiteboard, v3')
  await until(async () => (await textOf(c, id)) === 'the whiteboard, v3')
  t.is((await c.room.clips.getFiles(id))[0].blob.key, file.blob.key)
  t.is(edited.n, 1)
  await a.room.edits.deleteMessage(id)
  for (const person of [a, b, c]) {
    await until(async () => (await person.room.getMessage(id)).deleted, 'deleted')
    await person.room.messageKeys.settled()
    t.absent(person.keys.hasMedia(id), 'its files’ key is dropped')
    t.alike(filesHaving(person.dir, b4a.from(b4a.toString(media, 'hex'))), [], 'in no file')
    t.is(await person.room.clips.getFiles(id), null)
  }
})

test('should open an edit through the key box, with no presence between them', async (t) => {
  const [a, b] = await people(t, 2, { link: false })
  const prekeyOf = (person) => ({ writer: person.room.base.local.key })
  for (const [one, other] of [
    [a, b],
    [b, a]
  ]) {
    await until(() => one.room.base.view.get('@capy/prekeys', prekeyOf(other)), 'its prekey')
  }
  const id = await a.room.messages.addMessage('first', { at: Date.now() })
  await until(async () => (await textOf(b, id)) === 'first', 'b opens it from the key box')
  const freed = []
  b.room.onfreed = (bytes) => freed.push(bytes)
  await a.room.edits.editMessage(id, 'second')
  await until(async () => (await textOf(b, id)) === 'second', 'and its edit too')
  await b.room.messageKeys.settled()
  const edit = await b.room.base.view.get('@capy/edits', { id })
  t.ok(edit.wrapped >= 0, 'its secret was wrapped to B')
  await until(() => !keysFile(b).keys[id], 'its first secret leaves the file')
  t.alike(Object.keys(keysFile(b).keys), [editKeyId(edit)])
  // B's copy of the first message's secret is cleared, and its bytes go to the disk (reclaim.js)
  const { info } = await b.room.base.view.get('@capy/messages', { id })
  const prekey = await b.room.base.view.get('@capy/prekeys', prekeyOf(a))
  const core = b.room.store.get({ key: prekey.core, encryption: b.room.base.encryptionKey })
  await core.ready()
  t.absent(await core.has(info.wrapped), 'the block of its copies is gone from B')
  await core.close()
  t.ok(freed.length > 0 && freed.every((bytes) => bytes > 0), 'and the disk is asked for it back')
})

test('should edit a big file’s caption, and transfer it with its files’ key', async (t) => {
  const { BigFiles } = require('../workers/lib/bigfiles')
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const store = new Corestore(path.join(dir, 'app'))
  const bigStore = new Corestore(path.join(dir, 'big'))
  const big = new BigFiles(bigStore, { dir })
  const identity = await newIdentity()
  const room = new Room(store, swarm, { identity, keys: new KeyStore(), big })
  t.teardown(async () => {
    await room.close()
    await store.close()
    await bigStore.close()
  })
  await room.ready()
  const filePath = path.join(dir, 'video.mov')
  await fs.promises.writeFile(filePath, crypto.randomBytes(9000))
  const draft = await room.clips.draftFor('big', { big: true })
  const file = await draft.uploads.fromPath(filePath)
  const id = await room.clips.addFiles('the demo', { at: Date.now(), files: [file] }, 'big')
  const before = await room.clips.bigFile(id)
  await room.edits.editMessage(id, 'the demo, cut')
  await room.messageKeys.settled()
  const message = await room.getMessage(id)
  t.is(message.text, 'the demo, cut')
  t.is(message.info.files[0].blob.key, file.blob.key)
  const after = await room.clips.bigFile(id)
  t.alike(after.encryption, before.encryption, 'it still opens')
  t.absent(room.keys.has(id))
  room.keys.media.delete(id) // and with no key of its files here, nothing to transfer
  t.is(await room.clips.bigFile(id), null)
})

test('should count edits for each message and each person', async (t) => {
  const limits = require('../workers/lib/limits')
  const [a] = await people(t, 1)
  const id = await a.room.messages.addMessage('v0', { at: Date.now() })
  for (let n = 1; n <= COUNT.editsPerMessage; n++) await a.room.edits.editMessage(id, 'v' + n)
  t.is(await textOf(a, id), 'v' + COUNT.editsPerMessage)
  await t.exception(a.room.edits.editMessage(id, 'one more'), /up to 10 times/)
  // a modified app that edits its last number over and over stops at EDIT_CHANGES
  const blocks = []
  for (let i = 1; i <= COUNT.editsPerMessage + 5; i++) {
    const at = Date.now() + 60000 + i
    blocks.push(
      editBlock(sealedEdit(a.room, a.identity, id, COUNT.editsPerMessage, 'x', { at }).record)
    )
  }
  await a.room.base.append(blocks)
  await a.room.base.update()
  t.is(await counter(a.room, 'edits/' + id), 2 * COUNT.editsPerMessage)
  // and a person's edits in the room are bounded too
  const was = limits.PER_PERSON.edits
  limits.PER_PERSON.edits = (await counter(a.room, 'person/edits/' + a.identity.hex)) + 1
  t.teardown(() => {
    limits.PER_PERSON.edits = was
  })
  const other = await a.room.messages.addMessage('w0', { at: Date.now() })
  await a.room.edits.editMessage(other, 'w1')
  await a.room.edits.editMessage(other, 'w2')
  t.is(await textOf(a, other), 'w1', 'past PER_PERSON.edits, none counts')
})

test('should keep pins, threads, reactions and receipts on an edited message', async (t) => {
  const [a, b] = await people(t, 2)
  const id = await a.room.messages.addMessage('pin me', { at: Date.now() })
  await until(async () => (await textOf(b, id)) === 'pin me')
  await b.room.messages.setPin(id, true)
  await b.room.messages.setReaction(id, '👍', true)
  const reply = await b.room.messages.addMessage('in the thread', {
    at: Date.now(),
    thread: id,
    reply: id
  })
  await b.room.people.setReceipt(reply)
  await a.room.edits.editMessage(id, 'pinned, edited')
  await until(async () => (await textOf(b, id)) === 'pinned, edited')
  await until(async () => (await a.room.messages.getPins()).length === 1)
  t.is((await a.room.messages.getPins())[0].id, id, 'still pinned')
  await until(async () => (await a.room.messages.getReactions()).length === 1)
  t.is((await a.room.messages.getReactions())[0].id, id, 'still with its reaction')
  await until(async () => (await textOf(a, reply)) === 'in the thread')
  t.is((await a.room.getMessage(reply)).info.thread, id, 'its thread is its id')
  await until(async () => (await a.room.people.getReceipt(b.identity.key))?.until === reply)
  t.pass('and receipts are by id too')
})

test('should keep an edit’s secret and an edited message’s files key in the keys file', async (t) => {
  const file = path.join(await t.tmp(), 'keys.json')
  const keys = new KeyStore(file)
  await keys.load()
  const id = '001760000000000-0a0b0c0d'
  const other = '001760000000001-0a0b0c0d'
  const first = newSecret()
  const box = (text) => b4a.from(text)
  const k1 = editKeyId({ id, n: 1, at: 1, box: box('one') })
  const k2 = editKeyId({ id, n: 2, at: 2, box: box('two') })
  const k3 = editKeyId({ id, n: 3, at: 3, box: box('three') })
  const tie = editKeyId({ id, n: 2, at: 2, box: box('tie') })
  const elsewhere = editKeyId({ id: other, n: 1, at: 1, box: box('x') })
  for (const keyId of [id, k1, k2, k3, tie, elsewhere]) t.ok(await keys.set(keyId, newSecret()))
  const media = mediaKeyOf(first)
  await keys.retire(id, k2, { media })
  t.absent(keys.has(id), 'its first secret goes')
  t.absent(keys.has(k1), 'an older edit’s')
  t.absent(keys.has(tie), 'and one made at the same moment that lost')
  t.ok(keys.has(k2), 'the one that counts stays')
  t.ok(keys.has(k3), 'and a later one on its way')
  t.ok(keys.has(elsewhere), 'another message’s edit is another’s')
  t.alike(keys.getMedia(id), media)
  t.is(keys.retiredFor(id), k2)
  t.is(keys.retiredFor(other), null)
  t.is(await keys.set(id, first), false, 'its first secret never comes back')
  t.is(await keys.setMedia(id, newSecret()), false, 'the first files key stays')
  t.is(await keys.setMedia(other, b4a.alloc(3)), false, 'and a key is 32 bytes')
  await keys.retire(id, k2) // again: nothing changes, nothing is written
  await keys.retire(id, k3, { media: newSecret() })
  t.alike(keys.getMedia(id), media, 'the files key a retire gave first stays')

  // a restart reads it back as it was
  await keys.close()
  const again = new KeyStore(file)
  await again.load()
  t.alike(again.ids().sort(), [k3, elsewhere].sort())
  t.alike(again.getMedia(id), media)
  t.is(again.retiredFor(id), k3)
  // and what a modified file says that isn't one is left out
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  saved.media.nope = 'ab'
  saved.media[other] = 'not hex'
  saved.retired.nope = k3
  saved.retired[other] = k3 // another message's edit
  fs.writeFileSync(file, JSON.stringify(saved))
  const odd = new KeyStore(file)
  await odd.load()
  t.alike([...odd.media.keys()], [id])
  t.alike([...odd.retired.keys()], [id])

  // a delete drops all of it, and refuses an edit's secret that comes later
  await again.drop([id], { done: true })
  t.alike(again.ids(), [elsewhere])
  t.absent(again.hasMedia(id))
  t.absent(again.isRetired(id), 'shredded says more')
  t.is(await again.set(k3, newSecret()), false)
  t.is(await again.setMedia(id, newSecret()), false)
  await again.drop([elsewhere])
  t.alike(again.ids(), [])
  await again.close()
})

test('should ask for an edited message’s key by its edit, and give out only the newest', async (t) => {
  const [a, b] = await people(t, 2, { link: false, box: false })
  const id = await a.room.messages.addMessage('one', { at: Date.now() })
  await until(async () => (await b.room.getMessage(id))?.locked, 'b has it, locked')
  await b.room.messageKeys.addKeys(await a.room.messageKeys.keysFor([id]))
  await a.room.edits.editMessage(id, 'two')
  await until(async () => (await b.room.getMessage(id))?.edited, 'b has the edit')
  await b.room.messageKeys.settled()
  const message = await b.room.getMessage(id)
  const edit = await a.room.base.view.get('@capy/edits', { id })
  const keyId = editKeyId(edit)
  t.ok(message.locked, 'its edit’s key isn’t here: locked, whatever B had of the first text')
  t.is(message.text, '')
  t.is(message.keyId, keyId, 'and it says which key it waits for')
  t.alike(b.room.messageKeys.missingKeys(), [keyId], 'which it asks for')
  t.alike(await b.room.messages.keyIdsOf([id, 'other']), [keyId, 'other'])
  t.alike(await a.room.messages.keyIdsOf([id]), [keyId])
  // an older edit's key, or one for an edit that isn't here yet, opens nothing
  const old = sealedEdit(a.room, a.identity, id, 1, 'one again', { at: 1 })
  t.alike(await b.room.messageKeys.addKeys([{ id: old.keyId, secret: old.secret }]), [])
  const ahead = sealedEdit(a.room, a.identity, id, 5, 'later', { at: Date.now() + 1000 })
  t.alike(await b.room.messageKeys.addKeys([{ id: ahead.keyId, secret: ahead.secret }]), [], 'held')
  t.ok(b.room._early.has(ahead.keyId))
  t.alike(
    await b.room.messageKeys.addKeys([{ id: keyId, secret: newSecret() }]),
    [],
    'nor a wrong one'
  )
  t.alike(await a.room.messageKeys.keysFor([old.keyId]), [], 'only the newest is given out')
  const found = await a.room.messageKeys.keysFor([keyId])
  t.alike(await b.room.messageKeys.addKeys(found), [id, keyId], 'unlocked: the message and its key')
  t.is(await textOf(b, id), 'two')
  t.alike(b.room.messageKeys.missingKeys(), [])
  // the edit that was ahead lands: its key was held
  await a.room.base.append(editBlock(ahead.record))
  await until(async () => (await textOf(b, id)) === 'later', 'b opens it at once')
})

test('should read only an edit’s box that keeps to what a message holds', async (t) => {
  const [a] = await people(t, 1)
  const read = async (content, { n = 1 } = {}) => {
    const id = await a.room.messages.addMessage('first ' + n, { at: Date.now() })
    const secret = newSecret()
    const box = seal(content, secret, `capy/edit\n${a.room.hex}\n${id}\n${n}`)
    const record = editRecord(a.room, a.identity, { id, n, at: Date.now(), box })
    await a.room.base.append(editBlock(record))
    await a.room.base.update()
    await a.room.messageKeys.addKeys([{ id: editKeyId(record), secret }])
    await a.room.messageKeys.settled()
    return a.room.getMessage(id)
  }
  // a text longer than a message can be: nothing of it shows, and it says it was edited
  const long = await read({ text: 'x'.repeat(5000) })
  t.is(long.refused, 'long')
  t.is(long.text, '')
  t.ok(long.edited)
  // mentions that don't keep to the text are dropped, the text kept
  const odd = await read({ text: 'hi @ana', mentions: [{ key: 'nope', start: 3, end: 7 }] })
  t.is(odd.text, 'hi @ana')
  t.alike(odd.extras, {})
  // its link's card, read as a message's is
  const link = 'https://example.com/capybaras'
  const preview = { url: link, title: 'All about capybaras' }
  const card = await read({ text: 'look: ' + link, preview })
  t.alike(card.preview, preview)
  const typed = await a.room.messages.addMessage('look', { at: Date.now() })
  await a.room.edits.editMessage(typed, 'look: ' + link, { preview })
  t.alike((await a.room.getMessage(typed)).preview, preview, 'as its author sealed it')
  // a box that isn't a message's opens to nothing
  const none = await read({ nope: true })
  t.ok(none.locked)
  // and the secret of a box the device can't open (a file someone changed) reads as none
  const id = await a.room.messages.addMessage('planted', { at: Date.now() })
  const real = await a.room.edits.editMessage(id, 'planted, edited')
  const keyId = editKeyId(await a.room.base.view.get('@capy/edits', { id }))
  a.room.keys.keys.set(keyId, newSecret())
  a.room._opened.delete(keyId)
  t.ok((await a.room.getMessage(id)).locked)
  a.room.keys.retired.delete(id)
  await a.room.messageKeys._editsNew(false) // with that key here, it asks nothing and keeps nothing more
  t.is(real.n, 1)
  // a report of a message this device doesn't have says only who and why
  t.alike(await a.room.people._snapshotOf('000000000000001-00000000'), {})
  // and the boxes this device opened stay a bounded few
  a.room._opened.clear()
  for (let i = 0; i < 1000; i++) a.room._opened.set('fake-' + i, { text: '' })
  const more = await a.room.messages.addMessage('one more', { at: Date.now() })
  await a.room.edits.editMessage(more, 'one more, edited')
  t.is((await a.room.getMessage(more)).text, 'one more, edited')
  t.absent(a.room._opened.has('fake-0'), 'the oldest went')
})

test('should edit a message with files whose box names none, and one whose key went', async (t) => {
  const idEnc = require('hypercore-id-encoding')
  const [a] = await people(t, 1)
  const core = idEnc.normalize(crypto.randomBytes(32))
  const made = sealedMessage(a.room, a.identity, 'a photo', { info: { at: 1, media: core } })
  await a.room.base.append(made.block)
  await a.room.base.update()
  await a.room.messageKeys.addKeys([{ id: made.id, secret: made.secret }])
  await a.room.edits.editMessage(made.id, 'a photo, edited')
  await a.room.messageKeys.settled()
  const edit = await a.room.base.view.get('@capy/edits', { id: made.id })
  const content = open(
    edit.box,
    a.keys.get(editKeyId(edit)),
    a.room.messageKeys._editAad(made.id, 1)
  )
  t.alike(content.files, [], 'its box had none, nor has its edit')
  t.is(content.media, b4a.toString(mediaKeyOf(made.secret), 'hex'), 'and its files’ key')
  // its files' key gone (a modified file), an edit has none to say
  a.keys.media.delete(made.id)
  await a.room.edits.editMessage(made.id, 'edited again')
  const again = await a.room.base.view.get('@capy/edits', { id: made.id })
  const said = open(
    again.box,
    a.keys.get(editKeyId(again)),
    a.room.messageKeys._editAad(made.id, 2)
  )
  t.absent(said.media)
  // a box that says a key that isn't one: none is kept
  await a.room.messageKeys._keepFilesKey(
    await a.room.base.view.get('@capy/messages', { id: made.id }),
    {
      media: 'nope'
    }
  )
  t.absent(a.keys.hasMedia(made.id))
})

test('should keep nothing of an edit that never went', async (t) => {
  const [a] = await people(t, 1)
  const id = await a.room.messages.addMessage('first', { at: Date.now() })
  const append = a.room._append
  a.room._append = () => Promise.reject(new Error('The room’s owner removed you from this room'))
  await t.exception(a.room.edits.editMessage(id, 'never'), /removed you/)
  a.room._append = append
  t.alike(Object.keys(a.keys.keys), [], 'its secret isn’t kept')
  t.ok(a.keys.has(id))
  t.is(await textOf(a, id), 'first')
})

test('should read an older keys file, and an edit key’s id only as one', async (t) => {
  const { editKeyOf } = require('../workers/lib/shred')
  t.is(editKeyOf(7), null)
  t.is(editKeyOf('001760000000000-0a0b0c0d'), null, 'a message’s id is no edit’s')
  const id = '001760000000000-0a0b0c0d'
  const keyId = editKeyId({ id, n: 3, at: 5, box: b4a.from('x') })
  t.alike(editKeyOf(keyId), { at: 5, id, n: 3 })
  const file = path.join(await t.tmp(), 'keys.json')
  const secret = b4a.toString(newSecret(), 'hex')
  fs.writeFileSync(file, JSON.stringify({ v: 1, keys: { [id]: secret }, shredded: [] }))
  const old = new KeyStore(file)
  await old.load()
  t.ok(old.has(id), 'a file from before 1.0.21: its keys')
  t.is(old.media.size, 0)
  t.is(old.retired.size, 0)
  fs.writeFileSync(file, JSON.stringify({ v: 1, keys: {}, retired: { [id]: 'not-a-key' } }))
  const odd = new KeyStore(file)
  await odd.load()
  t.is(odd.retired.size, 0, 'a retired entry that names no edit is left out')
})
