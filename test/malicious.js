// A member running a modified Capy, below what Autobase checks: blocks its oplog can't
// take, Files drives whose header names someone else's core, records whose keys name cores that
// aren't theirs. What it does may only ever change what this device accepts: no honest device
// loses a room, a file or a block of its own, nor hangs, because of it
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

// Whether the room's judged store refuses a writer within `ms`, its base reading as it waits. False,
// and soon, if Autobase stopped opening writers through the room's store or let a block that
// doesn't decode fail its update (closing the base) instead of stopping that one writer
async function refusedWithin(room, key, ms = 20000) {
  const deadline = Date.now() + ms
  while (!room.judged.isRefused(key) && !room.base.closing && Date.now() < deadline) {
    await room.base.update().catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return room.judged.isRefused(key)
}

// The cores the room's judged store decodes through its judgement, by key (hex)
function judgedKeys(room) {
  const keys = new Set()
  for (const core of room.judged.sessions) {
    if (core.valueEncoding?.judged) keys.add(core.valueEncoding.judged)
  }
  return [...keys]
}

// The malicious member's hand on its own writer core: a session that appends what Autobase
// would never write. `node(last)` makes the block from the core's last one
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

// Resolves once the room's device holds every block of a member's core as it is now
async function hasAll(room, core) {
  const copy = room.store.get({ key: core.key })
  await copy.ready()
  await until(room, async () => copy.contiguousLength >= core.length)
  await copy.close()
}

// The same head twice: Autobase's 'Corrupted DAG'
function corruptDag(last) {
  const head = last.node.heads[0]
  return { ...last, node: { ...last.node, heads: [head, head] } }
}

// The attacker's own Autobase links its own bad block and fails on it, and Autobase rethrows an
// assertion as an uncaught exception (safety-catch): that device's problem (in the app, survive.js
// keeps its worker up), and in this process, which runs both members, an error the test expects
// and nothing else may raise. Returns the ones raised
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
    const theirs = expectUncaught(t, /Corrupted DAG/) // B's own Autobase, on its own block

    await b.room.messages.addMessage('before', { at: 1 })
    await untilText(a.room, 'before')

    // a real room's judged store wraps the other members' writer cores and nothing else: never this
    // device's own writer, a view, the blobs, a keys core or a Files drive, nor a core of the room's
    // own store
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
    // A's Autobase reads it as it links B's next node, through the room's judged store: the block
    // is refused as it's decoded, Autobase stops B's writer by itself and the room clears what it
    // hadn't read (so A never holds that block whole: waiting for it would wait forever). Had the
    // head it names twice been indexed already, Autobase would have dropped both copies and taken
    // the node as it is; the judgement refuses it all the same, the same on every device
    await seen(a.room, b.room.base.local)
    t.ok(await refusedWithin(a.room, evil), 'the writer is refused here')
    t.ok(refused.includes(evil), 'and the room was told')
    t.is(a.room.judged.reasonOf(evil), 'bad-block')
    t.absent(a.room.base.closing, 'Autobase stopped that writer, not the room')

    // the honest owner goes on reading and writing
    await a.room.messages.addMessage('from a, after', { at: 3 })
    await untilText(a.room, 'from a, after')
    t.absent(a.room.base.closing, 'the room stayed open')
    t.is(errors.length, 0, 'no error closed a base')
    t.comment(`the attacker’s own Autobase raised ${theirs.length} time(s) on its own block`)

    // a restart, before anyone removed B: the owner's room reads B's good blocks again and refuses
    // the same bad one (fetched again from B, since it was cleared here), named as before, for the
    // account to say once it listens (the room keeps what it said)
    await a.room.close()
    await a.store.close()
    const back = await openRoom(t, swarmA, { identity: idA, dir: dirA })
    t.ok(await refusedWithin(back.room, evil), 'refused again after a restart')
    t.is(back.room.judged.reasonOf(evil), 'bad-block', 'the same judgement')
    await until(back.room, async () => back.room.floods.has(evil))
    t.alike(back.room.floods.get(evil), { key: evil, reason: 'bad-block', identity: idB.hex })
    t.absent(back.room.base.closing, 'and the room opened')

    // the owner takes the writer out, and it counts
    const writers = await back.room.people.writersOf(idB.key)
    await back.room.people.setBan(idB.key, true, writers)
    t.ok((await back.room.people.getBanned()).has(idB.hex), 'removed')

    // and the room opens again, clean, after a restart: the owner reads its history back from its
    // own device (its message keys are on disk, as the app keeps them), with no peer online.
    // Nothing of the honest members' is lost: the owner's own message and B's good one are both here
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
  // a block whose first byte names no oplog version, then one far bigger than any operation
  await appendBytes(b.room, b4a.from([0xff, 0xff, 0xff, 0xff, 0x01]))
  await appendBytes(b.room, crypto.randomBytes(256 * 1024))
  const told = new Promise((resolve) => a.room.once('writer-flooding', resolve))
  // A reads it: it doesn't decode, so Autobase stops B's writer by itself, and the judged store
  // tells the room, which shows the person; the room goes on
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
  // what isn't a node is Autobase's business
  for (const not of [null, 7, {}, { node: null }, { node: { heads: 'x' } }]) t.is(judge(not), null)
  // heads of distinct writers, one writer at two lengths, a head without a key: taken
  t.is(judge({ node: { heads: [head(1, 1), head(2, 1)], batch: 1 } }), null)
  t.is(judge({ node: { heads: [head(1, 1), head(1, 2), null, { key: 'nope' }] } }), null)
  // the same head twice: what fails Autobase's 'Corrupted DAG'
  t.is(judge({ node: { heads: [head(1, 3), head(2, 1), head(1, 3)] } }), 'heads')

  // the store: a session of the room's, judging the cores Autobase asks for by key with its
  // encoding, and nothing else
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

  // the judged encoding: encodes as the encoding does, decodes what passes, and refuses the
  // writer at a block it doesn't, telling the room once, with every block of it from then on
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
  // a block that doesn't decode at all: Autobase would stop the writer by itself, and the room is
  // told all the same, with a plain error (never one safety-catch rethrows)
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
  // a listener that comes later hears first of the ones refused already, then of each new one
  const late = []
  store.onRefused((hex, reason) => late.push([hex, reason]))
  t.alike(late, told, 'the ones refused before it listened')
  told.length = 0
  late.length = 0
  t.ok(store.isRefused(key(9)))
  t.is(store.reasonOf(evil), 'bad-block')
  // the flood guard's refusal: the same, with its reason, and the first reason stays
  const flooder = b4a.toString(key(8), 'hex')
  store.refuse(key(8), 'flooding')
  store.refuse(flooder, 'bad-block')
  t.alike(told, [[flooder, 'flooding']])
  t.alike(late, told, 'and the late listener too')
  t.exception(() => c.decode(judged(OplogMessage, flooder, store), good), /flooding/)
  t.is(store.reasonOf(flooder), 'flooding')
  t.is(store.reasonOf(key(7)), null)
  t.absent(store.isRefused(b4a.toString(key(7), 'hex')))
  // another session judges for itself: nothing refused here is refused there
  const other = new JudgedStore(ns)
  t.absent(other.isRefused(evil))
  t.alike(c.decode(judged(OplogMessage, evil, other), good).node.heads, [head(1, 1)])
  await other.close()

  // the cores: those Autobase asks for by key with its encoding decode through the judgement,
  // nothing else does (a Hypercore takes its encoding as it opens)
  const plain = [
    store.get(key(4)),
    store.get(b4a.toString(key(4), 'hex')),
    store.get({ key: key(4) }),
    store.get({ name: 'view', valueEncoding: OplogMessage }),
    store.get({ key: key(4), valueEncoding: 'json' }),
    store.get({ key: key(3), valueEncoding: OplogMessage }) // this device's own writer
  ]
  // a writer's core, asked for by key with Autobase's encoding (by buffer and by hex), decodes
  // through the judgement; a good block passes, a bad one throws and refuses that core here
  const writer = store.get({ key: key(5), valueEncoding: OplogMessage, writable: false })
  const byHex = store.get({ key: b4a.toString(key(6), 'hex'), valueEncoding: OplogMessage })
  for (const core of [...plain, writer, byHex]) await core.ready()
  for (const core of plain.slice(0, 3)) t.is(core.valueEncoding, null, 'no encoding asked for')
  t.is(plain[3].valueEncoding, OplogMessage, 'a core by name is as it came')
  // a string valueEncoding by key is left unwrapped: decoding through it never refuses the core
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
  // closing it closes what it opened, and nothing of the room's store: the same core, open there
  // too, stays open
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
  // this device judges a flood at a tiny rate, for the test
  a.room._floodLimits = { blocksPerHour: 1, blockFloor: 50, byteFloor: 1, minMs: 1 }
  const told = new Promise((resolve) => a.room.once('writer-flooding', resolve))
  const flooded = []
  a.room.judged.on('refused', (key, reason) => reason === 'flooding' && flooded.push(key))

  await b.room.messages.addMessage('before', { at: 1 })
  await untilText(a.room, 'before')
  const evil = b4a.toString(b.room.base.local.key, 'hex')
  await a.room.guard._guardWriters() // baseline, before the flood

  // B appends many valid blocks to its own writer core, as a modified app filling disks would
  // (valid oplog ops Autobase links fine — so this is a flood, not a block it can't read)
  const ops = []
  for (let i = 0; i < 400; i++) {
    const id = String(1_000_000_000_000_000 + i) + '-0a0b0c0d'
    ops.push(Dispatch.encode('@capy/add-message', { id, text: 'x'.repeat(900), info: {} }))
  }
  await b.room.base.append(ops)
  await hasAll(a.room, b.room.base.local)

  // the baseline was set before the flood, so this measures the 400 blocks that just arrived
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

  // the room keeps working for the honest ones
  await a.room.messages.addMessage('after the flood', { at: 2 })
  await untilText(a.room, 'after the flood')
  // B still writes on its own device, and this device reads no further block of it: its next
  // one is refused as Autobase decodes it (or cleared before it's read), never applied here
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

  // the refusal is kept on this device (a file of its own, nothing replicates it) and lasts a
  // restart: the room opens with B refused, Autobase stops B at its first block, and the person
  // is shown again; the growth the guard watches starts over at each open, so it couldn't tell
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

  // the owner takes B out: nothing reads B's core any more, so the next open drops it
  await back.room.people.setBan(idB.key, true, await back.room.people.writersOf(idB.key))
  await back.room.close()
  await back.store.close()
  const clean = await openRoom(t, swarmA, { identity: idA, dir: dirA })
  t.absent(clean.room.refusals.has(evil), 'off the list once B is out')
  t.absent(clean.room.base.closing)
})

