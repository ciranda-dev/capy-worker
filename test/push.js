const { performance } = require('perf_hooks')
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const DHT = require('hyperdht')
const IdEnc = require('hypercore-id-encoding')
const Mirror = require('../workers/lib/blind')
const {
  Pusher,
  pushKey,
  topicOf,
  topicsFor,
  whoToWake,
  KINDS,
  GAP,
  MAX_WAKE
} = require('../workers/lib/push')

const secret = b4a.alloc(32, 1)
const ana = 'a1'.repeat(32)
const bo = 'b2'.repeat(32)

test('should seal each person’s pushes of a room with a key of their own, per kind', (t) => {
  t.alike(KINDS, ['message', 'ring', 'watch'])
  const key = pushKey(secret, ana, 'message')
  t.is(key.byteLength, 32)
  t.alike(pushKey(secret, ana, 'message'), key, 'the same on every device')
  const others = [
    pushKey(secret, ana, 'ring'),
    pushKey(secret, ana, 'watch'),
    pushKey(secret, bo, 'message'),
    pushKey(b4a.alloc(32, 2), ana, 'message')
  ]
  for (const other of others) t.absent(b4a.equals(other, key))
  t.absent(b4a.equals(key, secret))
  t.is(topicOf(key), b4a.toString(crypto.discoveryKey(key), 'hex'))
  t.alike(topicsFor(secret, ana), {
    message: topicOf(key),
    ring: topicOf(pushKey(secret, ana, 'ring')),
    watch: topicOf(pushKey(secret, ana, 'watch'))
  })
  t.exception(() => pushKey(secret, ana, 'typing'), /kind must be message, ring or watch/)
  t.exception(() => pushKey(b4a.alloc(16), ana, 'message'), /secret must be 32 bytes/)
  t.exception(() => pushKey('secret', ana, 'message'), /secret must be 32 bytes/)
  t.exception(() => pushKey(secret, 'ana', 'message'), /identity must be an identity key/)
})

test('should keep the phones’ keys and topics byte for byte with a watch’s kind beside them', (t) => {
  const [message, ring, watch] = crypto.namespace('capy/push', 3)
  t.alike(crypto.namespace('capy/push', 2), [message, ring], 'the two kinds before it')
  t.is(
    b4a.toString(message, 'hex'),
    b4a.toString(crypto.hash([crypto.hash(b4a.from('capy/push')), b4a.from([0])]), 'hex'),
    'BLAKE2b-256 of the name’s hash and the kind’s place'
  )
  t.is(
    b4a.toString(watch, 'hex'),
    b4a.toString(crypto.hash([crypto.hash(b4a.from('capy/push')), b4a.from([2])]), 'hex')
  )
  t.is(
    b4a.toString(pushKey(secret, ana, 'message'), 'hex'),
    'c8bf6e7c873ad6e26d77685810353b9576739daa0f7a424c76704a9d21271969'
  )
  t.is(
    b4a.toString(pushKey(secret, ana, 'ring'), 'hex'),
    '3d96adb32e4973770b229170af1a491a349a3f7b417e4a5058048b7a2497f57b'
  )
  const topics = topicsFor(secret, ana)
  t.is(topics.message, '1b761a5732ad42b6810a2a24178429b4b65e6b721bb4aa24151ff73e57bd838d')
  t.is(topics.ring, 'cd4a04eadb1a02f5fa03e17bf896b8f5bc2b1e2970bf2690fa2eeece7fd0143f')
  t.alike(
    pushKey(secret, ana, 'watch'),
    crypto.hash([watch, secret, b4a.from(ana, 'hex')]),
    'a watch’s: the same derivation, its own namespace'
  )
  t.absent([topics.message, topics.ring].includes(topics.watch))
  t.is(
    b4a.toString(watch, 'hex'),
    '701ab5c63a533ad23c89849566091fca2dea2a7dd2b67a03e9e0f586ada95e73'
  )
  t.is(
    b4a.toString(pushKey(secret, ana, 'watch'), 'hex'),
    'cf7da079e470a950921f06de9809f10801615f3d783d60403af03b6b95a2285d'
  )
  t.is(topics.watch, 'b42f22d489a888817e655365999b8467127ff6838926186cc3d244213b2badfa')
})

