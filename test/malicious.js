const { performance } = require('perf_hooks')
const RoomGuard = require('../workers/lib/room-guard')
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const { OplogMessage } = require('autobase/lib/messages')
const Dispatch = require('../spec/dispatch')
const path = require('path')
const fs = require('fs')
const refuse = require('../workers/lib/refuse')
const { createSwarms, newIdentity } = require('./helpers')
const { openRoom, until, untilText, seen } = require('./helpers/malicious')

async function refusedWithin(room, key, ms = 20000) {
  const deadline = performance.now() + ms
  while (!room.judged.isRefused(key) && !room.base.closing && performance.now() < deadline) {
    await room.base.update().catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return room.judged.isRefused(key)
}

function judgedKeys(room) {
  const keys = new Set()
  for (const core of room.judged.sessions) {
    if (core.valueEncoding?.judged) keys.add(core.valueEncoding.judged)
  }
  return [...keys]
}

async function appendRaw(room, make) {
  const raw = room.base.local.session({ valueEncoding: OplogMessage })
  await raw.ready()
  const last = await raw.get(raw.length - 1)
  await raw.append(make(last))
  await raw.close()
}

async function appendBytes(room, bytes) {
  const raw = room.base.local.session({ valueEncoding: 'binary' })
  await raw.ready()
  await raw.append(bytes)
  await raw.close()
}

async function hasAll(room, core) {
  const copy = room.store.get({ key: core.key })
  await copy.ready()
  await until(room, async () => copy.contiguousLength >= core.length)
  await copy.close()
}

function corruptDag(last) {
  const head = last.node.heads[0]
  return { ...last, node: { ...last.node, heads: [head, head] } }
}

function expectUncaught(t, pattern) {
  const target = global.Bare || process
  const raised = []
  const onError = (err) => {
    if (pattern.test(err?.message)) raised.push(err)
    else t.fail(`an uncaught error that isn’t the attacker’s own: ${err?.stack || err}`)
  }
  target.on('uncaughtException', onError)
  t.teardown(() => target.removeListener('uncaughtException', onError))
  return raised
}

test(
  'should keep a room whose member writes a block Autobase can’t link, and let the owner remove them',
  { timeout: 120000 },
  async (t) => {
    const [swarmA, swarmB] = await createSwarms(t, 2)
    const [idA, idB] = [await newIdentity(), await newIdentity()]
    const dirA = await t.tmp()
    const a = await openRoom(t, swarmA, { identity: idA, dir: dirA })
    await a.room.people.setOwner()
    const b = await openRoom(t, swarmB, { invite: await a.room.getInvite(), identity: idB })
    const refused = []
    a.room.judged.on('refused', (key) => refused.push(key))
    const errors = []
    a.room.base.on('error', (err) => errors.push(err))
    const theirs = expectUncaught(t, /Corrupted DAG/)

    await b.room.messages.addMessage('before', { at: 1 })
    await untilText(a.room, 'before')

    const evil = b4a.toString(b.room.base.local.key, 'hex')
    const owner = b4a.toString(a.room.base.local.key, 'hex')
    await untilText(b.room, 'before')
    t.alike(judgedKeys(a.room), [evil], 'the owner judges the member’s writer only')
    t.alike(judgedKeys(b.room), [owner], 'the member judges the owner’s writer only')
    for (const room of [a.room, b.room]) {
      t.absent([...room.store.sessions].some((core) => core.valueEncoding?.judged))
      t.ok(room.base.view.core.valueEncoding?.judged === undefined, 'the view is read as it is')
    }

    await appendRaw(b.room, corruptDag)
    await seen(a.room, b.room.base.local)
    t.ok(await refusedWithin(a.room, evil), 'the writer is refused here')
    t.ok(refused.includes(evil), 'and the room was told')
    t.is(a.room.judged.reasonOf(evil), 'bad-block')
    t.absent(a.room.base.closing, 'Autobase stopped that writer, not the room')

    await a.room.messages.addMessage('from a, after', { at: 3 })
    await untilText(a.room, 'from a, after')
    t.absent(a.room.base.closing, 'the room stayed open')
    t.is(errors.length, 0, 'no error closed a base')
    t.comment(`the attacker’s own Autobase raised ${theirs.length} time(s) on its own block`)

    await a.room.close()
    await a.store.close()
    const back = await openRoom(t, swarmA, { identity: idA, dir: dirA })
    t.ok(await refusedWithin(back.room, evil), 'refused again after a restart')
    t.is(back.room.judged.reasonOf(evil), 'bad-block', 'the same judgement')
    await until(back.room, async () => back.room.floods.has(evil))
    t.alike(back.room.floods.get(evil), { key: evil, reason: 'bad-block', identity: idB.hex })
    t.absent(back.room.base.closing, 'and the room opened')

    const writers = await back.room.people.writersOf(idB.key)
    await back.room.people.setBan(idB.key, true, writers)
    t.ok((await back.room.people.getBanned()).has(idB.hex), 'removed')

    await back.room.close()
    await back.store.close()
    const again = await openRoom(t, swarmA, { identity: idA, dir: dirA })
    await until(again.room, async () => {
      const texts = (await again.room.messages.getMessages()).map((one) => one.text)
      return texts.includes('from a, after') && texts.includes('before')
    })
    t.pass('the owner’s message and B’s good one are both read back')
    await again.room.messages.addMessage('after the restart', { at: 4 })
    await untilText(again.room, 'after the restart')
    t.absent(again.room.base.closing, 'it opened, and writes')
  }
)

test('should keep a room whose member writes bytes that aren’t an oplog block', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openRoom(t, swarmA, { identity: await newIdentity() })
  const b = await openRoom(t, swarmB, {
    invite: await a.room.getInvite(),
    identity: await newIdentity()
  })
  await b.room.messages.addMessage('before', { at: 1 })
  await untilText(a.room, 'before')
  const evil = b4a.toString(b.room.base.local.key, 'hex')
  await appendBytes(b.room, b4a.from([0xff, 0xff, 0xff, 0xff, 0x01]))
  await appendBytes(b.room, crypto.randomBytes(256 * 1024))
  const told = new Promise((resolve) => a.room.once('writer-flooding', resolve))
  await seen(a.room, b.room.base.local)
  t.ok(await refusedWithin(a.room, evil), 'refused here')
  t.is(a.room.judged.reasonOf(evil), 'bad-block', 'something it sent can’t be read')
  t.is((await told).reason, 'bad-block', 'and the view is told')
  t.absent(a.room.base.closing, 'Autobase stopped that writer, not the room')
  await a.room.messages.addMessage('still writing', { at: 2 })
  await untilText(a.room, 'still writing')
  t.absent(a.room.base.closing, 'the room stayed open')
})

