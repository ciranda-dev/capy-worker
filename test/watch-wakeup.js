const { performance } = require('perf_hooks')
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const DHT = require('hyperdht')
const IdEnc = require('hypercore-id-encoding')
const Autobase = require('autobase')
const BlindPeer = require('blind-peer')
const BlindPeering = require('blind-peering')
const BlindPairing = require('blind-pairing')
const ProtomuxWakeup = require('protomux-wakeup')
const Room = require('../workers/lib/room')
const Mirror = require('../workers/lib/blind')
const Dispatch = require('../spec/dispatch')
const { KeyStore } = require('../workers/lib/shred')
const { PreKeys, isWriter } = require('../workers/lib/keybox')
const { Identity, generateWords, bootstrapFor, signable } = require('../workers/lib/identity')
const { createSwarms, newIdentity, storage } = require('./helpers')

const SLOW = { timeout: 180000 }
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

async function startBlindPeer(t, bootstrap) {
  const swarm = new Hyperswarm({ dht: new DHT({ bootstrap, host: '127.0.0.1' }) })
  const peer = new BlindPeer(await t.tmp(), { swarm })
  const records = []
  peer.on('add-new-core', (record) => records.push(record))
  await peer.listen()
  t.teardown(async () => {
    await peer.close()
    await swarm.destroy()
  })
  return { peer, records, key: IdEnc.normalize(peer.publicKey) }
}

async function device(t, swarm, keys, { invite, identity } = {}) {
  const dir = await storage(t)
  const store = new Corestore(dir)
  const wakeup = new ProtomuxWakeup()
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (store.closing) return
    store.replicate(connection)
    wakeup.addStream(connection)
  })
  const mirror = new Mirror(swarm.dht, store.namespace('blind-peering'), { keys, wakeup })
  const room = new Room(store.namespace('room'), swarm, {
    invite,
    identity,
    wakeup,
    keys: new KeyStore(dir + '-keys.json'),
    prekeys: new PreKeys(dir + '-prekeys.json')
  })
  t.teardown(async () => {
    await mirror.close()
    await room.close()
    await store.close()
    wakeup.destroy()
  })
  await room.ready()
  await mirror.addRoom(room)
  return { room, store, mirror, wakeup }
}

async function gateway(t, bootstrap, keys) {
  const store = new Corestore(await t.tmp())
  const dht = new DHT({ bootstrap, host: '127.0.0.1' })
  const peering = new BlindPeering(dht, store.namespace('blind-peering'), {
    keys,
    pick: keys.length,
    skipConnectionMetadata: true
  })
  t.teardown(async () => {
    await peering.close()
    await store.close()
    await dht.destroy()
  })
  return {
    store,
    async append(core, block) {
      await core.append(block)
      peering.addCoreBackground(core, { priority: 1, announce: false })
    }
  }
}

async function roomWithWatch(t, { lights = true } = {}) {
  const swarms = await createSwarms(t, 2)
  const blind = await startBlindPeer(t, swarms.bootstrap)
  const keys = [blind.key]
  const ana = await newIdentity()
  const words = generateWords()
  const bo = await Identity.from(words)
  const A = await device(t, swarms[0], keys, { identity: ana })
  await A.room.people.setOwner()
  const B = await device(t, swarms[1], keys, { invite: await A.room.getInvite(), identity: bo })
  if (!lights) for (const { room } of [A, B]) await room.lightWriters.close()
  const G = await gateway(t, swarms.bootstrap, keys)
  const pair = crypto.keyPair()
  const watch = Identity.fromDevice({
    identity: bo.key,
    publicKey: pair.publicKey,
    secretKey: pair.secretKey,
    proof: await bootstrapFor(words, pair.publicKey, [bo.lineage]),
    pairingSecret: bo.pairingSecret
  })
  const core = G.store.get({
    keyPair: crypto.keyPair(),
    encryption: { key: A.room.base.encryptionKey }
  })
  await core.ready()
  const { invite } = await A.room.base.view.findOne('@capy/invites', {})
  const topic = hex(BlindPairing.decodeInvite(invite).discoveryKey)
  await B.room.members.addWriter(core.key, {
    identity: bo.key,
    proof: watch.sign(signable.join(topic, { writer: core.key }))
  })
  const filed = await B.mirror.fileWatchWriter(B.room, core.key)
  if (lights) await B.room.members.claim(crypto.randomBytes(32), 1)
  for (const { room } of [A, B]) await until(() => isWriter(room.base, core.key), 'its writer')
  await until(() => blind.records.some((one) => b4a.equals(one.key, core.key)), 'its record')
  const record = blind.records.find((one) => b4a.equals(one.key, core.key))
  await sleep(1500)
  const data = {
    writer: core.key,
    prekey: crypto.encryptionKeyPair().publicKey,
    core: crypto.randomBytes(32),
    at: Date.now(),
    key: bo.key
  }
  data.proof = watch.sign(signable.prekey(A.room.hex, data))
  const block = Autobase.encodeValue(Dispatch.encode('@capy/set-prekey', data))
  return { A, B, G, blind, core, filed, record, data, block }
}

