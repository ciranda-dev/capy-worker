const RoomCalls = require('../workers/lib/room-calls')
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Room = require('../workers/lib/room')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { record } = require('../workers/lib/checks')
const { MAX_AT } = require('../workers/lib/tasks')
const roles = require('../workers/lib/roles')
const limits = require('../workers/lib/limits')
const { KeyStore } = require('../workers/lib/shred')
const { createSwarms, newIdentity, linkKeys, storage } = require('./helpers')

const BOARD = '001700000000000-0a1b2c3d'
const OLD_BOARD = '001700000099999-ffffffff'

async function openRoom(t, swarm, identity) {
  const dir = await storage(t)
  const store = new Corestore(dir)
  const keys = new KeyStore(dir + '-keys.json')
  const room = new Room(store, swarm, { identity, keys })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  linkKeys(t, room)
  return room
}

async function setup(t) {
  const [swarm] = await createSwarms(t, 1)
  const [ana, bruno, cris, dani] = [
    await newIdentity(),
    await newIdentity(),
    await newIdentity(),
    await newIdentity()
  ]
  const room = await openRoom(t, swarm, ana)
  await room.people.setOwner()
  await room.people.setRole(bruno.key, 'admin')
  await room.base.update()
  t.is(await room.people.roleOf(bruno.key), 'admin')
  const append = async (...blocks) => {
    await room.base.append(blocks)
    await room.base.update()
  }
  const element = (signer, fields, { boardId = BOARD, key = signer.key } = {}) => {
    const data = { boardId, deleted: false, data: { type: 'sticky' }, ...fields, key }
    data.proof = signer.sign(signable.canvas(room.hex, data))
    return Dispatch.encode('@capy/set-canvas', data)
  }
  const lock = (signer, locked, at, { boardId = BOARD, key = signer.key, roomKey } = {}) => {
    const data = { boardId, locked, at, key }
    data.proof = signer.sign(signable.canvasLock(roomKey || room.hex, data))
    return Dispatch.encode('@capy/lock-canvas', data)
  }
  const text = async (id, boardId = BOARD) => {
    const kept = await room.base.view.get('@capy/canvas', { boardId, id })
    return kept ? kept.data.text : null
  }
  const lockedBy = async (boardId = BOARD) => {
    const kept = await room.calls.getCanvasLock(boardId)
    return kept ? kept.key : null
  }
  return { room, ana, bruno, cris, dani, append, element, lock, text, lockedBy }
}

test('should check the shape of a board’s lock, how it is signed and who may unlock it', async (t) => {
  const key = crypto.randomBytes(32)
  const proof = crypto.randomBytes(64)
  const ok = { boardId: BOARD, locked: true, key, at: 1, proof }
  t.ok(record.canvasLock(ok))
  t.ok(record.canvasLock({ ...ok, locked: false }), 'an unlock')
  t.absent(record.canvasLock({ ...ok, boardId: 'not a call' }), 'a board is a call’s')
  t.absent(record.canvasLock({ ...ok, locked: 1 }), 'locked or not, nothing else')
  t.absent(record.canvasLock({ ...ok, key: crypto.randomBytes(31) }))
  t.absent(record.canvasLock({ ...ok, at: MAX_AT + 1 }), 'a time out of bounds')
  t.absent(record.canvasLock({ ...ok, proof: b4a.alloc(0) }), 'no signature')
  t.absent(record.canvasLock({ ...ok, proof: crypto.randomBytes(5000) }))

  t.is(
    signable.canvasLock('aa', { boardId: BOARD, locked: true, at: 5 }),
    'capy/canvas-lock\naa\n' + BOARD + '\ntrue\n5'
  )
  t.not(
    signable.canvasLock('aa', { boardId: BOARD, locked: false, at: 5 }),
    signable.canvasLock('aa', { boardId: BOARD, locked: true, at: 5 }),
    'an unlock is no lock'
  )

  t.ok(roles.may.board('owner'))
  t.ok(roles.may.board('admin'))
  t.absent(roles.may.board('moderator'), 'a moderator unlocks only what they locked')
  t.absent(roles.may.board('member'))
})