test('should judge a block as Autobase links it, and refuse a writer here once (1.0.10)', async (t) => {
  const c = require('compact-encoding')
  const { judge, judged, JudgedStore } = refuse
  const key = (n) => b4a.alloc(32, n)
  const head = (n, length) => ({ key: key(n), length })
  for (const not of [null, 7, {}, { node: null }, { node: { heads: 'x' } }]) t.is(judge(not), null)
  t.is(judge({ node: { heads: [head(1, 1), head(2, 1)], batch: 1 } }), null)
  t.is(judge({ node: { heads: [head(1, 1), head(1, 2), null, { key: 'nope' }] } }), null)
  t.is(judge({ node: { heads: [head(1, 3), head(2, 1), head(1, 3)] } }), 'heads')

  const root = new Corestore(await t.tmp())
  const ns = root.namespace('room')
  const store = new JudgedStore(ns, key(3))
  t.teardown(async () => {
    await store.close()
    await ns.close()
    await root.close()
  })
  const same = async (a, b, what) => {
    await Promise.all([a.ready(), b.ready()])
    t.alike(a.key, b.key, what)
    await Promise.all([a.close(), b.close()])
  }
  await same(store.get({ name: 'local' }), ns.get({ name: 'local' }), 'the same namespace')

  const told = []
  store.on('refused', (hex, reason) => told.push([hex, reason]))
  const evil = b4a.toString(key(9), 'hex')
  const enc = judged(OplogMessage, evil, store)
  const message = (heads) => ({
    version: 2,
    node: { heads, batch: 1, value: b4a.from('op') },
    checkpoint: null,
    digest: null,
    optimistic: false,
    trace: null
  })
  const good = c.encode(enc, message([head(1, 1)]))
  t.alike(good, c.encode(OplogMessage, message([head(1, 1)])), 'encoded as Autobase encodes')
  t.alike(c.decode(enc, good).node.heads, [head(1, 1)], 'a good block decodes')
  t.exception(
    () => c.decode(enc, c.encode(OplogMessage, message([head(1, 1), head(1, 1)]))),
    /heads/
  )
  t.alike(told, [[evil, 'bad-block']], 'the room was told')
  t.exception(() => c.decode(enc, good), /bad-block/, 'and no further block of it decodes')
  t.alike(told, [[evil, 'bad-block']], 'once')
  const garbled = b4a.toString(key(10), 'hex')
  let err = null
  try {
    c.decode(judged(OplogMessage, garbled, store), b4a.from([0xff, 0xff, 0xff, 0xff, 0x01]))
  } catch (e) {
    err = e
  }
  t.is(err?.constructor, Error, 'a plain error')
  t.ok(/doesn't decode/.test(err?.message) && err?.cause, 'saying so, with what the encoding said')
  t.alike(told[1], [garbled, 'bad-block'])
  const late = []
  store.onRefused((hex, reason) => late.push([hex, reason]))
  t.alike(late, told, 'the ones refused before it listened')
  told.length = 0
  late.length = 0
  t.ok(store.isRefused(key(9)))
  t.is(store.reasonOf(evil), 'bad-block')
  const flooder = b4a.toString(key(8), 'hex')
  store.refuse(key(8), 'flooding')
  store.refuse(flooder, 'bad-block')
  t.alike(told, [[flooder, 'flooding']])
  t.alike(late, told, 'and the late listener too')
  t.exception(() => c.decode(judged(OplogMessage, flooder, store), good), /flooding/)
  t.is(store.reasonOf(flooder), 'flooding')
  t.is(store.reasonOf(key(7)), null)
  t.absent(store.isRefused(b4a.toString(key(7), 'hex')))
  const other = new JudgedStore(ns)
  t.absent(other.isRefused(evil))
  t.alike(c.decode(judged(OplogMessage, evil, other), good).node.heads, [head(1, 1)])
  await other.close()

  const plain = [
    store.get(key(4)),
    store.get(b4a.toString(key(4), 'hex')),
    store.get({ key: key(4) }),
    store.get({ name: 'view', valueEncoding: OplogMessage }),
    store.get({ key: key(4), valueEncoding: 'json' }),
    store.get({ key: key(3), valueEncoding: OplogMessage })
  ]
  const writer = store.get({ key: key(5), valueEncoding: OplogMessage, writable: false })
  const byHex = store.get({ key: b4a.toString(key(6), 'hex'), valueEncoding: OplogMessage })
  for (const core of [...plain, writer, byHex]) await core.ready()
  for (const core of plain.slice(0, 3)) t.is(core.valueEncoding, null, 'no encoding asked for')
  t.is(plain[3].valueEncoding, OplogMessage, 'a core by name is as it came')
  try {
    c.decode(plain[4].valueEncoding, good)
  } catch {}
  t.absent(store.isRefused(key(4)), 'a string-encoded core is not judged')
  t.is(plain[5].valueEncoding, OplogMessage, 'the own writer’s encoding is Autobase’s')
  for (const core of [writer, byHex]) {
    t.not(core.valueEncoding, OplogMessage, 'a writer’s core decodes through the judgement')
    t.alike(c.decode(core.valueEncoding, good).node.heads, [head(1, 1)])
  }
  const dup = c.encode(OplogMessage, message([head(1, 1), head(1, 1)]))
  t.exception(() => c.decode(writer.valueEncoding, dup), /heads/, 'a bad block throws')
  t.is(store.reasonOf(key(5)), 'bad-block', 'and refuses that core here')
  for (const core of [...plain, writer, byHex]) await core.close()
  const held = store.get({ key: key(5), valueEncoding: OplogMessage })
  const kept = ns.get({ key: key(5) })
  await Promise.all([held.ready(), kept.ready()])
  await store.close()
  t.ok(held.closed, 'its own session of a writer closes')
  t.absent(kept.closed, 'the room store’s session of the same core stays open')
  t.absent(ns.closed, 'closing the session leaves the room’s store open')
  await kept.close()
})

test('should refuse a writer that floods, stop and clear its core here, and keep the room (1.0.10)', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const idA = await newIdentity()
  const dirA = await t.tmp()
  const a = await openRoom(t, swarmA, { identity: idA, dir: dirA })
  await a.room.people.setOwner()
  const idB = await newIdentity()
  const b = await openRoom(t, swarmB, { invite: await a.room.getInvite(), identity: idB })
  a.room._floodLimits = { blocksPerHour: 1, blockFloor: 50, byteFloor: 1, minMs: 1 }
  const told = new Promise((resolve) => a.room.once('writer-flooding', resolve))
  const flooded = []
  a.room.judged.on('refused', (key, reason) => reason === 'flooding' && flooded.push(key))

  await b.room.messages.addMessage('before', { at: 1 })
  await untilText(a.room, 'before')
  const evil = b4a.toString(b.room.base.local.key, 'hex')
  await a.room.guard._guardWriters()

  const ops = []
  for (let i = 0; i < 400; i++) {
    const id = String(1_000_000_000_000_000 + i) + '-0a0b0c0d'
    ops.push(Dispatch.encode('@capy/add-message', { id, text: 'x'.repeat(900), info: {} }))
  }
  await b.room.base.append(ops)
  await hasAll(a.room, b.room.base.local)

  for (let i = 0; i < 40 && !a.room.judged.isRefused(evil); i++) {
    await a.room.guard._guardWriters()
    await new Promise((r) => setTimeout(r, 50))
  }
  t.ok(flooded.includes(evil), 'the writer is refused as a flood')
  t.alike(
    await told,
    { key: evil, reason: 'flooding', identity: idB.hex },
    'the view is told whose device it is'
  )

  await a.room.messages.addMessage('after the flood', { at: 2 })
  await untilText(a.room, 'after the flood')
  const c = await b.room.messages.addMessage('b still here', { at: 3 }).then(() => 'ok')
  t.is(c, 'ok')
  await seen(a.room, b.room.base.local)
  await a.room.base.update()
  await a.room.base.update()
  t.absent(
    (await a.room.messages.getMessages()).some((one) => one.text === 'b still here'),
    'nothing more of B is read here'
  )
  t.absent(a.room.base.closing, 'the room stayed open')

  await until(a.room, async () => a.room.refusals.has(evil))
  t.alike(a.room.refusals.keys.get(evil).reason, 'flooding')
  await a.room.close()
  await a.store.close()
  const saved = JSON.parse(await fs.promises.readFile(path.join(dirA, 'refused.json'), 'utf8'))
  t.alike(Object.keys(saved.refused), [evil], 'only the writer’s key, on disk')
  const back = await openRoom(t, swarmA, { identity: idA, dir: dirA })
  t.is(back.room.judged.reasonOf(evil), 'flooding', 'refused from the start')
  await until(back.room, async () => back.room.floods.has(evil))
  t.alike(back.room.floods.get(evil), { key: evil, reason: 'flooding', identity: idB.hex })
  await b.room.messages.addMessage('b after the restart', { at: 4 })
  await seen(back.room, b.room.base.local)
  await back.room.base.update()
  t.absent(
    (await back.room.messages.getMessages()).some((one) => one.text === 'b after the restart'),
    'still nothing more of B is read here'
  )
  await back.room.messages.addMessage('a after the restart', { at: 5 })
  await untilText(back.room, 'a after the restart')

  await back.room.people.setBan(idB.key, true, await back.room.people.writersOf(idB.key))
  await back.room.close()
  await back.store.close()
  const clean = await openRoom(t, swarmA, { identity: idA, dir: dirA })
  t.absent(clean.room.refusals.has(evil), 'off the list once B is out')
  t.absent(clean.room.base.closing)
})

