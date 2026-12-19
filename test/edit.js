// Editing a sent message: a signed record checked in apply, only from the message's own
// signer, whose new text is sealed with a secret of its own; every honest device drops the first
// secret (a message with files keeps only their key), so the first text goes from it as a delete's
// does. Peers here may run a modified app: they append what an honest one never would
const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const crypto = require('hypercore-crypto')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { seal, open, newSecret, editKeyId } = require('../workers/lib/shred')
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

async function goAway(person) {
  await person.close()
  await person.swarm.destroy()
}

test('should edit a message for everyone as its author, and drop its first secret on every device', async (t) => {
  const [a, b] = await people(t, 2)
  const id = await a.room.messages.addMessage('the budget is 42', { at: Date.now() })
  await until(async () => (await textOf(b, id)) === 'the budget is 42', 'b reads it')
  const first = b4a.from(a.keys.get(id))
  const firstHex = b4a.toString(first, 'hex')
  await until(() => b.keys.has(id), 'b keeps its first secret')

  const edited = await a.room.edits.editMessage(id, 'the budget is 43')
  t.is(edited.n, 1)
  for (const person of [a, b]) {
    await until(async () => (await textOf(person, id)) === 'the budget is 43', 'the new text')
    await person.room.messageKeys.settled()
    const message = await person.room.getMessage(id)
    t.alike(message.edited, { at: edited.at, n: 1 })
    t.absent(person.keys.has(id), 'the first secret is dropped')
    t.ok(person.keys.isRetired(id))
    t.alike(await person.room.messageKeys.keysFor([id]), [], 'and nobody gets it from here')
    await until(() => !fs.readFileSync(person.dir + '-keys.json', 'utf8').includes(firstHex))
    t.alike(filesHaving(person.dir, b4a.from(firstHex)), [], 'the first secret is in no file')
    t.alike(filesHaving(person.dir, first), [], 'not even as bytes')
    t.alike(filesHaving(person.dir, b4a.from('the budget is 42')), [], 'nor its text, ever')
    t.alike(filesHaving(person.dir, b4a.from('the budget is 43')), [], 'nor the new one')
  }
  // the first box is still in the view, and noise without its secret
  const record = await b.room.base.view.get('@capy/messages', { id })
  t.is(
    open(record.box, first, b.room.messageKeys._aad(id)).text,
    'the budget is 42',
    'only the dropped key'
  )
  // a late copy of the first secret never brings the first text back
  t.alike(await b.room.messageKeys.addKeys([{ id, secret: first }]), [], 'refused')
  t.absent(b.keys.has(id))
  t.is(await textOf(b, id), 'the budget is 43')
  t.is(await counter(b.room, 'edited'), 1)
})

