const test = require('brittle')
const b4a = require('b4a')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { MAX_CANVAS_ELEMENTS, MAX_CANVAS_PER_AUTHOR } = require('../workers/lib/rules')
const { createSwarms, newIdentity } = require('./helpers')
const { id, openRoom } = require('./helpers/room')

test("should keep a call's canvas, the newest change of each element, and nothing forged", async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  const boardId = '001700000000000-0a1b2c3d'
  const record = (identity, fields, signer = identity) => {
    const element = { boardId, deleted: false, ...fields, key: identity.key }
    element.proof = signer.sign(signable.canvas(room.hex, element))
    return room.base.append(Dispatch.encode('@capy/set-canvas', element))
  }

  await room.calls.setCanvas(boardId, [
    { id: 'svc', data: { type: 'component', x: 0 }, at: 10, deleted: false },
    { id: 'db', data: { type: 'component', x: 100 }, at: 10, deleted: false }
  ])
  await room.calls.setCanvas(boardId, [
    { id: 'svc', data: { type: 'component', x: 50 }, at: 20, deleted: false }
  ])
  await room.calls.setCanvas(boardId, [
    { id: 'svc', data: { type: 'component', x: -1 }, at: 15, deleted: false }
  ])
  await room.calls.setCanvas('001700000099999-ffffffff', [
    { id: 'svc', data: {}, at: 1, deleted: false }
  ])
  await room.calls.setCanvas(boardId, [{ id: 'db', data: {}, at: 30, deleted: true }])
  await record(idA, { id: 'svc', data: { forged: true }, at: 99 }, idB)
  // The bigger key wins a tie, whichever comes first in the log
  const [low, high] = b4a.compare(idA.key, idB.key) < 0 ? [idA, idB] : [idB, idA]
  await record(high, { id: 'tie', data: { text: 'high' }, at: 40 })
  await record(low, { id: 'tie', data: { text: 'low' }, at: 40 })
  await room.base.update()

  const board = new Map(
    (await room.calls.getCanvas(boardId)).map((element) => [element.id, element])
  )
  t.is(board.size, 3, "only this board's elements")
  t.is(board.get('svc').data.x, 50, 'the newest change wins; an older or forged one loses')
  t.alike(board.get('svc').key, idA.key)
  t.ok(board.get('db').deleted, 'a removed element stays, as removed')
  t.is(board.get('tie').data.text, 'high', 'a tie goes to the bigger key')
})

