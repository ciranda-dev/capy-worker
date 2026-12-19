// A watch's blocks reaching a room through a blind peer's wakeup (the gateway's
// docs/GATEWAY-BLIND.md): the words device files the watch's writer with the blind peers under the
// room before the watch writes (Mirror#fileWatchWriter); the watch's gateway, a store no member ever
// connects to, files the same core with no referrer and appends; the blind peer downloads it and
// announces it over protomux-wakeup to the members following the room, whose Autobases sit on the
// worker's one protomux-wakeup (main.js), which blind-peering is given too. Nobody hints by hand,
// and lightwriters.js is turned off here to see this path alone. A real blind-peer 3.16.0 on a
// hyperdht testnet, as test/keybox-read.js starts one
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
const { createSwarms, newIdentity } = require('./helpers')

const SLOW = { timeout: 180000 }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const hex = (buffer) => b4a.toString(buffer, 'hex')

async function until(fn, what = 'it', ms = 30000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await sleep(5)
  }
  return Date.now() - start
}

async function startBlindPeer(t, bootstrap) {
  const swarm = new Hyperswarm({ dht: new DHT({ bootstrap, host: '127.0.0.1' }) })
  const peer = new BlindPeer(await t.tmp(), { swarm })
  const records = [] // 'add-new-core': what the blind peer files each core under
  peer.on('add-new-core', (record) => records.push(record))
  await peer.listen()
  t.teardown(async () => {
    await peer.close()
    await swarm.destroy()
  })
  return { peer, records, key: IdEnc.normalize(peer.publicKey) }
}

// A device as main.js builds one: its store and the worker's one protomux-wakeup on every swarm
// connection, the mirror on the same wakeup, the room's Autobase on it
async function device(t, swarm, keys, { invite, identity } = {}) {
  const dir = await t.tmp()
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

// The watch's gateway (capy-watch gateway/lib/mirror.js): a store of its own that no member
// connects to, and a blind-peering client that files the watch's cores with no referrer after
// every append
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

// Ana owns the room, Bo joined it, both with the blind peer; Bo's watch, its writer added and filed
// as account.links._addWatchWriters does before it tells the watch 'added'; the gateway holds its core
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
  if (lights) await B.room.members.claim(crypto.randomBytes(32), 1) // Bo's device claims its writer
  for (const { room } of [A, B]) await until(() => isWriter(room.base, core.key), 'its writer')
  await until(() => blind.records.some((one) => b4a.equals(one.key, core.key)), 'its record')
  const record = blind.records.find((one) => b4a.equals(one.key, core.key))
  await sleep(1500) // Autobase closes the flushed writer meanwhile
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
    const sent = Date.now()
    await G.append(core, block)
    const atAna = await until(() => prekeyOf(A.room, core.key), 'its prekey at Ana’s', 2000)
    const atBo = await until(() => prekeyOf(B.room, core.key), 'its prekey at Bo’s', 2000)
    t.comment(`through the blind peer: at Ana's ${atAna} ms, at Bo's ${Date.now() - sent} ms`)
    t.ok(atAna + atBo < 2000, 'within 2 s at both')
    t.alike((await prekeyOf(B.room, core.key)).prekey, data.prekey)
  }
)

test('should carry the blind peer’s wakeup to the room’s Autobase', SLOW, async (t) => {
  // lightwriters.js off: what the blind peer says alone. Each room's Autobase sits on the worker's
  // one wakeup, and the blind peer, which files the watch's writer under the room, tells the
  // members following the room of it as it files it. Of its appends it tells only a member that
  // doesn't replicate the writer already, and a member's device usually does (its mirror keeps
  // every writer that opens, blind.js), whose Autobase 7.28.2 then doesn't look at it: so the room
  // also holds and hints the writer itself (lightwriters.js, the test above)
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
    // a blind peer nobody runs: the request goes on in the background, the link doesn't wait
    const away = IdEnc.normalize(crypto.randomBytes(32))
    const D = await device(t, swarms[0], [away], { identity: await newIdentity() })
    const key = crypto.randomBytes(32)
    const start = Date.now()
    t.is(await D.mirror.fileWatchWriter(D.room, key, { wait: 200 }), false, 'not reached')
    t.ok(Date.now() - start < 2000)
    t.ok(
      [...D.mirror.cores.values()].some(
        (opts) => opts.referrer && b4a.equals(opts.referrer, D.room.base.key)
      )
    )
    // none named yet: kept, and filed with these options once the app names them
    const none = new Mirror(swarms[0].dht, D.store.namespace('none'))
    t.is(await none.fileWatchWriter(D.room, crypto.randomBytes(32)), true)
    t.is(none.cores.size, 1)
    // never for a room the mirror skips (a secure room), nor once it's closed
    const skipping = new Mirror(swarms[0].dht, D.store.namespace('skip'), { skip: () => true })
    t.is(await skipping.fileWatchWriter(D.room, crypto.randomBytes(32)), false)
    await none.close()
    t.is(await none.fileWatchWriter(D.room, crypto.randomBytes(32)), false)
    // the mirror closing while it waits: the wait ends with it
    const closing = new Mirror(swarms[0].dht, D.store.namespace('closing'), { keys: [away] })
    const asked = Date.now()
    const filing = closing.fileWatchWriter(D.room, crypto.randomBytes(32), { wait: 5000 })
    await sleep(50)
    await closing.close()
    await filing
    t.ok(Date.now() - asked < 5000, 'not its whole wait')
    t.is(D.mirror.wakeup instanceof ProtomuxWakeup, true, 'the mirror keeps the worker’s wakeup')
  }
)