test('should take an edit only from the message’s own signer, of a message that has text', async (t) => {
  const [a, b] = await people(t, 2)
  const id = await a.room.messages.addMessage('from a', { at: Date.now() })
  await until(async () => (await textOf(b, id)) === 'from a', 'b reads it')
  await t.exception(b.room.edits.editMessage(id, 'mine now'), /Only its author can edit a message/)
  await t.exception(b.room.edits.editMessage('000000000000001-00000000', 'x'), /Message not found/)
  // what B's modified app writes for A's message counts for nothing, the owner's neither
  const forged = sealedEdit(b.room, b.identity, id, 1, 'b wrote this')
  await b.room.base.append(editBlock(forged.record))
  await b.room.messageKeys.addKeys([{ id: forged.keyId, secret: forged.secret }])
  await b.room.base.update()
  t.is(await textOf(b, id), 'from a', 'not B’s to edit')
  const owners = await b.room.messages.addMessage('from b', { at: Date.now() })
  await until(async () => (await textOf(a, owners)) === 'from b', 'a reads it')
  await t.exception(a.room.edits.editMessage(owners, 'the owner’s words'), /Only its author/)

  // a voice or video message has no text to edit, nor does a line only apply writes
  const clip = await a.room.clips.addClip({ at: Date.now(), kind: 'voice' })
  await a.room.clips.endClip(clip, { duration: 1000, waveform: [1] })
  await t.exception(
    a.room.edits.editMessage(clip, 'a voice message'),
    /This message can’t be edited/
  )
  const voiced = sealedEdit(a.room, a.identity, clip, 1, 'a transcript')
  await a.room.base.append(editBlock(voiced.record))
  await a.room.base.update()
  t.absent(await a.room.base.view.get('@capy/edits', { id: clip }), 'apply takes none')
  await b.room.people.leave()
  await until(
    async () => (await a.room.messages.getMessages()).some((m) => m.info.left),
    'the line'
  )
  const line = (await a.room.messages.getMessages()).find((m) => m.info.left)
  await t.exception(a.room.edits.editMessage(line.id, 'came back'), /Only its author/)

  // nor a poll in the room (its signed info says `poll`): its question can't change under its votes
  const pollId = await a.room.votes.addPoll({ question: 'Lunch at noon?', options: ['Yes', 'No'] })
  const asked = await textOf(a, pollId)
  t.ok(asked.includes('Lunch at noon?'))
  await t.exception(a.room.edits.editMessage(pollId, 'Dinner?'), /This message can’t be edited/)
  const repoll = sealedEdit(a.room, a.identity, pollId, 1, 'Dinner?')
  await a.room.base.append(editBlock(repoll.record))
  await a.room.base.update()
  t.absent(await a.room.base.view.get('@capy/edits', { id: pollId }), 'apply takes none')
  t.is(await textOf(a, pollId), asked)

  // a message from before 9.2 (its text in the clear) or that nobody signed can't be
  // edited: its text is in the log for good
  const plainId = '00' + String(Date.now()) + '-0a0b0c0d'
  const proof = a.identity.sign(signable.message(a.room.hex, plainId, 'in the clear'))
  const plain = { id: plainId, text: 'in the clear', info: { at: 1 }, proof }
  await a.room.base.append(Dispatch.encode('@capy/add-message', plain))
  await a.room.base.update()
  await t.exception(a.room.edits.editMessage(plainId, 'sealed now'), /This message can’t be edited/)
  const clearEdit = sealedEdit(a.room, a.identity, plainId, 1, 'sealed now')
  await a.room.base.append(editBlock(clearEdit.record))
  const unsignedId = '00' + String(Date.now() + 1) + '-0a0b0c0e'
  const unsigned = { id: unsignedId, text: 'nobody', info: { at: 1 }, proof: null }
  await a.room.base.append(Dispatch.encode('@capy/add-message', unsigned))
  await a.room.base.update()
  await t.exception(a.room.edits.editMessage(unsignedId, 'someone'), /Only its author/)
  const anon = sealedEdit(a.room, a.identity, unsignedId, 1, 'someone')
  await a.room.base.append(editBlock(anon.record))
  await a.room.base.update()
  t.is(await textOf(a, plainId), 'in the clear')
  t.is(await textOf(a, unsignedId), 'nobody')
  t.is(await counter(a.room, 'edited'), 0)

  // one whose text this device can't read yet is edited once it can; nor one too long
  const locked = sealedMessage(a.room, a.identity, 'sealed elsewhere')
  await a.room.base.append(locked.block)
  await a.room.base.update()
  await t.exception(a.room.edits.editMessage(locked.id, 'x'), /until its key is here/)
  const long = sealedMessage(a.room, a.identity, 'x'.repeat(COUNT.editsPerMessage * 1000))
  await a.room.base.append(long.block)
  await a.room.base.update()
  await a.room.messageKeys.addKeys([{ id: long.id, secret: long.secret }])
  t.is((await a.room.getMessage(long.id)).refused, 'long')
  await t.exception(a.room.edits.editMessage(long.id, 'shorter'), /This message can’t be edited/)
  // and nothing without an identity
  const keyless = a.room.identity
  a.room.identity = null
  await t.exception(a.room.edits.editMessage(id, 'x'), /Only its author/)
  a.room.identity = keyless
})

