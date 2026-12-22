const { performance } = require('perf_hooks')
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Autobase = require('autobase')
const BlindPairing = require('blind-pairing')
const EventEmitter = require('events')
const Room = require('../workers/lib/room')
const Dispatch = require('../spec/dispatch')
const { KeyStore } = require('../workers/lib/shred')
const { Identity, generateWords, bootstrapFor, signable } = require('../workers/lib/identity')
const { isWriter } = require('../workers/lib/keybox')
const { LightWriters, EVERY, TRIES, MAX, PER_PERSON, LOOK } = require('../workers/lib/lightwriters')
const { createSwarms, newIdentity, storage } = require('./helpers')

const SLOW = { timeout: 120000 }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const hex = (buffer) => b4a.toString(buffer, 'hex')

async function until(fn, what = 'it', ms = 30000) {
  const start = performance.now()
  while (!(await fn())) {
    if (performance.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await sleep(5)
  }
  return performance.now() - start
}

async function openRoom(t, swarm, { invite, identity } = {}) {
  const dir = await storage(t)
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const room = new Room(store, swarm, { invite, identity, keys: new KeyStore(dir + '-keys.json') })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  return { room, store }
}

async function gatewayFor(t, stores) {
  const held = new Corestore(await t.tmp())
  const streams = []
  for (const store of stores) {
    const a = store.replicate(true)
    const b = held.replicate(false)
    a.pipe(b).pipe(a)
    streams.push(a, b)
  }
  t.teardown(async () => {
    for (const stream of streams) stream.destroy()
    await held.close()
  })
  return held
}

async function roomWithWatch(t) {
  const swarms = await createSwarms(t, 2)
  const ana = await newIdentity()
  const words = generateWords()
  const bo = await Identity.from(words)
  const A = await openRoom(t, swarms[0], { identity: ana })
  await A.room.people.setOwner()
  const invite = await A.room.getInvite()
  const B = await openRoom(t, swarms[1], { invite, identity: bo })
  const gateway = await gatewayFor(t, [A.store, B.store])

  const device = crypto.keyPair()
  const lineage = await bootstrapFor(words, device.publicKey, [bo.lineage])
  const watch = Identity.fromDevice({
    identity: bo.key,
    publicKey: device.publicKey,
    secretKey: device.secretKey,
    proof: lineage,
    pairingSecret: bo.pairingSecret
  })
  const core = gateway.get({
    keyPair: crypto.keyPair(),
    encryption: { key: A.room.base.encryptionKey }
  })
  await core.ready()
  const { invite: bytes } = await A.room.base.view.findOne('@capy/invites', {})
  const topic = hex(BlindPairing.decodeInvite(bytes).discoveryKey)
  const proof = watch.sign(signable.join(topic, { writer: core.key }))
  await B.room.members.addWriter(core.key, { identity: bo.key, proof })
  await B.room.members.claim(crypto.randomBytes(32), 1)
  for (const { room } of [A, B]) {
    await until(() => isWriter(room.base, core.key), 'its writer')
    const claimed = { key: B.room.base.local.key }
    await until(() => room.base.view.get('@capy/claims', claimed), 'Bo’s claim')
  }
  return { A, B, ana, bo, watch, lineage, core }
}

const keysCores = new Map()
function prekeyBlock(room, watch, writer) {
  if (!keysCores.has(hex(writer))) keysCores.set(hex(writer), crypto.randomBytes(32))
  const data = {
    writer,
    prekey: crypto.encryptionKeyPair().publicKey,
    core: keysCores.get(hex(writer)),
    at: Date.now(),
    key: watch.key
  }
  data.proof = watch.sign(signable.prekey(room.hex, data))
  return { data, block: Autobase.encodeValue(Dispatch.encode('@capy/set-prekey', data)) }
}

const prekeyOf = (room, writer) => room.base.view.get('@capy/prekeys', { writer })

test(
  'should take in a watch’s block within 2 s, with nobody hinting it by hand',
  SLOW,
  async (t) => {
    const { A, B, watch, core } = await roomWithWatch(t)
    const key = hex(core.key)
    for (const { room } of [A, B]) {
      await until(() => room.lightWriters.keys().includes(key), 'the watch’s writer held')
    }
    t.alike(
      A.room.lightWriters.keys(),
      [key],
      'only the watch’s: the members’ devices claim theirs'
    )
    t.ok(A.room.base.isIndexer && !B.room.base.isIndexer)
    await sleep(1500)

    const { data, block } = prekeyBlock(A.room, watch, core.key)
    const sent = performance.now()
    await core.append(block)
    const atAna = await until(() => prekeyOf(A.room, core.key), 'its prekey at Ana’s', 2000)
    const atBo = await until(() => prekeyOf(B.room, core.key), 'its prekey at Bo’s', 2000 - atAna)
    t.comment(
      `applied at Ana's (the indexer) in ${atAna} ms, at Bo's ${performance.now() - sent} ms`
    )
    t.ok(atAna + atBo < 2000)
    t.alike((await prekeyOf(B.room, core.key)).prekey, data.prekey)
    // its ack resolves after the block it acks may already be applied everywhere
    await until(() => A.room.lightWriters.acks > 0, 'its ack')
    t.ok(A.room.lightWriters.hints > 0, 'the indexer hints and acks')
    t.ok(B.room.lightWriters.hints > 0 && B.room.lightWriters.acks === 0, 'a member only hints')

    await sleep(1500)
    const hints = A.room.lightWriters.hints
    const next = prekeyBlock(A.room, watch, core.key)
    await core.append(next.block)
    const again = await until(
      async () => b4a.equals((await prekeyOf(A.room, core.key)).prekey, next.data.prekey),
      'its next prekey',
      2000
    )
    t.comment(`the next one at Ana's in ${again} ms`)
    t.ok(A.room.lightWriters.hints - hints <= 3, 'a hint or two for one block, never a loop')
  }
)

function open(store, key) {
  return new Autobase(store, key, {
    ackInterval: 0,
    valueEncoding: 'json',
    open: (store) => store.get('view', { valueEncoding: 'json' }),
    apply: async (nodes, view, host) => {
      for (const { value } of nodes) {
        if (value.add) await host.addWriter(b4a.from(value.add, 'hex'), { indexer: false })
        else await view.append(value)
      }
    }
  })
}

async function coreBelow(store, key) {
  for (;;) {
    const core = store.get({ keyPair: crypto.keyPair() })
    await core.ready()
    if (b4a.compare(core.key, key) < 0) return core
    await core.close()
  }
}

test(
  'should apply a light writer’s first block linked to the one that added it, at a member who joins later',
  SLOW,
  async (t) => {
    const stores = []
    for (let i = 0; i < 4; i++) stores.push(new Corestore(await t.tmp()))
    for (let i = 0; i < stores.length; i++) {
      for (let j = i + 1; j < stores.length; j++) {
        const a = stores[i].replicate(true)
        a.pipe(stores[j].replicate(false)).pipe(a)
      }
    }
    const [ana, bo, wrist, cy] = stores
    const A = open(ana)
    await A.ready()
    const B = open(bo, A.key)
    await B.ready()
    const C = open(cy, A.key)
    t.teardown(async () => {
      for (const base of [A, B, C]) await base.close()
      for (const store of stores) await store.close()
    })
    await A.append({ add: hex(B.local.key) })
    await until(async () => (await B.update(), B.writable), 'Bo a writer')
    // a key below its adder's: unlinked, the indexer orders its block first and skips it
    const core = await coreBelow(wrist, B.local.key)
    const length = await B.append({ add: hex(core.key) })
    await until(async () => (await A.update(), await A.system.get(core.key)), 'its writer at Ana’s')
    const heads = [{ key: B.local.key, length }]
    await core.append(Autobase.encodeValue(b4a.from(JSON.stringify({ said: 'hi' })), { heads }))
    const applied = (base) => async () => {
      base.hintWakeup([{ key: core.key, length: 1 }])
      await base.update()
      return (await base.system.get(core.key))?.length === 1
    }
    await until(applied(A), 'its block at Ana’s')
    await A.ack()
    await until(async () => (await A.update(), A.indexedLength === A.length), 'Ana indexed')
    await C.ready()
    await until(applied(C), 'its block at Cy’s')
    t.is((await A.system.get(core.key)).length, 1, 'and still at Ana’s once indexed')
  }
)

test('should let a removed watch go, and refuse its blocks as before', SLOW, async (t) => {
  const { A, B, watch, lineage, core } = await roomWithWatch(t)
  const key = hex(core.key)
  await until(() => A.room.lightWriters.keys().includes(key), 'held')
  const first = prekeyBlock(A.room, watch, core.key)
  await core.append(first.block)
  await until(() => prekeyOf(A.room, core.key), 'its first prekey', 2000)

  await B.room.members.revokeDevice(crypto.randomBytes(32), lineage, Date.now())
  for (const { room } of [A, B]) {
    await until(() => !room.lightWriters.keys().includes(key), 'let go', 10000)
  }
  t.pass('no device holds or wakes it any more')
  await until(async () => {
    await A.room.base.ack()
    return A.room.base.indexedLength === A.room.base.length
  }, 'indexed')
  const next = prekeyBlock(A.room, watch, core.key)
  await core.append(next.block)
  const held = A.room.store.get({ key: core.key })
  await held.ready()
  await until(async () => {
    A.room.base.hintWakeup([{ key: core.key, length: held.length }])
    await A.room.base.ack()
    return (await A.room.base.system.get(core.key)).length === 2
  }, 'its block in')
  await held.close()
  t.alike((await prekeyOf(A.room, core.key)).prekey, first.data.prekey, 'its new prekey refused')
})

function fakeCore(length = 0) {
  return Object.assign(new EventEmitter(), {
    length,
    closed: false,
    ready: async () => {},
    close: async function () {
      this.closed = true
    }
  })
}

function fakeRoom({ writers = [], claims = [], system = {}, indexer = false } = {}) {
  const own = crypto.randomBytes(32)
  const cores = new Map()
  const base = {
    local: { key: own },
    isIndexer: indexer,
    hinted: [],
    acked: 0,
    view: {
      async *find() {
        yield* writers
      },
      findOne: async (name, { gte }) => (claims.some((one) => b4a.equals(one, gte.key)) ? {} : null)
    },
    system: {
      get: async (key) => (hex(key) in system ? system[hex(key)] : null)
    },
    hintWakeup(hints) {
      base.hinted.push(...hints)
    },
    async ack() {
      base.acked++
    }
  }
  const store = {
    get: ({ key }) => {
      if (!cores.has(hex(key))) cores.set(hex(key), fakeCore())
      return cores.get(hex(key))
    }
  }
  return { base, store, cores, own }
}

const writer = (identity = crypto.randomBytes(32)) => ({ key: crypto.randomBytes(32), identity })
const plain = { length: 0, isRemoved: false, isIndexer: false }

test('should hold only unclaimed, signed, plain writers, a few of each person’s', async (t) => {
  t.is(EVERY, 200)
  t.is(TRIES, 100)
  t.is(MAX, 32)
  t.is(PER_PERSON, 4)
  t.is(LOOK, 1000)
  const bo = crypto.randomBytes(32)
  const ok = writer(bo)
  const claimed = writer()
  const anonymous = { key: crypto.randomBytes(32), identity: null }
  const removed = writer()
  const indexer = writer()
  const unknown = writer()
  const unsigned = writer()
  const refused = writer()
  const many = Array.from({ length: 5 }, () => writer(bo))
  const { base, store } = fakeRoom({
    writers: [ok, claimed, anonymous, removed, indexer, unknown, unsigned, refused, ...many],
    claims: [claimed.key],
    system: Object.fromEntries(
      [ok, claimed, unsigned, refused, ...many]
        .map((one) => [hex(one.key), plain])
        .concat([
          [hex(removed.key), { ...plain, isRemoved: true }],
          [hex(indexer.key), { ...plain, isIndexer: true }]
        ])
    )
  })
  const own = { key: base.local.key, identity: bo }
  base.view.find = async function* () {
    yield* [own, ok, claimed, anonymous, removed, indexer, unknown, unsigned, refused, ...many]
  }
  const lights = new LightWriters(base, store, {
    signed: async (view, data) => data !== unsigned,
    refused: (key) => key === hex(refused.key)
  })
  const want = await lights.candidates()
  t.alike(
    [...want.keys()],
    [ok, ...many.slice(0, 3)].map((one) => hex(one.key)),
    'Bo’s first four, never the others'
  )
  const capped = new LightWriters(base, store, { signed: async () => true, max: 2 })
  t.is((await capped.candidates()).size, 2, 'MAX a room')
  await lights.close()
  t.is((await lights.candidates()).size, 0, 'none once closed')
})

test('should hint each append until the system has it, at most every EVERY ms', async (t) => {
  const watch = writer()
  const state = { ...plain }
  const system = { [hex(watch.key)]: state }
  const { base, store, cores } = fakeRoom({ writers: [watch], system })
  const lights = new LightWriters(base, store, { signed: async () => true, every: 50, look: 0 })
  lights.update()
  lights.update()
  await until(() => lights.keys().length === 1, 'held')
  const core = cores.get(hex(watch.key))
  await sleep(20)
  t.is(base.hinted.length, 0, 'nothing to hint at length 0')

  core.length = 1
  core.emit('append')
  core.emit('append')
  await sleep(10)
  t.alike(base.hinted, [{ key: watch.key, length: 1 }], 'at once')
  await sleep(120)
  t.ok(base.hinted.length >= 2 && base.hinted.length <= 4, 'then every 50 ms while it’s behind')
  t.is(base.acked, 0, 'not an indexer: no ack')
  state.length = 1
  await sleep(80)
  const count = base.hinted.length
  await sleep(120)
  t.is(base.hinted.length, count, 'caught up: no more')

  core.length = 2
  state.isRemoved = true
  core.emit('append')
  await sleep(80)
  t.is(base.hinted.length, count)
  delete system[hex(watch.key)]
  core.emit('append')
  await sleep(80)
  t.is(base.hinted.length, count)
  await lights.close()
  t.ok(core.closed, 'its core let go at the close')
  lights.update()
  core.emit('append')
  await sleep(80)
  t.is(base.hinted.length, count)
})

test('should ack after each hint on an indexer, and give up after TRIES', async (t) => {
  const watch = writer()
  const { base, store, cores } = fakeRoom({
    writers: [watch],
    system: { [hex(watch.key)]: { ...plain } },
    indexer: true
  })
  const lights = new LightWriters(base, store, {
    signed: async () => true,
    every: 5,
    tries: 3,
    look: 0
  })
  await lights._look()
  const core = cores.get(hex(watch.key))
  core.length = 1
  core.emit('append')
  await sleep(100)
  t.is(base.hinted.length, 3, 'TRIES hints, the block never coming')
  t.is(base.acked, 3, 'an ack after each')
  core.emit('append')
  await sleep(100)
  t.is(base.hinted.length, 6, 'the next append starts again')
  await lights.close()
})

test('should let go of a writer that stops being one, or that this device refuses', async (t) => {
  const watch = writer()
  const other = writer()
  const writers = [watch, other]
  const state = { [hex(watch.key)]: { ...plain }, [hex(other.key)]: { ...plain } }
  const { base, store, cores } = fakeRoom({ writers, system: state })
  const refused = new Set()
  const lights = new LightWriters(base, store, {
    signed: async () => true,
    refused: (key) => refused.has(key),
    every: 30,
    look: 20
  })
  await lights._look()
  t.is(lights.keys().length, 2)

  const core = cores.get(hex(watch.key))
  core.length = 1
  core.emit('append')
  await sleep(5)
  refused.add(hex(watch.key))
  await sleep(60)
  t.is(base.hinted.length, 1)
  lights.update()
  await sleep(30)
  const looking = lights._look()
  lights._look()
  await looking
  t.alike(lights.keys(), [hex(other.key)])
  t.ok(core.closed)
  await sleep(40)

  const second = cores.get(hex(other.key))
  second.length = 1
  second.emit('append')
  await sleep(5)
  writers.length = 0
  await lights._look()
  await sleep(60)
  t.is(base.hinted.length, 2, 'one hint, then let go')
  t.is(lights.keys().length, 0)
  await lights.close()

  const broken = new LightWriters(base, store, { signed: async () => true, look: 0 })
  base.view.find = async function* () {
    yield* []
    throw new Error('closed')
  }
  broken.update()
  await sleep(20)
  t.is(broken.keys().length, 0)
  await broken.close()
})

test('should close while a hint waits, and hold nothing it found as it closed', async (t) => {
  const watch = writer()
  const state = { ...plain }
  const { base, store, cores } = fakeRoom({ writers: [watch], system: { [hex(watch.key)]: state } })
  const lights = new LightWriters(base, store, { signed: async () => true, every: 1000 })
  await lights._look()
  const core = cores.get(hex(watch.key))
  core.length = 1
  core.emit('append')
  await sleep(5)
  core.emit('append')
  const closing = lights.close()
  await closing
  await sleep(10)
  t.is(base.hinted.length, 1, 'the wait ends with the close, and no hint follows')

  const late = new LightWriters(base, store, { signed: async () => true })
  const candidates = late.candidates.bind(late)
  late.candidates = async () => {
    const want = await candidates()
    late.closed = true
    return want
  }
  await late._look()
  t.is(late.keys().length, 0)
})