test('should take a long honest history on a device that joins late, and refuse a flood on an early and a late device alike (D93)', async (t) => {
  const guard = require('../workers/lib/guard')
  const saved = { ...guard.PACE }
  Object.assign(guard.PACE, { blocksPerDay: 5760, bytesPerDay: 1e12, toleranceMs: 5 * 60000 })
  t.teardown(() => Object.assign(guard.PACE, saved))
  t.timeout(120000)
  const swarms = await createSwarms(t, 4)
  const idA = await newIdentity()
  const a = await openRoom(t, swarms[0], { identity: idA })
  await a.room.people.setOwner()
  const invite = await a.room.getInvite()
  const idB = await newIdentity()
  const b = await openRoom(t, swarms[1], { invite, identity: idB })
  const start = Date.now()

  for (let i = 1; i <= 100; i++) {
    await b.room.messages.addMessage('h' + i, { at: start + i * 30000 })
  }
  const c = await openRoom(t, swarms[2], { invite, identity: await newIdentity() })
  c.room._floodLimits = { blocksPerHour: 1, blockFloor: 5, byteFloor: 1, minMs: 1 }
  const honest = b4a.toString(b.room.base.local.key, 'hex')
  for (let i = 0; i < 5; i++) await c.room.guard._guardWriters()
  await untilText(c.room, 'h100')
  for (let i = 0; i < 5; i++) {
    await c.room.guard._guardWriters()
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  t.absent(c.room.judged.isRefused(honest), 'the late device takes the honest history')
  await b.room.members.claim(b4a.alloc(32, 1), 1)

  const flood = (at) =>
    Array.from({ length: 60 }, (_, i) => {
      const id = String(at(i)).padStart(15, '0') + '-' + b4a.toString(crypto.randomBytes(4), 'hex')
      return Dispatch.encode('@capy/add-message', { id, text: 'x'.repeat(100), info: {} })
    })
  const now = Date.now()
  await b.room.base.append(flood(() => now))
  await c.room.base.append(flood((i) => start - 24 * 3600000 + i * 120000))
  const evils = [honest, b4a.toString(c.room.base.local.key, 'hex')]

  await b.room.member.close()
  await c.room.member.close()
  const d = await openRoom(t, swarms[3], { invite, identity: await newIdentity() })
  for (const one of [a, d]) {
    const deadline = performance.now() + 10000
    const refused = () => evils.every((key) => one.room.judged.isRefused(key))
    while (!refused() && performance.now() < deadline) {
      await one.room.base.update().catch(() => {})
      await one.room.guard._guardWriters()
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    t.ok(refused(), one === a ? 'the early device refuses both' : 'the late device refuses both')
  }
  t.is(d.room.judged.reasonOf(evils[1]), 'flooding')
  t.absent(d.room.judged.isRefused(b4a.toString(a.room.base.local.key, 'hex')), 'never the owner')
})

test('a flood the pace finds is refused here only while the room runs (D93)', (t) => {
  const refused = []
  const room = {
    closing: true,
    judged: { isRefused: (key) => key === 'cc' }
  }
  const guard = { room, _refuseFlood: (key) => refused.push(key) }
  RoomGuard.prototype._refuseFloods.call(guard, ['aa'])
  t.alike(refused, [], 'a room closing refuses nothing more')
  room.closing = false
  RoomGuard.prototype._refuseFloods.call(guard, ['aa', 'bb', 'cc'])
  t.alike(refused, ['aa', 'bb'], 'every writer of theirs not refused already')
  t.alike(RoomGuard.prototype._self.call({ room: { identity: null, base: null } }), {
    mine: null,
    own: null
  })
})