test('should refuse forged, malformed and out-of-bounds edits', async (t) => {
  const [a] = await people(t, 1)
  const id = await a.room.messages.addMessage('first', { at: Date.now() })
  const box = seal({ text: 'x' }, newSecret(), 'nope')
  const good = { id, n: 1, at: Date.now(), box }
  const bad = [
    editRecord(a.room, a.identity, { ...good, roomKey: 'ab'.repeat(32) }), // another room's
    { ...editRecord(a.room, a.identity, good), at: good.at + 1 }, // changed after it was signed
    { ...editRecord(a.room, a.identity, good), box: seal({ text: 'y' }, newSecret(), 'n') },
    editRecord(a.room, a.identity, { ...good, n: 0 }),
    editRecord(a.room, a.identity, { ...good, n: COUNT.editsPerMessage + 1 }),
    editRecord(a.room, a.identity, { ...good, box: b4a.alloc(27) }), // shorter than a box is
    editRecord(a.room, a.identity, { ...good, wrapped: -2 }),
    editRecord(a.room, a.identity, { ...good, id: 'not-an-id' }),
    { ...editRecord(a.room, a.identity, good), key: b4a.alloc(31) },
    { ...editRecord(a.room, a.identity, good), proof: b4a.alloc(5000) }
  ]
  for (const record of bad) {
    try {
      await a.room.base.append(editBlock(record))
    } catch {
      // one that doesn't even encode never gets written
    }
  }
  await a.room.base.append(b4a.from('not an edit at all'))
  await a.room.base.update()
  t.absent(await a.room.base.view.get('@capy/edits', { id }), 'none of it counts')
  t.is(await textOf(a, id), 'first')
  t.is(await counter(a.room, 'edited'), 0)
})

test('should hold an edit that comes before its message, and bound how many wait', async (t) => {
  const [a, b] = await people(t, 2)
  const early = sealedMessage(a.room, a.identity, 'it came late')
  const first = sealedEdit(a.room, a.identity, early.id, 1, 'and was edited', { at: 1000 })
  const later = sealedEdit(a.room, a.identity, early.id, 2, 'twice', { at: 2000 })
  const forged = sealedEdit(a.room, b.identity, early.id, 3, 'by someone else', { at: 3000 })
  for (const edit of [later, first, forged]) await a.room.base.append(editBlock(edit.record))
  await a.room.base.append(editBlock(first.record)) // the same one twice waits once
  await a.room.base.update()
  t.is(await counter(a.room, 'pending-edits'), 3)
  t.is(await textOf(a, early.id), undefined, 'nothing yet')
  // its key came first: it waits too
  await a.room.messageKeys.addKeys([{ id: later.keyId, secret: later.secret }])
  await a.room.base.append(early.block)
  await a.room.base.update()
  await a.room.messageKeys.settled()
  t.is(await counter(a.room, 'pending-edits'), 0, 'they no longer wait')
  t.is(await textOf(a, early.id), 'twice', 'the newest of its author’s counts')
  t.alike((await a.room.getMessage(early.id)).edited, { at: 2000, n: 2 })
  await until(async () => (await textOf(b, early.id)) === 'twice', 'b too')

  // a flood of edits for messages that never come stays bounded
  const blocks = []
  for (let i = 0; i < 300; i++) {
    const ghost = '00' + String(1700000000000 + i) + '-0a0b0c0d'
    blocks.push(editBlock(sealedEdit(a.room, a.identity, ghost, 1, 'x').record))
  }
  await a.room.base.append(blocks)
  await a.room.base.update()
  t.is(await counter(a.room, 'pending-edits'), 256)
})

