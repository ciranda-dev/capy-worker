const test = require('brittle')
const b4a = require('b4a')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { MAX_NOTE_EDITS } = require('../workers/lib/rules')
const { createSwarms, newIdentity } = require('./helpers')
const { id, openRoom, writer } = require('./helpers/room')

const NOTE_CALL = '001700000000000-0a1b2c3d'

function block(fields = {}) {
  return {
    id: 'b1',
    kind: 'text',
    text: 'hello',
    done: false,
    owner: '',
    task: '',
    pos: 'i',
    ...fields
  }
}

test("should keep a call's shared notes: new ids first, tombstones final, edits by time, a removal always", async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  const write = writer(room)
  const note = async (identity, fields) => {
    await write('@capy/set-note', 'note', identity, { callId: NOTE_CALL, ...block(), ...fields })
    await room.base.update()
  }
  const get = async (id = 'b1') =>
    (await room.calls.getNotes(NOTE_CALL)).find((item) => item.id === id) || null

  await room.calls.setNotes(NOTE_CALL, [
    { ...block(), deleted: false, base: 0 },
    { ...block({ id: 'b2', text: 'second', pos: 'r' }), deleted: false, base: 0 }
  ])
  await room.base.update()
  const first = await get()
  t.is(first.text, 'hello')
  t.alike(first.key, idA.key, 'attributed to its editor')
  t.is((await room.calls.getNotes(NOTE_CALL)).length, 2)
  t.is((await room.calls.getNotes('001700000099999-ffffffff')).length, 0, "only this call's")

  // `base` is the version the editor had seen
  await note(idB, { text: 'hello there', at: first.at + 10, base: first.at, deleted: false })
  t.is((await get()).text, 'hello there', 'a newer edit replaces the block')
  t.alike((await get()).key, idB.key, 'and its editor is the block’s now')
  await note(idA, { text: 'older', at: first.at + 5, base: first.at, deleted: false })
  t.is((await get()).text, 'hello there', 'an older edit loses')
  await note(idA, { text: 'taken', at: first.at + 50, base: 0, deleted: false })
  t.is((await get()).text, 'hello there', 'a new block cannot take an id that exists')
  await note(idA, { id: 'ghost', text: 'x', at: 5, base: 7, deleted: false })
  t.is(await get('ghost'), null, 'a block that was never made cannot be edited')

  // The bigger key wins a tie, whichever comes first in the log
  const [low, high] = b4a.compare(idA.key, idB.key) < 0 ? [idA, idB] : [idB, idA]
  const at = (await get()).at + 100
  await note(high, { text: 'high', at, base: first.at, deleted: false })
  await note(low, { text: 'low', at, base: first.at, deleted: false })
  t.is((await get()).text, 'high', 'a tie goes to the bigger key')

  await note(idA, { text: '', at: 1, base: first.at, deleted: true })
  const removed = await get()
  t.ok(removed.deleted, 'a removal wins whatever its time')
  await note(idB, { text: 'back', at: at + 1000, base: removed.at, deleted: false })
  t.ok((await get()).deleted, 'a tombstone is final')
  t.is((await get()).text, '', 'and keeps no words')

  const forged = { callId: NOTE_CALL, ...block({ id: 'f' }), at: 9, base: 0, deleted: false }
  await write('@capy/set-note', 'note', idB, forged, idA)
  await write('@capy/set-note', 'note', idA, {
    callId: NOTE_CALL,
    ...block({ id: 'n\nx', at: 9, base: 0, deleted: false })
  })
  await write('@capy/set-note', 'note', idA, {
    callId: NOTE_CALL,
    ...block({ id: 'k', kind: 'video', at: 9, base: 0, deleted: false })
  })
  await write('@capy/set-note', 'note', idA, {
    callId: NOTE_CALL,
    ...block({ id: 'l', text: 'a\nb', at: 9, base: 0, deleted: false })
  })
  await write('@capy/set-note', 'note', idA, {
    callId: NOTE_CALL,
    ...block({ id: 'o', task: '001700000099999-ffffffff.00000000', at: 9, base: 0, deleted: false })
  })
  await room.base.update()
  t.is((await room.calls.getNotes(NOTE_CALL)).length, 2, 'none of them counts')
})

test('should cap the records of a call’s notes, the changes of a person, and skip the muted', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  const write = writer(room)
  await room.people.setOwner()

  const many = []
  for (let i = 0; i < 305; i++) {
    const fields = {
      callId: NOTE_CALL,
      ...block({ id: 'n' + i, pos: String(i) }),
      at: 10 + i,
      base: 0,
      deleted: false
    }
    fields.key = idA.key
    fields.proof = idA.sign(signable.note(room.hex, fields))
    many.push(Dispatch.encode('@capy/set-note', fields))
  }
  await room.base.append(many)
  await room.base.update()
  t.is((await room.calls.getNotes(NOTE_CALL)).length, 300, 'a document keeps 300 records')
  t.is(
    await room.calls.countNoteEdits(NOTE_CALL, idA.key),
    300,
    'and counts the changes of a person'
  )

  await room.people.setMute(idB.key, true)
  await write('@capy/set-note', 'note', idB, {
    callId: '001700000011111-0a1b2c3d',
    ...block(),
    at: 5,
    base: 0,
    deleted: false
  })
  await room.base.update()
  t.is(
    (await room.calls.getNotes('001700000011111-0a1b2c3d')).length,
    0,
    'someone muted writes none'
  )
  await room.people.setMute(idB.key, false)
  await write('@capy/set-note', 'note', idB, {
    callId: '001700000011111-0a1b2c3d',
    ...block(),
    at: 5,
    base: 0,
    deleted: false
  })
  await room.base.update()
  t.is((await room.calls.getNotes('001700000011111-0a1b2c3d')).length, 1, 'and writes again after')
})

test('should stop counting the changes one person makes to a call’s notes at the cap', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const idA = await newIdentity()
  const { room } = await openRoom(t, swarm, { identity: idA })
  const edits = []
  for (let i = 0; i < MAX_NOTE_EDITS + 3; i++) {
    const fields = {
      callId: NOTE_CALL,
      ...block({ text: 'v' + i }),
      at: 10 + i,
      base: i === 0 ? 0 : 10,
      deleted: false
    }
    fields.key = idA.key
    fields.proof = idA.sign(signable.note(room.hex, fields))
    edits.push(Dispatch.encode('@capy/set-note', fields))
  }
  await room.base.append(edits)
  await room.base.update()
  t.is(await room.calls.countNoteEdits(NOTE_CALL, idA.key), MAX_NOTE_EDITS, 'a person has so many')
  const [kept] = await room.calls.getNotes(NOTE_CALL)
  t.is(kept.text, 'v' + (MAX_NOTE_EDITS - 1), 'and the rest change nothing')
})