test('should take a locked board’s changes and its unlock only from its locker, the owner and admins', async (t) => {
  const { room, ana, bruno, cris, dani, append, element, lock, text, lockedBy } = await setup(t)

  await append(element(dani, { id: 'note', data: { type: 'sticky', text: 'v1' }, at: 1 }))
  t.is(await text('note'), 'v1')
  t.ok(await room.calls.mayChangeBoard(BOARD, dani.key), 'anyone may while it isn’t locked')

  await append(
    lock(cris, true, 10),
    element(cris, { id: 'board', data: { type: 'board', locked: true }, at: 10 })
  )
  t.alike(await lockedBy(), cris.key, 'cris locked it')
  t.is((await room.calls.getCanvasLock(BOARD)).at, 10)

  await append(
    element(dani, { id: 'note', data: { type: 'sticky', text: 'dani' }, at: 20 }),
    element(dani, { id: 'new', data: { type: 'sticky', text: 'new' }, at: 20 }),
    element(dani, { id: 'board', data: { type: 'board', locked: false }, at: 20 }),
    element(dani, { id: 'note', at: 21, deleted: true })
  )
  t.is(await text('note'), 'v1', 'no edit')
  t.is(await text('new'), null, 'no new element')
  t.ok((await room.base.view.get('@capy/canvas', { boardId: BOARD, id: 'board' })).data.locked)
  t.absent((await room.base.view.get('@capy/canvas', { boardId: BOARD, id: 'note' })).deleted)
  t.absent(await room.calls.mayChangeBoard(BOARD, dani.key))
  t.absent(await room.calls.mayChangeBoard(BOARD, null), 'nobody without an identity')
  const anonymous = { identity: null, base: room.base }
  t.absent(
    await RoomCalls.prototype.mayChangeBoard.call({ room: anonymous }, BOARD),
    'a device without one'
  )

  await append(element(cris, { id: 'note', data: { type: 'sticky', text: 'cris' }, at: 22 }))
  t.is(await text('note'), 'cris', 'whoever locked it')
  await append(element(ana, { id: 'note', data: { type: 'sticky', text: 'ana' }, at: 23 }))
  t.is(await text('note'), 'ana', 'the room’s owner')
  await append(element(bruno, { id: 'note', data: { type: 'sticky', text: 'bruno' }, at: 24 }))
  t.is(await text('note'), 'bruno', 'an admin')
  t.ok(await room.calls.mayChangeBoard(BOARD), 'this device’s identity, the owner')

  await append(
    lock(dani, false, 30),
    lock(dani, true, 31),
    lock(dani, false, 32, { key: cris.key }),
    lock(cris, false, 33, { roomKey: 'ff'.repeat(32) })
  )
  t.alike(await lockedBy(), cris.key, 'still cris’s lock')
  t.is((await room.calls.getCanvasLock(BOARD)).at, 10, 'the same lock')

  await append(lock(bruno, false, 40))
  t.is(await room.calls.getCanvasLock(BOARD), null, 'unlocked')
  await append(element(dani, { id: 'note', data: { type: 'sticky', text: 'dani' }, at: 41 }))
  t.is(await text('note'), 'dani')

  await append(lock(cris, true, 10), lock(cris, false, 45))
  t.is(await room.calls.getCanvasLock(BOARD), null, 'a replay locks nothing')
  t.is((await room.base.view.get('@capy/canvas-locks', { boardId: BOARD })).at, 40)

  await append(lock(dani, true, 50))
  await append(element(cris, { id: 'note', data: { type: 'sticky', text: 'cris' }, at: 51 }))
  t.is(await text('note'), 'dani', 'only the lock that stands counts')
  await append(lock(ana, false, 60))
  t.is(await room.calls.getCanvasLock(BOARD), null, 'the owner unlocked it')

  await room.people.setRole(bruno.key, 'member')
  await room.base.update()
  await append(lock(dani, true, 70))
  await append(
    element(bruno, { id: 'note', data: { type: 'sticky', text: 'bruno' }, at: 71 }),
    lock(bruno, false, 72)
  )
  t.is(await text('note'), 'dani')
  t.alike(await lockedBy(), dani.key, 'still locked')
  await append(lock(dani, false, 80))
  t.is(await room.calls.getCanvasLock(BOARD), null, 'its locker unlocks it')

  await room.people.setRole(bruno.key, 'admin')
  await room.base.update()
  await append(lock(bruno, true, MAX_AT))
  t.alike(await lockedBy(), bruno.key)
  await room.calls.setCanvasLock(BOARD, false)
  await room.base.update()
  t.is(await room.calls.getCanvasLock(BOARD), null, 'unlocked after it')

  await room.calls.setCanvasLock(OLD_BOARD, true)
  await room.base.update()
  const own = await room.calls.getCanvasLock(OLD_BOARD)
  t.alike(own.key, ana.key)
  t.ok(own.at > 0)
})