test('should wake the members but who left, is kept out, is online or wrote it', (t) => {
  const carla = 'c3'.repeat(32)
  const dan = 'd4'.repeat(32)
  const eve = 'e5'.repeat(32)
  t.alike(
    whoToWake({
      members: [ana, bo, bo, carla, dan, eve, 'not a key'],
      gone: new Set([carla]),
      online: new Set([dan]),
      me: ana
    }),
    [bo, eve]
  )
  t.alike(whoToWake({ members: [ana, bo] }), [ana, bo], 'nobody gone, online or signed in')
  const many = Array.from({ length: MAX_WAKE + 5 }, (_, i) => i.toString(16).padStart(64, '0'))
  t.is(whoToWake({ members: many }).length, MAX_WAKE)
})

test('should ask one push per person and kind, once in its gap', (t) => {
  let now = 1000
  const sent = []
  const pusher = new Pusher({ send: (core, opts) => sent.push({ core, opts }), now: () => now })
  const core = { length: 5 }
  const target = b4a.alloc(32, 9)

  t.is(pusher.wake('message', { secret, core, target, who: [ana, bo] }), 2)
  const key = pushKey(secret, bo, 'message')
  t.alike(sent[1].opts, {
    roomKey: key,
    roomDiscoveryKey: crypto.discoveryKey(key),
    index: 4,
    target
  })
  t.is(sent[1].core, core)

  now += GAP.message - 1
  t.is(pusher.wake('message', { secret, core, target, who: [ana, bo] }), 0)
  t.is(pusher.wake('ring', { secret, core, who: [bo] }), 1)
  t.is(sent[2].opts.target, null)
  t.is(pusher.wake('ring', { secret, core, who: [bo] }), 0)
  now += 1
  t.is(pusher.wake('message', { secret, core, target, who: [bo] }), 1, 'its gap is over')

  now += GAP.ring
  t.is(pusher.wake('message', { secret, core, who: [] }), 0)
  t.is(pusher.sent.size, 0)

  t.is(pusher.wake('message', { secret, core: { length: 0 }, who: [ana] }), 0)
  t.is(pusher.wake('message', { secret: null, core, who: [ana] }), 0)
  t.is(pusher.wake('typing', { secret, core, who: [ana] }), 0)
  t.is(sent.length, 4)

  const plain = new Pusher({ send: () => {} })
  t.ok(Math.abs(plain.now() - performance.now()) < 1000)
})

test('should push a watch for the message’s own block, with its extra, to whoever has one', (t) => {
  let now = 1000
  const sent = []
  const pusher = new Pusher({
    send: (core, opts, kind) => sent.push({ core, opts, kind }),
    now: () => now
  })
  const core = { length: 9 }
  const target = b4a.alloc(32, 9)
  const extra = b4a.from('sealed for ana')
  const extras = new Map([[ana, extra]])

  t.is(pusher.wake('watch', { secret, core, target, who: [ana, bo], index: 6, extras }), 1)
  const key = pushKey(secret, ana, 'watch')
  t.alike(sent[0].opts, {
    roomKey: key,
    roomDiscoveryKey: crypto.discoveryKey(key),
    index: 6,
    target,
    extra
  })
  t.is(sent[0].kind, 'watch')

  t.is(pusher.wake('message', { secret, core, target, who: [ana] }), 1)
  t.alike(Object.keys(sent[1].opts), ['roomKey', 'roomDiscoveryKey', 'index', 'target'])
  t.is(sent[1].opts.index, 8)
  t.is(sent[1].kind, 'message')
  t.is(pusher.wake('watch', { secret, core, who: [ana], index: 7, extras }), 0, 'the same second')
  now += GAP.watch
  t.is(pusher.wake('watch', { secret, core, who: [ana], index: 7, extras }), 1)

  now += GAP.watch
  for (const index of [undefined, null, -1, 9, 1.5, '3']) {
    t.is(pusher.wake('watch', { secret, core, who: [ana], index, extras }), 0, String(index))
  }
  t.is(pusher.wake('watch', { secret, core, who: [ana], index: 2 }), 0, 'no extras')
  t.is(pusher.wake('watch', { secret, core, who: [ana], index: 2, extras: new Map() }), 0)
  t.is(sent.length, 3)
})