const prekeyOf = (room, writer) => room.base.view.get('@capy/prekeys', { writer })

test(
  'should apply a watch’s block through the blind peer, the gateway never meeting a member',
  SLOW,
  async (t) => {
    const { A, B, G, core, filed, record, data, block } = await roomWithWatch(t)
    t.is(filed, true, 'filed with the blind peer')
    t.alike(record.referrer, A.room.base.key, 'under the room, before the gateway filed it')
    const sent = performance.now()
    await G.append(core, block)
    const atAna = await until(() => prekeyOf(A.room, core.key), 'its prekey at Ana’s', 2000)
    const atBo = await until(() => prekeyOf(B.room, core.key), 'its prekey at Bo’s', 2000)
    t.comment(
      `through the blind peer: at Ana's ${atAna} ms, at Bo's ${performance.now() - sent} ms`
    )
    t.ok(atAna + atBo < 2000, 'within 2 s at both')
    t.alike((await prekeyOf(B.room, core.key)).prekey, data.prekey)
  }
)

test('should carry the blind peer’s wakeup to the room’s Autobase', SLOW, async (t) => {
  const { A, B, G, blind, core, block } = await roomWithWatch(t, { lights: false })
  t.is(A.room.base.wakeupProtocol, A.wakeup, 'the room’s Autobase on the worker’s wakeup')
  t.ok(blind.peer.wakeup.stats.wireAnnounce.tx > 0, 'the blind peer announced the watch’s writer')
  for (const { wakeup } of [A, B]) {
    t.ok(wakeup.stats.wireAnnounce.rx > 0, 'and the members heard it')
  }
  await G.append(core, block)
  const applied = await until(() => prekeyOf(A.room, core.key), 'applied', 3000).catch(() => -1)
  t.comment(applied < 0 ? 'its block not applied in 3 s on that alone' : `applied in ${applied} ms`)
})

test(
  'should file a watch’s writer only where it may, and not wait for a blind peer away',
  SLOW,
  async (t) => {
    const swarms = await createSwarms(t, 1)
    const away = IdEnc.normalize(crypto.randomBytes(32))
    const D = await device(t, swarms[0], [away], { identity: await newIdentity() })
    const key = crypto.randomBytes(32)
    const start = performance.now()
    t.is(await D.mirror.fileWatchWriter(D.room, key, { wait: 200 }), false, 'not reached')
    t.ok(performance.now() - start < 2000)
    t.ok(
      [...D.mirror.cores.values()].some(
        (opts) => opts.referrer && b4a.equals(opts.referrer, D.room.base.key)
      )
    )
    const none = new Mirror(swarms[0].dht, D.store.namespace('none'))
    t.is(await none.fileWatchWriter(D.room, crypto.randomBytes(32)), true)
    t.is(none.cores.size, 1)
    const skipping = new Mirror(swarms[0].dht, D.store.namespace('skip'), { skip: () => true })
    t.is(await skipping.fileWatchWriter(D.room, crypto.randomBytes(32)), false)
    await none.close()
    t.is(await none.fileWatchWriter(D.room, crypto.randomBytes(32)), false)
    const closing = new Mirror(swarms[0].dht, D.store.namespace('closing'), { keys: [away] })
    const asked = performance.now()
    const filing = closing.fileWatchWriter(D.room, crypto.randomBytes(32), { wait: 5000 })
    await sleep(50)
    await closing.close()
    await filing
    t.ok(performance.now() - asked < 5000, 'not its whole wait')
    t.is(D.mirror.wakeup instanceof ProtomuxWakeup, true, 'the mirror keeps the worker’s wakeup')
  }
)