test('should leave a board locked the old way as an app before 1.0.12 sees it', async (t) => {
  const { room, cris, dani, append, element, text } = await setup(t)

  await append(element(cris, { id: 'board', data: { type: 'board', locked: true }, at: 10 }))
  t.is(await room.calls.getCanvasLock(BOARD), null, 'no lock this app enforces')
  t.ok(await room.calls.mayChangeBoard(BOARD, dani.key))
  await append(
    element(dani, { id: 'note', data: { type: 'sticky', text: 'dani' }, at: 11 }),
    element(dani, { id: 'board', data: { type: 'board', locked: false }, at: 12 })
  )
  t.is(await text('note'), 'dani')
  t.absent((await room.base.view.get('@capy/canvas', { boardId: BOARD, id: 'board' })).data.locked)
})

test('should skip a lock in no shape a lock has, and count a board’s first lock (16w)', async (t) => {
  const { room, cris, append, lock, lockedBy } = await setup(t)

  const bad = { boardId: 'not a call', locked: true, at: 1, key: cris.key }
  bad.proof = cris.sign(signable.canvasLock(room.hex, bad))
  await append(Dispatch.encode('@capy/lock-canvas', bad))
  t.is(await room.base.view.get('@capy/canvas-locks', { boardId: 'not a call' }), null)

  const before = limits.PER_PERSON.canvas
  limits.PER_PERSON.canvas = 1
  t.teardown(() => {
    limits.PER_PERSON.canvas = before
  })
  await append(lock(cris, true, 1), lock(cris, true, 1, { boardId: OLD_BOARD }))
  t.alike(await lockedBy(), cris.key, 'the first board')
  t.is(await lockedBy(OLD_BOARD), null, 'past what one person has, on all boards')
  await append(lock(cris, false, 2), lock(cris, true, 3))
  t.alike(await lockedBy(), cris.key, 'locked again')
  limits.PER_PERSON.canvas = before
})

test('should give the lock a route of its own after every route an app before knows', (t) => {
  const id = (name, data) => Dispatch.decode(Dispatch.encode(name, data)).id
  const lock = { boardId: BOARD, locked: true, at: 1, key: b4a.alloc(32), proof: b4a.alloc(64) }
  const element = { boardId: BOARD, id: 'x', data: {}, deleted: false, at: 1 }
  t.is(id('@capy/set-canvas', { ...element, key: b4a.alloc(32), proof: b4a.alloc(64) }), 12)
  t.is(id('@capy/lock-canvas', lock), 51, 'the last route: an app before 1.0.12 skips it')
  t.alike(Dispatch.decode(Dispatch.encode('@capy/lock-canvas', lock)).value, lock)
  t.is(Room.decodeOp(b4a.concat([b4a.from([200]), b4a.alloc(4)])), null)
})