test('should push each message, never twice in one second, and ring once in 10 s', (t) => {
  t.alike(GAP, { message: 1000, ring: 10000, watch: 1000 })
  let now = 0
  const sent = []
  const pusher = new Pusher({ send: (core, opts) => sent.push(opts), now: () => now })
  const core = { length: 1 }
  const wake = (kind) => pusher.wake(kind, { secret, core, who: [bo] })
  const topic = (kind) => b4a.toString(crypto.discoveryKey(pushKey(secret, bo, kind)), 'hex')

  t.is(wake('message'), 1)
  t.is(sent.length, 1)

  for (let i = 0; i < 10; i++) {
    now += 1100
    t.is(wake('message'), 1, 'message ' + i)
  }
  t.is(sent.length, 11)

  now += 5000
  t.is(wake('message'), 1)
  now += GAP.message - 1
  t.is(wake('message'), 0, 'the same second')
  t.is(sent.length, 12)
  t.ok(sent.every((opts) => b4a.toString(opts.roomDiscoveryKey, 'hex') === topic('message')))

  t.is(wake('ring'), 1)
  now += 1100
  t.is(wake('ring'), 0, 'started again at once')
  now += GAP.ring - 1100 - 1
  t.is(wake('ring'), 0)
  now += 1
  t.is(wake('ring'), 1, 'its 10 s are over')
  t.is(b4a.toString(sent[sent.length - 1].roomDiscoveryKey, 'hex'), topic('ring'))
  t.is(sent.length, 14)
})

test('should ask only the blind peers that forward pushes, and never reject', async (t) => {
  const dht = new DHT({ bootstrap: [], host: '127.0.0.1' })
  t.teardown(() => dht.destroy())
  const mirror = new Mirror(dht, null, { keys: [] })
  const [one, two, three] = [1, 2, 3].map((n) => IdEnc.normalize(b4a.alloc(32, n)))
  const core = { length: 1 }
  t.is(await mirror.notify(core, {}), false, 'no blind peers yet')

  const asked = []
  let fail = null
  mirror.keys = [one, two]
  mirror.peering = {
    sendNotification: (c, opts) => {
      asked.push(opts.keys)
      return fail ? Promise.reject(fail) : Promise.resolve()
    }
  }
  t.is(await mirror.notify(core, { index: 0 }), true)
  t.alike(asked.pop(), [one, two], 'every blind peer while none is named')

  mirror.setPushKeys([two, b4a.toString(IdEnc.decode(three), 'hex')])
  t.alike(mirror.pushKeys, [two, three])
  t.is(await mirror.notify(core, {}), true)
  t.alike(asked.pop(), [two], 'a named one that keeps the rooms')

  mirror.setPushKeys([three])
  t.is(await mirror.notify(core, {}), false, 'none of them keeps the rooms')
  t.is(asked.length, 0)

  mirror.setPushKeys(null)
  t.is(mirror.pushKeys, null)
  t.exception(() => mirror.setPushKeys(['not a key']), /not a blind peer key/)
  t.is(mirror.pushKeys, null, 'a refused list changes nothing')

  const errors = []
  const error = console.error
  console.error = (...args) => errors.push(args.join(' '))
  fail = new Error('No peers available')
  try {
    t.is(await mirror.notify(core, {}), false)
  } finally {
    console.error = error
  }
  t.alike(errors, ['push: No peers available'])

  mirror.peering = null
  await mirror.close()
  t.is(await mirror.notify(core, {}), false, 'closed')
})