test('should ignore an edit after a delete, and take every edit away with a delete', async (t) => {
  const [a, b] = await people(t, 2)
  // deleted first: an edit then counts for nothing, nor its key
  const gone = await a.room.messages.addMessage('gone', { at: Date.now() })
  await until(async () => (await textOf(b, gone)) === 'gone', 'b reads it')
  await a.room.edits.deleteMessage(gone)
  await until(async () => (await b.room.getMessage(gone)).deleted, 'deleted')
  await t.exception(a.room.edits.editMessage(gone, 'back'), /That message was deleted/)
  const late = sealedEdit(a.room, a.identity, gone, 1, 'back')
  await a.room.base.append(editBlock(late.record))
  await a.room.base.update()
  t.absent(await a.room.base.view.get('@capy/edits', { id: gone }))
  t.alike(await a.room.messageKeys.addKeys([{ id: late.keyId, secret: late.secret }]), [])
  t.absent(a.keys.has(late.keyId), 'its key is refused')
  t.is(await a.keys.set(late.keyId, late.secret), false, 'even by the key store itself')

  // edited, then deleted: the message, its edits and every key of it go on every device
  const id = await a.room.messages.addMessage('the plan', { at: Date.now() })
  await until(async () => (await textOf(b, id)) === 'the plan', 'b reads it')
  await a.room.edits.editMessage(id, 'the plan, v2')
  await a.room.edits.editMessage(id, 'the plan, v3')
  await until(async () => (await textOf(b, id)) === 'the plan, v3', 'b reads the edit')
  const edit = await b.room.base.view.get('@capy/edits', { id })
  const keyId = editKeyId(edit)
  const secret = b4a.from(b.keys.get(keyId))
  t.is(edit.copies.length, 2, 'where both edits’ secrets were wrapped')
  await a.room.edits.deleteMessage(id)
  for (const person of [a, b]) {
    await until(async () => (await person.room.getMessage(id)).deleted, 'deleted')
    await person.room.messageKeys.settled()
    const message = await person.room.getMessage(id)
    t.is(message.text, '')
    t.absent(message.edited, 'nothing of its edits shows')
    t.alike(message.info.edits, edit.copies, 'where to clear them is kept')
    t.absent(await person.room.base.view.get('@capy/edits', { id }), 'nor is any kept')
    t.absent(person.keys.has(keyId), 'its edit’s key is dropped')
    t.ok(person.keys.isShredded(id))
    t.absent(person.keys.isRetired(id))
    t.alike(filesHaving(person.dir, b4a.from(b4a.toString(secret, 'hex'))), [], 'in no file')
    t.alike(await person.room.messageKeys.keysFor([keyId, id]), [])
  }
  // and nothing reopens it: a late copy of the edit or of its key
  await b.room.base.append(editBlock(edit))
  await b.room.base.update()
  t.ok((await b.room.getMessage(id)).deleted, 'still deleted')
  t.alike(await b.room.messageKeys.addKeys([{ id: keyId, secret }]), [])
  t.absent(b.keys.has(keyId))
})

test('should end on the third text, with only its key, on a device offline through three edits', async (t) => {
  const all = await people(t, 3)
  const [a, b, c] = all
  const id = await a.room.messages.addMessage('one', { at: Date.now() })
  await until(async () => (await textOf(c, id)) === 'one', 'c reads it')
  await until(() => c.keys.has(id), 'c keeps its secret')
  await goAway(c)
  await a.room.edits.editMessage(id, 'two')
  await a.room.edits.editMessage(id, 'three')
  const third = await a.room.edits.editMessage(id, 'four')
  await until(async () => (await textOf(b, id)) === 'four', 'b follows')
  // a device that had the first edit's key when the second came drops it; the keys file is
  // written after the view changes, so wait for it
  await until(() => Object.keys(keysFile(b).keys).length === 1, 'b keeps one key')
  t.is(Object.keys(keysFile(b).keys).length, 1, 'b keeps one key of it')

  const swarm = newSwarm(t, all.swarms.bootstrap)
  const back = await openRoom(t, swarm, { dir: c.dir, identity: c.identity })
  await until(async () => (await textOf(back, id)) === 'four', 'c catches up')
  await back.room.messageKeys.settled()
  t.alike((await back.room.getMessage(id)).edited, { at: third.at, n: 3 })
  const edit = await back.room.base.view.get('@capy/edits', { id })
  // the file is written as keys come and go: wait until the first secret left and the third's came
  await until(() => {
    const { keys } = keysFile(back)
    return !keys[id] && !!keys[editKeyId(edit)]
  }, 'its first secret leaves the file')
  t.alike(Object.keys(keysFile(back).keys), [editKeyId(edit)], 'only the third edit’s key')
  t.alike(keysFile(back).retired, { [id]: editKeyId(edit) })
  t.alike(
    await a.room.messageKeys.keysFor(edit.copies.map((copy) => copy.key)),
    [{ id: editKeyId(edit), secret: a.keys.get(editKeyId(edit)) }],
    'only the newest edit’s key is given out'
  )
})