// How fast someone writes is judged by the room's log, the same on every device
test('should take a long honest history on a device that joins late, and refuse a flood on an early and a late device alike (D93)', async (t) => {
  const guard = require('../workers/lib/guard')
  // a block every 15 s, and a burst of 20 at once, for the test (restored after)
  const saved = { ...guard.PACE }
  Object.assign(guard.PACE, { blocksPerDay: 5760, bytesPerDay: 1e12, toleranceMs: 5 * 60000 })
  t.teardown(() => Object.assign(guard.PACE, saved))
  t.timeout(120000) // four devices, two of them joining by invite
  const swarms = await createSwarms(t, 4)
  const idA = await newIdentity()
  const a = await openRoom(t, swarms[0], { identity: idA })
  await a.room.people.setOwner() // the first time signed in the room: its beginning
  const invite = await a.room.getInvite()
  const idB = await newIdentity()
  const b = await openRoom(t, swarms[1], { invite, identity: idB })
  const start = Date.now()

  // B's history: 100 messages over 50 minutes by their times, half the pace allowed (written here
  // in a moment, as a device back from offline sends what it wrote)
  for (let i = 1; i <= 100; i++) {
    await b.room.messages.addMessage('h' + i, { at: start + i * 30000 })
  }
  // C joins after it, its own look at growth as tight as can be: the history all arrives at once
  const c = await openRoom(t, swarms[2], { invite, identity: await newIdentity() })
  c.room._floodLimits = { blocksPerHour: 1, blockFloor: 5, byteFloor: 1, minMs: 1 }
  const honest = b4a.toString(b.room.base.local.key, 'hex')
  for (let i = 0; i < 5; i++) await c.room.guard._guardWriters() // as it takes the history in
  await untilText(c.room, 'h100')
  for (let i = 0; i < 5; i++) {
    await c.room.guard._guardWriters()
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  t.absent(c.room.judged.isRefused(honest), 'the late device takes the honest history')
  // B's device says which of B's devices its writer is, as each device of an identity does:
  // the pace names a writer by its claim too, not only by the join it came in with
  await b.room.members.claim(b4a.alloc(32, 1), 1)

  // then two flood: B at one moment (no lie: a burst), and C, its app changed, with a history dated
  // before the room began, spread at an honest pace (a lie that would buy it time)
  const flood = (at) =>
    Array.from({ length: 60 }, (_, i) => {
      const id = String(at(i)).padStart(15, '0') + '-' + b4a.toString(crypto.randomBytes(4), 'hex')
      return Dispatch.encode('@capy/add-message', { id, text: 'x'.repeat(100), info: {} })
    })
  const now = Date.now()
  await b.room.base.append(flood(() => now))
  await c.room.base.append(flood((i) => start - 24 * 3600000 + i * 120000))
  const evils = [honest, b4a.toString(c.room.base.local.key, 'hex')]

  // A watches it come (and stops reading it partway, so it never holds it all); D joins after,
  // its own look at growth as the app has it (a flood of 60 is far under its floors): what
  // refuses them on both is their pace, from the log alone. The owner lets D in (a device that
  // refuses whoever answered its join takes nothing of theirs, their add-writer included)
  await b.room.member.close()
  await c.room.member.close()
  const d = await openRoom(t, swarms[3], { invite, identity: await newIdentity() })
  for (const one of [a, d]) {
    const deadline = Date.now() + 10000
    const refused = () => evils.every((key) => one.room.judged.isRefused(key))
    while (!refused() && Date.now() < deadline) {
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
  // what this device is: its person and its writer, which no pace of theirs refuses
  t.alike(RoomGuard.prototype._self.call({ room: { identity: null, base: null } }), {
    mine: null,
    own: null
  })
})