test('should ask a watch’s pushes only of the blind peers named for them', async (t) => {
  const dht = new DHT({ bootstrap: [], host: '127.0.0.1' })
  t.teardown(() => dht.destroy())
  const mirror = new Mirror(dht, null, { keys: [] })
  t.teardown(() => mirror.close())
  const [one, two, three] = [1, 2, 3].map((n) => IdEnc.normalize(b4a.alloc(32, n)))
  const core = { length: 1 }
  const asked = []
  mirror.keys = [one, two]
  mirror.peering = {
    sendNotification: (c, opts) => Promise.resolve(asked.push(opts)),
    close: () => Promise.resolve()
  }
  t.alike(mirror.watchPushKeys, [], 'none until the app names them')
  t.is(mirror.watches, false)
  t.is(await mirror.notify(core, { index: 0, extra: b4a.from('x') }, 'watch'), false)
  t.is(asked.length, 0, 'not even with every blind peer forwarding phones’ pushes')

  mirror.setWatchPushKeys([b4a.toString(IdEnc.decode(two), 'hex'), three])
  t.alike(mirror.watchPushKeys, [two, three])
  t.is(mirror.watches, true)
  t.is(await mirror.notify(core, { index: 0, extra: b4a.from('x') }, 'watch'), true)
  t.alike(asked.pop(), { index: 0, extra: b4a.from('x'), keys: [two] }, 'one that keeps the rooms')
  t.is(await mirror.notify(core, { index: 0 }, 'message'), true)
  t.alike(asked.pop().keys, [one, two], 'a phone’s push as before')
  t.is(await mirror.notify(core, { index: 0 }), true, 'a message’s by default')
  t.alike(asked.pop().keys, [one, two])

  mirror.setWatchPushKeys([three])
  t.is(mirror.watches, false, 'none of them keeps the rooms')
  t.is(await mirror.notify(core, {}, 'watch'), false)
  t.exception(() => mirror.setWatchPushKeys(['not a key']), /not a blind peer key/)
  t.alike(mirror.watchPushKeys, [three], 'a refused list changes nothing')
  mirror.setWatchPushKeys(null)
  t.alike(mirror.watchPushKeys, [])
  t.is(asked.length, 0)
})

test('should ask a ring of the VoIP blind peers too, by its own request, and nothing else of them', async (t) => {
  const dht = new DHT({ bootstrap: [], host: '127.0.0.1' })
  t.teardown(() => dht.destroy())
  const mirror = new Mirror(dht, null, { keys: [] })
  t.teardown(() => mirror.close())
  const [one, two, three, four] = [1, 2, 3, 4].map((n) => IdEnc.normalize(b4a.alloc(32, n)))
  const core = { length: 1 }
  let asked = []
  let failing = null
  mirror.keys = [one, two, four]
  // like blind-peering, one request reaches one peer of its list
  mirror.peering = {
    sendNotification: (c, opts) => {
      asked.push(opts.keys)
      return opts.keys.includes(failing)
        ? Promise.reject(new Error('No peers available'))
        : Promise.resolve()
    },
    close: () => Promise.resolve()
  }
  const sent = async (kind, opts = {}) => {
    asked = []
    const ok = await mirror.notify(core, opts, kind)
    return { ok, asked }
  }
  mirror.setPushKeys([one])
  t.alike(mirror.voipPushKeys, [], 'none until the app names them')
  t.alike(await sent('ring'), { ok: true, asked: [[one]] }, 'a ring as before')

  mirror.setVoipPushKeys([b4a.toString(IdEnc.decode(two), 'hex'), three, one])
  t.alike(mirror.voipPushKeys, [two, three, one])
  t.alike(
    await sent('ring'),
    { ok: true, asked: [[one], [two]] },
    'a ring: the phones’ peers, and the VoIP ones that keep the rooms by a request of their own'
  )
  t.alike(await sent('message'), { ok: true, asked: [[one]] }, 'never a message')
  mirror.setWatchPushKeys([two])
  t.alike(await sent('watch', { extra: b4a.from('x') }), { ok: true, asked: [[two]] })

  mirror.setPushKeys(null)
  t.alike(await sent('message'), { ok: true, asked: [[four]] }, 'every peer but the VoIP ones')
  t.alike(await sent('ring'), { ok: true, asked: [[four], [two, one]] })
  failing = four
  t.alike(await sent('ring'), { ok: true, asked: [[four], [two, one]] }, 'one way out is enough')
  failing = two
  mirror.setPushKeys([])
  t.alike(await sent('ring'), { ok: false, asked: [[two, one]] }, 'none got through')

  t.exception(() => mirror.setVoipPushKeys(['not a key']), /not a blind peer key/)
  mirror.setVoipPushKeys(null)
  t.alike(mirror.voipPushKeys, [])
})