test('should show every device the same edit when two devices of one person edit at once', async (t) => {
  const swarms = await createSwarms(t, 3)
  const ana = await newIdentity()
  const bo = await newIdentity()
  const a = await openRoom(t, swarms[0], { identity: ana })
  await a.room.people.setOwner()
  const invite = await a.room.getInvite()
  const phone = await openRoom(t, swarms[1], { invite, identity: ana }) // Ana's other device
  const b = await openRoom(t, swarms[2], { invite, identity: bo })
  const id = await a.room.messages.addMessage('hello', { at: Date.now() })
  for (const one of [phone, b]) await until(async () => (await textOf(one, id)) === 'hello')

  // both of Ana's devices make edit 1 at once: the later wins; then edit 2 at the same moment,
  // where the lower hash of its box wins, whatever order each device took them in
  const early = sealedEdit(a.room, ana, id, 1, 'from the laptop', { at: 5000 })
  const later = sealedEdit(a.room, ana, id, 1, 'from the phone', { at: 6000 })
  await Promise.all([
    a.room.base.append(editBlock(early.record)),
    phone.room.base.append(editBlock(later.record))
  ])
  const keys = [early, later].map(({ keyId, secret }) => ({ id: keyId, secret }))
  for (const one of [a, phone, b]) await one.room.messageKeys.addKeys(keys)
  for (const one of [a, phone, b]) {
    await until(async () => (await textOf(one, id)) === 'from the phone', 'the later one')
  }
  const tied = [1, 2].map((i) => sealedEdit(a.room, ana, id, 2, 'tie ' + i, { at: 7000 }))
  const hash = (edit) => crypto.hash(edit.record.box)
  const [low] = [...tied].sort((x, y) => b4a.compare(hash(x), hash(y)))
  await a.room.base.append(editBlock(tied[0].record))
  await phone.room.base.append(editBlock(tied[1].record))
  for (const one of [a, phone, b]) {
    await one.room.messageKeys.addKeys(tied.map(({ keyId, secret }) => ({ id: keyId, secret })))
  }
  for (const one of [a, phone, b]) {
    await until(async () => (await textOf(one, id)) === low.text, 'the lower hash')
    await one.room.messageKeys.settled()
    const kept = await one.room.base.view.get('@capy/edits', { id })
    t.alike(kept.box, low.record.box, 'the same edit counts on every device')
    await until(() => keysFile(one).keys[low.keyId] && Object.keys(keysFile(one).keys).length === 1)
    t.alike(Object.keys(keysFile(one).keys), [low.keyId], 'and only its key is kept')
  }
  // a copy of the edit that counts changes nothing
  const changes = await counter(b.room, 'edits/' + id)
  await b.room.base.append(editBlock(low.record))
  await b.room.base.update()
  t.is(await counter(b.room, 'edits/' + id), changes)
  t.is(await counter(b.room, 'edited'), changes)
})

test('should do nothing with a muted or removed person’s edit', async (t) => {
  const [a, b, c] = await people(t, 3)
  const fromB = await b.room.messages.addMessage('from b', { at: Date.now() })
  const fromC = await c.room.messages.addMessage('from c', { at: Date.now() })
  for (const id of [fromB, fromC]) await until(async () => (await textOf(a, id)) !== undefined)
  // a mute without the purge that goes with it since 1.0.12 (an older app's, or a modified one's)
  const mute = a.room.meetings._sign(
    { target: b.identity.key, muted: true, at: Date.now() },
    'mute'
  )
  await a.room.base.append(Dispatch.encode('@capy/set-mute', mute))
  await a.room.people.setBan(c.identity.key, true, await a.room.people.writersOf(c.identity.key))
  // their edits, written by any device (a writer of theirs that was still in), count for nothing
  for (const [person, id] of [
    [b, fromB],
    [c, fromC]
  ]) {
    const edit = sealedEdit(a.room, person.identity, id, 1, 'edited anyway')
    await a.room.base.append(editBlock(edit.record))
  }
  await a.room.base.update()
  t.is(await textOf(a, fromB), 'from b')
  t.is(await textOf(a, fromC), 'from c')
  t.is(await counter(a.room, 'edited'), 0)
  // once unmuted, their own edits count again
  await a.room.people.setMute(b.identity.key, false)
  const edit = sealedEdit(a.room, b.identity, fromB, 1, 'edited later')
  await a.room.base.append(editBlock(edit.record))
  await a.room.messageKeys.addKeys([{ id: edit.keyId, secret: edit.secret }])
  await a.room.base.update()
  t.is(await textOf(a, fromB), 'edited later')
})