test('should keep a board to its cap of elements, per person and in all, with known fields only (14.26)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const people = []
  for (let i = 0; i < MAX_CANVAS_ELEMENTS / MAX_CANVAS_PER_AUTHOR + 1; i++) {
    people.push(await newIdentity())
  }
  const [ana, ...others] = people
  const late = others.pop() // comes once the board is full
  const { room } = await openRoom(t, swarm, { identity: ana })
  const boardId = '001700000000000-0a1b2c3d'
  const otherBoard = '001700000099999-ffffffff'
  const sticky = { type: 'sticky', x: 0, y: 0, w: 190, h: 150, text: 'x' }
  const record = (identity, fields) => {
    const element = { boardId, deleted: false, at: 1, data: sticky, ...fields, key: identity.key }
    element.proof = identity.sign(signable.canvas(room.hex, element))
    return Dispatch.encode('@capy/set-canvas', element)
  }
  const size = async (board = boardId) => (await room.calls.getCanvas(board)).length

  const mine = []
  for (let i = 0; i < MAX_CANVAS_PER_AUTHOR + 5; i++) mine.push(record(ana, { id: 'a' + i }))
  await room.base.append(mine)
  await room.base.update()
  t.is(await size(), MAX_CANVAS_PER_AUTHOR, 'a person has so many ids on a board')
  t.absent(await room.base.view.get('@capy/canvas', { boardId, id: 'a' + MAX_CANVAS_PER_AUTHOR }))
  await room.base.append([
    record(ana, { id: 'a0', deleted: true, at: 2 }),
    record(ana, { id: 'a-new', at: 2 }),
    record(ana, { id: 'a1', at: 3, data: { ...sticky, text: 'edited' } })
  ])
  await room.base.update()
  t.is(await size(), MAX_CANVAS_PER_AUTHOR, 'a removed one still counts')
  t.ok((await room.base.view.get('@capy/canvas', { boardId, id: 'a0' })).deleted)
  t.is((await room.base.view.get('@capy/canvas', { boardId, id: 'a1' })).data.text, 'edited')
  await room.base.append(record(ana, { id: 'a0', boardId: otherBoard }))
  await room.base.update()
  t.is(await size(otherBoard), 1, 'a cap of each board')

  for (const [n, identity] of others.entries()) {
    const theirs = []
    for (let i = 0; i < MAX_CANVAS_PER_AUTHOR; i++) {
      theirs.push(record(identity, { id: n + '-' + i }))
    }
    await room.base.append(theirs)
  }
  await room.base.update()
  t.is(await size(), MAX_CANVAS_ELEMENTS, 'a board holds so many')
  await room.base.append([
    record(late, { id: 'late' }),
    record(late, { id: 'a1', at: 9, data: { ...sticky, text: 'moved' } })
  ])
  await room.base.update()
  t.is(await size(), MAX_CANVAS_ELEMENTS, 'a full board takes no new element, whoever writes it')
  const moved = await room.base.view.get('@capy/canvas', { boardId, id: 'a1' })
  t.is(moved.data.text, 'moved', 'but anyone still edits what is on it')
  t.alike(moved.key, late.key)

  // Parsed, so "__proto__" is an own field that must be dropped like any unknown one
  const odd = JSON.parse(
    '{"type":"rect","x":7,"payload":"' + 'p'.repeat(4000) + '","__proto__":{"a":1}}'
  )
  await room.base.append(record(late, { id: 'odd', boardId: otherBoard, data: odd }))
  await room.base.update()
  const kept = await room.base.view.get('@capy/canvas', { boardId: otherBoard, id: 'odd' })
  t.alike(kept.data, { type: 'rect', x: 7 }, 'only the known fields')
})

test("should keep the room's library of saved boards: its author's, capped, removals final (11.10)", async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  const boardId = '001700000000000-0a1b2c3d'
  const board = { id: boardId, name: 'Retro', template: 'retro-ssc', from: '', count: 3 }
  const record = (identity, fields, signer = identity) => {
    const data = { ...board, deleted: false, at: 1, ...fields, key: identity.key }
    data.proof = signer.sign(signable.board(room.hex, data))
    return Dispatch.encode('@capy/set-board', data)
  }
  await room.calls.setBoard({ ...board, deleted: false, at: 1 })
  await room.base.append([
    record(idB, { name: 'Taken', at: 2 }),
    record(idA, { name: 'Forged', at: 3 }, idB),
    record(idA, { name: '', at: 4 }), // not a record this app writes
    record(idA, { id: '001700000000001-0a1b2c3d', name: 'Other', at: 1 })
  ])
  await room.base.update()
  t.is((await room.calls.getBoard(boardId)).name, 'Retro', 'only its author changes it')
  t.is((await room.calls.getBoards()).length, 2)
  await room.calls.setBoard({ ...board, name: 'Retro, renamed', deleted: false, at: 5 })
  await room.calls.setBoard({ ...board, name: '', deleted: true, at: 6 })
  await room.calls.setBoard({ ...board, name: 'Back', deleted: false, at: 7 })
  await room.base.update()
  const removed = await room.calls.getBoard(boardId)
  t.ok(removed.deleted, 'a removal is final')
  t.is(removed.name, '')
  const batch = []
  for (let i = 2; i < 203; i++) {
    const id = String(1700000000000 + i).padStart(15, '0') + '-0a1b2c3d'
    batch.push(record(idB, { id, name: 'b' + i, at: 1 }))
  }
  await room.base.append(batch)
  await room.base.update()
  const all = await room.calls.getBoards()
  t.is(all.filter((item) => b4a.equals(item.key, idB.key)).length, 200)
})
