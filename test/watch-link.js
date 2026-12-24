const { performance } = require('perf_hooks')
const test = require('brittle')
const b4a = require('b4a')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const { Watch, randomSecret, channels } = require('./helpers/watch')
const { waitFor } = require('./helpers')
const { Spake2, passwordScalarSync, aadOf, IDENTITY } = require('../workers/lib/spake2')
const { Identity, generateWords, bootstrapFor, verifyDevice } = require('../workers/lib/identity')
const { deviceCode } = require('../workers/lib/devices')
const watchlink = require('../workers/lib/watchlink')

const {
  WatchLink,
  WatchError,
  Gather,
  codeOf,
  payloadOf,
  readPayload,
  partsOf,
  welcomeOf,
  encodings,
  TYPE,
  STATUS,
  NO_HEAD,
  PART,
  WELCOME_PARTS,
  MAX_ROOMS,
  NO_WATCH,
  EXPIRED
} = watchlink

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const stateOf = (link, state) => waitFor(link, 'state', (view) => view.state === state)
const LABEL = { name: 'Mac · i1hp55', platform: 'darwin', code: 'i1hp55' }

async function until(fn, what = 'it', ms = 20000) {
  const start = performance.now()
  while (!(await fn())) {
    if (performance.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await sleep(10)
  }
}

let words = null
let identity = null
async function account() {
  if (!words) {
    words = generateWords()
    identity = await Identity.from(words)
  }
  return identity
}

function roomOf(n, { members = 1, writers = 1, prekeys = 1 } = {}) {
  return {
    id: b4a.toString(crypto.randomBytes(16), 'hex'),
    name: 'Room ' + n,
    key: crypto.randomBytes(32),
    encryptionKey: crypto.randomBytes(32),
    topic: crypto.randomBytes(32),
    flags: 0,
    members: Array.from({ length: members }, (_, i) => ({
      identity: crypto.randomBytes(32),
      name: 'Member ' + i
    })),
    writers: Array.from({ length: writers }, (_, i) => ({
      key: crypto.randomBytes(32),
      member: i % members
    })),
    prekeys: Array.from({ length: prekeys }, (_, i) => ({
      writer: i % writers,
      prekey: crypto.randomBytes(32),
      at: Date.now()
    }))
  }
}

async function linkOn(t, mailbox, code, { onPost = null, ...opts } = {}) {
  const id = await account()
  if (onPost) {
    const post = mailbox.post.bind(mailbox)
    mailbox.post = (kind, body) => {
      onPost(kind, link)
      return post(kind, body)
    }
  }
  const admitted = []
  const link = new WatchLink(mailbox, {
    ...codeOf(code),
    identity: id.key,
    label: LABEL,
    admit: async (asked) => {
      admitted.push(asked)
      const lineage = await bootstrapFor(words, asked.device)
      return {
        key: crypto.randomBytes(32),
        encryptionKey: crypto.randomBytes(32),
        lineage,
        at: 1762387200000
      }
    },
    rooms: async () => [roomOf(1), roomOf(2, { members: 2, writers: 3, prekeys: 3 })],
    addWriters: async (list) => ({ statuses: list.map(() => STATUS.added), heads: [] }),
    ...opts
  })
  link.admitted = admitted
  t.teardown(() => link.close())
  link.start()
  return link
}

async function linked(t, watchOpts = {}, { secret = null, wrist: wristOpts = {}, ...opts } = {}) {
  const { words, wrist, sockets } = channels(t, {}, wristOpts)
  const watch = new Watch(wrist, watchOpts)
  const code = watch.dial()
  const link = await linkOn(
    t,
    words,
    { nameplate: code.nameplate, secret: secret ?? code.secret },
    opts
  )
  await code.dialled
  await until(() => words.channel, 'the words device’s side open too')
  return { watch, link, words, sockets }
}

const heard = (watch, kind) => () => watch.mailbox.received.some((m) => m.kind === kind)

test('should link a watch once the person accepts it, through the link’s channel', async (t) => {
  const { words, wrist } = channels(t)
  const watch = new Watch(wrist)
  const code = watch.dial()
  t.ok(/^[0-9]{4}$/.test(code.nameplate), 'four digits')
  t.ok(
    /^[0-9A-HJKMNP-TV-Z]{6}$/.test(code.secret),
    'six of Crockford’s base32, as the watch shows them'
  )
  const link = await linkOn(t, words, {
    nameplate: code.nameplate,
    secret: code.secret.toLowerCase()
  })
  t.is(link.view().state, 'connecting')
  await code.dialled
  const ran = watch.run()
  const asking = await stateOf(link, 'asking')
  t.is(asking.name, 'Watch', 'by its type')
  t.is(asking.platform, 'watchos')
  t.is(
    asking.code,
    deviceCode(watch.writer),
    'and the code from its writer: Watch · ' + asking.code
  )
  t.absent(watch.welcome, 'nothing of the account before Accept')
  t.is(link.admitted.length, 0)
  await until(() => watch.asked, 'the watch to hear whom to accept it on')
  t.alike(watch.asked, LABEL)

  const added = stateOf(link, 'added')
  link.accept()
  t.is(link.view().state, 'accepting')
  await ran
  const view = await added
  t.alike(link.admitted[0].device, watch.device.publicKey, 'the key its handshake proved')
  t.alike(link.admitted[0].writer, watch.writer)
  t.is(link.admitted[0].platform, 'watchos')
  const { welcome } = watch
  t.alike(welcome.identity, (await account()).key, 'the identity')
  t.ok(verifyDevice(welcome.lineage, welcome.identity, watch.device.publicKey), 'its own lineage')
  t.is(welcome.since, 1762387200000)
  t.is(welcome.rooms.length, 2)
  t.is(welcome.rooms[1].writers.length, 3)
  t.alike(watch.statuses, [STATUS.added, STATUS.added])
  t.is(view.rooms, 2)
  t.is(view.left, 0)
  t.is(view.added, 2)
  t.is(words.ended, 'done', 'it said done: the channel is closed')
  t.alike(
    watch.posted.map((m) => m.kind),
    ['pake', 'confirm', 'noise', 'noise', 'done']
  )
})

test('should say so when the code typed isn’t the watch’s, and burn the mailbox', async (t) => {
  const { watch, link, words } = await linked(t, { secret: 'QK7M3X' }, { secret: 'QK7M3Y' })
  const ran = watch.run()
  const view = await stateOf(link, 'wrong')
  t.absent(view.name, 'nothing of the watch')
  await ran
  t.is(words.ended, 'burnt', 'one try: the mailbox is burnt')
  t.alike(watch.gone, { status: 410, state: 'burnt' }, 'the watch hears it too')
  t.absent(watch.wrong, 'the words device found it first, as RFC 9382 orders it')
  t.is(link.admitted.length, 0)
})

test('should say no watch shows a number nobody dialled', async (t) => {
  const { words } = channels(t, { reachFor: 100 })
  const link = await linkOn(t, words, { nameplate: '0000', secret: 'ABCDEF' })
  const view = await stateOf(link, 'nocode')
  t.is(view.state, 'nocode')
})

test('should end a link after its time, and burn nothing', async (t) => {
  const { watch, link, words } = await linked(t, { stop: 'pake' }, { linkFor: 2000 })
  const expired = stateOf(link, 'expired')
  await watch.run()
  await expired
  t.exception(() => link.accept(), new RegExp(NO_WATCH))
  await until(() => words.ended, 'its channel closed')
  t.is(words.ended, 'closed', 'nothing to say: the watch starts again')
})

test('should tell the watch the link ended once Noise is up: declined, expired, cancelled', async (t) => {
  for (const how of ['declined', 'expired', 'cancelled', 'closed']) {
    const { watch, link, words } = await linked(t)
    const ran = watch.run()
    await stateOf(link, 'asking')
    if (how === 'declined') link.decline()
    if (how === 'cancelled') link.cancel()
    if (how === 'closed') await link.close()
    if (how === 'expired') {
      link.expires = Date.now() - 1
      t.exception(() => link.accept(), new RegExp(EXPIRED))
    }
    t.is(link.state, how === 'closed' ? 'cancelled' : how)
    await ran
    t.is(watch.refused, how === 'closed' ? 'cancelled' : how, 'the watch hears why: ' + how)
    t.absent(watch.welcome)
    t.is(link.admitted.length, 0, 'nothing of the account went')
    await until(() => words.ended === 'done', 'done said: ' + how)
    link.cancel()
    link.decline()
  }
})

test('should burn the mailbox when the person cancels before Noise is up', async (t) => {
  const { watch, link, words } = await linked(t, { stop: 'pake' })
  await watch.run()
  await until(heard(watch, 'pake'), 'its share')
  link.cancel()
  t.is(link.state, 'cancelled')
  await until(() => words.ended === 'burnt', 'the burn, before its channel closed')
  await until(() => watch.mailbox.ended === 'burnt', 'the watch hears it')

  const two = await linked(t, { stop: 'pake' })
  await two.watch.run()
  await until(heard(two.watch, 'pake'), 'its share')
  two.link.decline()
  t.is(two.link.state, 'declined')
  await two.link.close()
  await until(() => two.words.ended, 'its channel closed')
  t.is(two.words.ended, 'closed', 'nothing burnt')
})

test('should take the watch stopping as cancelled, and a burn before the codes matched as wrong', async (t) => {
  const one = await linked(t, { stop: 'asked' })
  one.watch.run().catch(noop)
  await stateOf(one.link, 'asking')
  await until(() => one.watch.transport, 'the watch’s transport')
  const stopped = stateOf(one.link, 'cancelled')
  await one.watch.send(TYPE.refuse, c.encode(encodings.refuse, { why: 'cancelled' }))
  await stopped

  const two = await linked(t, { stop: 'asked' })
  two.watch.run().catch(noop)
  await stateOf(two.link, 'asking')
  const burnt = stateOf(two.link, 'cancelled')
  await two.watch.mailbox.post('burn')
  await burnt

  const three = await linked(t, { stop: 'pake' })
  await three.watch.run()
  await until(heard(three.watch, 'pake'), 'its share')
  const wrong = stateOf(three.link, 'wrong')
  await three.watch.mailbox.post('burn')
  await wrong
})

test('should refuse a watch that sends what isn’t its part, and burn the mailbox', async (t) => {
  const cases = {
    'a share that is no point': { share: () => IDENTITY },
    'another platform': {
      hello: () =>
        payloadOf(
          TYPE.hello,
          c.encode(encodings.hello, {
            platform: 'darwin',
            device: b4a.alloc(32),
            writer: b4a.alloc(32)
          })
        )
    },
    'a key its handshake didn’t prove': { hello: null },
    'another type': { hello: () => payloadOf(TYPE.asked, c.encode(encodings.asked, LABEL)) },
    'a hello that doesn’t read': { hello: () => payloadOf(TYPE.hello, b4a.from([1, 2])) },
    'another version': { hello: () => b4a.from([2, 1]) }
  }
  for (const [what, tamper] of Object.entries(cases)) {
    const { watch, link, words } = await linked(t, { tamper: { ...tamper } })
    if (what === 'a key its handshake didn’t prove') {
      watch.tamper.hello = () =>
        payloadOf(
          TYPE.hello,
          c.encode(encodings.hello, {
            platform: 'watchos',
            device: crypto.keyPair().publicKey,
            writer: watch.writer
          })
        )
    }
    const ran = watch.run()
    const view = await stateOf(link, 'failed')
    t.is(view.reason, 'watch', what)
    await ran
    await until(() => words.ended === 'burnt', 'the burn')
  }
})

test('should refuse a Noise message that doesn’t open, before and after the handshake', async (t) => {
  const one = await linked(t, { stop: 'confirm' })
  one.watch.run().catch(noop)
  await until(heard(one.watch, 'confirm'), 'its confirmation')
  const failed = stateOf(one.link, 'failed')
  await one.watch.mailbox.post('noise', crypto.randomBytes(100))
  t.is((await failed).reason, 'watch')

  const two = await linked(t, { stop: 'asked' })
  two.watch.run().catch(noop)
  await stateOf(two.link, 'asking')
  await until(() => two.watch.transport, 'the watch’s transport')
  const failed2 = stateOf(two.link, 'failed')
  await two.watch.mailbox.post('noise', crypto.randomBytes(100))
  t.is((await failed2).reason, 'watch')
  await until(() => two.watch.mailbox.ended === 'done', 'its last word, then done')
  const { messages } = await two.watch.mailbox.poll(0)
  const last = messages[messages.length - 1]
  const told = new Gather().add(two.watch.transport.receive.decrypt(last.body))
  t.is(c.decode(encodings.refuse, told.body).why, 'failed')
})

test('should take the watch’s writers only after its rooms, and only as many as rooms', async (t) => {
  let release = null
  const held = new Promise((resolve) => {
    release = resolve
  })
  const roomsAsked = []
  const { watch, link } = await linked(
    t,
    { stop: 'asked' },
    {
      rooms: async () => {
        roomsAsked.push(true)
        await held
        return [roomOf(1)]
      }
    }
  )
  watch.run().catch(noop)
  await stateOf(link, 'asking')
  await until(() => watch.transport, 'the watch’s transport')
  await watch.send(TYPE.writers, c.encode(encodings.joins, []))
  await sleep(100)
  t.is(link.state, 'asking')
  link.accept()
  await until(() => roomsAsked.length === 1, 'the rooms asked')
  const failed = stateOf(link, 'failed')
  await watch.send(TYPE.writers, c.encode(encodings.joins, []))
  t.is((await failed).reason, 'watch')
  release()
  await sleep(50)
  t.is(link.sent, null, 'and the rooms never went')

  const lists = {
    more: (list) => [...list, ...list, ...list],
    big: (list) => list.map((one) => ({ ...one, proof: b4a.alloc(5000) }))
  }
  for (const [what, writers] of Object.entries(lists)) {
    const one = await linked(t, { tamper: { writers } })
    const ran = one.watch.run()
    await stateOf(one.link, 'asking')
    one.link.accept()
    t.is((await stateOf(one.link, 'failed')).reason, 'watch', what)
    await ran
    t.is(one.watch.refused, 'failed', 'the watch hears it failed')
  }
  const raw = await linked(t, { stop: 'welcome' })
  const ranRaw = raw.watch.run()
  await stateOf(raw.link, 'asking')
  raw.link.accept()
  await ranRaw
  const failedRaw = stateOf(raw.link, 'failed')
  await raw.watch.send(TYPE.writers, b4a.from([5, 1]))
  t.is((await failedRaw).reason, 'watch')
})

test('should say a failure of the account’s as the account’s, and tell the watch', async (t) => {
  const fails = {
    admit: { admit: () => Promise.reject(new Error('That device is already on your account')) },
    rooms: { rooms: () => Promise.reject(new Error('closing')) },
    addWriters: { addWriters: () => Promise.reject(new Error('closing')) }
  }
  for (const [what, opts] of Object.entries(fails)) {
    const { watch, link, words } = await linked(t, {}, opts)
    const ran = watch.run()
    await stateOf(link, 'asking')
    link.accept()
    t.is((await stateOf(link, 'failed')).reason, 'account', what)
    await ran
    t.is(watch.refused, 'failed')
    await until(() => words.ended === 'done', 'done said: ' + what)
  }
})

test('should stay cancelled when cancelled while the watch’s statuses go', async (t) => {
  let added = false
  const { watch, link, words } = await linked(
    t,
    {},
    {
      addWriters: async (list) => {
        added = true
        return { statuses: list.map(() => STATUS.added), heads: [] }
      },
      onPost: (kind, link) => {
        if (added && kind === 'noise') link.cancel()
      }
    }
  )
  const ran = watch.run().catch(noop)
  const states = []
  link.on('state', (view) => states.push(view.state))
  await stateOf(link, 'asking')
  link.accept()
  await stateOf(link, 'cancelled')
  await ran
  await until(() => words.ended === 'done', 'done said')
  await link.close()
  await new Promise((resolve) => setImmediate(resolve))
  t.is(link.state, 'cancelled')
  t.absent(states.includes('added'), 'never added after it')
})

test('should close its channel before close resolves', async (t) => {
  const { link, words } = await linked(t)
  let closed = false
  const close = words.close.bind(words)
  words.close = async () => {
    await close()
    closed = true
  }
  await link.close()
  t.ok(closed, 'the channel is gone with it')
})

test('should stay cancelled when cancelled while its welcome or its done goes', async (t) => {
  const cases = {
    welcome: (link, kind) => kind === 'noise' && link.state === 'accepting',
    done: (link, kind) => kind === 'done' && link.state === 'adding'
  }
  const said = []
  const error = console.error
  console.error = (...args) => said.push(args.join(' '))
  t.teardown(() => {
    console.error = error
  })
  for (const [what, cancelOn] of Object.entries(cases)) {
    const { watch, link } = await linked(
      t,
      {},
      {
        onPost: (kind, link) => {
          if (cancelOn(link, kind)) link.cancel()
        }
      }
    )
    const ran = watch.run().catch(noop)
    const states = []
    link.on('state', (view) => states.push(view.state))
    await stateOf(link, 'asking')
    link.accept()
    await stateOf(link, 'cancelled')
    await ran
    await link.close()
    await new Promise((resolve) => setImmediate(resolve))
    t.is(link.state, 'cancelled', what)
    t.absent(states.includes('added'), 'never added after it: ' + what)
  }
})

test('should end the link even when its last word to the watch can’t be sealed', async (t) => {
  const said = []
  const error = console.error
  console.error = (...args) => said.push(args.join(' '))
  t.teardown(() => {
    console.error = error
  })
  const cases = {
    cancelled: { end: (link) => link.cancel() },
    failed: {
      admit: () => Promise.reject(new Error('closing')),
      end: (link) => link.accept()
    }
  }
  for (const [state, { end, ...opts }] of Object.entries(cases)) {
    const { watch, link } = await linked(t, { stop: 'asked' }, opts)
    watch.run().catch(noop)
    await stateOf(link, 'asking')
    link._transport.send.encrypt = () => {
      throw new Error('no key')
    }
    const ended = stateOf(link, state)
    end(link)
    await ended
    t.is(link.state, state)
  }
  t.alike(
    said.filter((line) => line.endsWith('no key')),
    ['watch link: no key', 'watch link: no key'],
    'said, not thrown'
  )
})

test('should count the rooms the watch is in, and stop when cancelled meanwhile', async (t) => {
  const { watch, link } = await linked(
    t,
    {},
    {
      rooms: async () => Array.from({ length: 80 }, (_, i) => roomOf(i)),
      addWriters: async (list) => ({
        statuses: list.map((_, i) => (i === 0 ? STATUS.added : STATUS.refused)),
        heads: []
      })
    }
  )
  const ran = watch.run()
  await stateOf(link, 'asking')
  link.accept()
  const view = await stateOf(link, 'added')
  await ran
  t.is(view.added, 1)
  t.is(view.rooms, 80)
  t.is(watch.statuses.length, 80)
  t.alike(watch.statuses.slice(0, 2), [STATUS.added, STATUS.refused])
  const noise = watch.posted.filter((m) => m.kind === 'noise')
  t.is(noise.length, 3, 'its hello, then its writers in two parts')

  let release = null
  const held = new Promise((resolve) => {
    release = resolve
  })
  const two = await linked(
    t,
    {},
    {
      addWriters: async (list) => {
        await held
        return { statuses: list.map(() => STATUS.added), heads: [] }
      }
    }
  )
  const ran2 = two.watch.run()
  await stateOf(two.link, 'asking')
  two.link.accept()
  await stateOf(two.link, 'adding')
  two.link.cancel()
  release()
  await ran2
  t.is(two.watch.refused, 'cancelled')
  t.is(two.link.added, null)
})

test('should end a link whose connection went, or that the watch ended too soon', async (t) => {
  const one = await linked(t, { stop: 'pake' })
  await one.watch.run()
  const failed = stateOf(one.link, 'failed')
  one.sockets[0].destroy()
  t.is((await failed).reason, 'network')

  const two = await linked(t, { stop: 'pake' })
  await two.watch.run()
  const failed2 = stateOf(two.link, 'failed')
  await two.watch.mailbox.post('done')
  t.is((await failed2).reason, 'watch')
})

test('should say a wait for the watch is slow', async (t) => {
  const { watch, link } = await linked(t, { stop: 'pake' }, { reachFor: 300 })
  const slow = waitFor(link, 'state', (view) => view.slow)
  await watch.run()
  t.is((await slow).state, 'connecting')
})

test('should read the watch’s messages in SPAKE2’s order only', async (t) => {
  const one = channels(t)
  const link = await linkOn(t, one.words, { nameplate: '4821', secret: 'QK7M3X' })
  await one.wrist.dial('4821')
  const failed = stateOf(link, 'failed')
  await one.wrist.post('noise', b4a.alloc(0))
  t.is((await failed).reason, 'watch')

  const two = channels(t)
  const link2 = await linkOn(t, two.words, { nameplate: '0007', secret: 'QK7M3X' })
  await two.wrist.dial('0007')
  const a = new Spake2('A', passwordScalarSync('QK7M3X', '0007'), { aad: aadOf('0007') })
  const wrong = stateOf(link2, 'wrong')
  await two.wrist.post('pake', a.start())
  await two.wrist.post('confirm', crypto.randomBytes(32))
  await two.wrist.post('noise', crypto.randomBytes(48))
  await wrong
})

test('should say each room’s head with its status, and read a status alone from an older device', (t) => {
  const head = { key: crypto.randomBytes(32), length: 3 }
  const both = { statuses: [STATUS.added, STATUS.refused], heads: [head, NO_HEAD] }
  t.alike(c.decode(encodings.added, c.encode(encodings.added, both)), both)
  const older = c.encode(c.array(c.uint), [STATUS.added])
  t.alike(c.decode(encodings.added, older), { statuses: [STATUS.added], heads: [] })
})

test('should keep to its parts: version, order, one message at a time', (t) => {
  const body = crypto.randomBytes(PART * 2 + 10)
  const parts = partsOf(TYPE.welcome, body)
  t.is(parts.length, 3)
  t.ok(parts.every((part) => part.byteLength <= PART + 16))
  t.alike([...parts[0].subarray(0, 4)], [1, TYPE.welcome, 0, 3], 'version, type, index, count')
  const gather = new Gather()
  t.is(gather.add(parts[0]), null)
  t.is(gather.add(parts[1]), null)
  const whole = gather.add(parts[2])
  t.is(whole.type, TYPE.welcome)
  t.alike(whole.body, body)
  t.alike(partsOf(TYPE.added, b4a.alloc(0)).length, 1, 'an empty message is one part')
  t.exception(() => new Gather().add(parts[1]), /out of order/)
  t.exception(() => new Gather().add(b4a.from([2, 3, 0, 1])), /this version/)
  t.exception(() => new Gather().add(b4a.from([1, 3, 0, 0])), /out of order/, 'no parts')
  t.exception(() => new Gather().add(b4a.from([1, 3, 0, 33])), /out of order/, 'too many')
  const mixed = new Gather()
  mixed.add(parts[0])
  t.exception(
    () => mixed.add(partsOf(TYPE.added, crypto.randomBytes(PART * 3))[1]),
    /another message/
  )
  const counted = new Gather()
  counted.add(parts[0])
  const four = partsOf(TYPE.welcome, crypto.randomBytes(PART * 3 + 1))
  t.exception(() => counted.add(four[1]), /another message/)
  t.alike(readPayload(payloadOf(TYPE.open)), { type: TYPE.open, body: b4a.alloc(0) })
  t.exception(() => readPayload(b4a.from([0])), /this version/)
  t.ok(new WatchError('x') instanceof Error)
})

test('should read the code as the watch shows it, or say what to type', (t) => {
  t.alike(codeOf({ nameplate: ' 4821', secret: 'qk7m-3x' }), {
    nameplate: '4821',
    secret: 'qk7m3x'
  })
  t.exception(() => codeOf({ nameplate: '48', secret: 'QK7M3X' }), /four digits your watch shows/)
  t.exception(() => codeOf({ nameplate: '4821', secret: 'QK7' }), /six letters and digits/)
  t.exception(() => codeOf(), /four digits/)
  t.ok(/^[0-9A-Z]{6}$/.test(randomSecret()))
})

test('should send as many rooms as fit, the most recent first', (t) => {
  const header = {
    identity: crypto.randomBytes(32),
    lineage: crypto.randomBytes(300),
    account: crypto.randomBytes(32),
    encryptionKey: crypto.randomBytes(32),
    since: Date.now()
  }
  const few = [roomOf(1), roomOf(2)]
  const fit = welcomeOf(header, few)
  t.is(fit.sent.length, 2)
  t.alike(
    c.decode(encodings.welcome, fit.body).rooms.map((r) => r.id),
    few.map((r) => r.id)
  )
  const many = Array.from({ length: MAX_ROOMS + 5 }, (_, i) => roomOf(i))
  t.is(welcomeOf(header, many).sent.length, MAX_ROOMS, 'what a watch registers at most')
  const big = Array.from({ length: 40 }, (_, i) =>
    roomOf(i, { members: 300, writers: 600, prekeys: 128 })
  )
  const cut = welcomeOf(header, big)
  t.ok(cut.sent.length < big.length && cut.sent.length > 0)
  t.ok(partsOf(TYPE.welcome, cut.body).length <= WELCOME_PARTS)
  t.ok(cut.body.byteLength + 50000 > WELCOME_PARTS * PART, 'nearly full')
})

function noop() {}

const idOf = (n) => String(n).padStart(15, '0') + '-0a0b0c0d'
const keyOf = (n) => ({
  id: idOf(n),
  secret: crypto.randomBytes(32),
  author: crypto.randomBytes(32),
  writer: crypto.randomBytes(32)
})

test('should give the watch the keys of what came before its link, a batch of each room in turn', async (t) => {
  const rooms = [roomOf(1), roomOf(2), roomOf(3), roomOf(4)]
  const calls = []
  const history = (entry, before, limit) => {
    calls.push([entry.id, before, limit])
    const n = calls.filter(([id]) => id === entry.id).length
    return { before: idOf(n), last: entry.id === rooms[1].id, keys: [keyOf(n)] }
  }
  const asked = {
    parts: 3,
    rooms: [
      { room: 0, before: '' },
      { room: 1, before: idOf(9) },
      { room: 0, before: '' },
      { room: 2, before: '' },
      { room: 3, before: 'Not an id' },
      { room: 7, before: '' }
    ]
  }
  const { watch, link, words } = await linked(
    t,
    { history: asked },
    {
      rooms: async () => rooms,
      addWriters: async (list) => ({
        statuses: list.map((one) => (one.room === 2 ? STATUS.refused : STATUS.added)),
        heads: []
      }),
      history
    }
  )
  const added = stateOf(link, 'added')
  const ran = watch.run()
  await stateOf(link, 'asking')
  link.accept()
  await ran
  await added
  t.alike(
    calls,
    [
      [rooms[0].id, '', watchlink.HISTORY_BATCH],
      [rooms[1].id, idOf(9), watchlink.HISTORY_BATCH],
      [rooms[0].id, idOf(1), watchlink.HISTORY_BATCH]
    ],
    'from where it asked, each room once, never one it wasn’t added to nor one asked oddly'
  )
  t.alike(
    watch.given.map(({ room, before, last }) => [room, before, last]),
    [
      [0, idOf(1), false],
      [1, idOf(1), true],
      [0, idOf(2), false]
    ],
    'the newest of each in turn, as many parts as it takes'
  )
  t.is(watch.given[0].keys[0].id, idOf(1))
  t.is(words.ended, 'done', 'and then done')
  t.is(watch.gone.state, 'done')
  t.absent(
    watch.posted.some((m) => m.kind === 'done'),
    'the watch waits for it'
  )
})

test('should keep to the parts the watch takes, past the link’s other messages', async (t) => {
  const history = (entry, before) => ({
    before: idOf(Number(before.slice(0, 15)) + 1),
    last: false,
    keys: [keyOf(1)]
  })
  const asked = { parts: 30, rooms: [{ room: 0, before: idOf(0) }] }
  const { watch, link } = await linked(
    t,
    { history: asked },
    { history, wrist: { maxMessages: 40 } }
  )
  const ran = watch.run()
  await stateOf(link, 'asking')
  link.accept()
  await ran
  t.is(watch.given.length, 30, 'thirty parts, past the 32 messages a link takes otherwise')
  t.is(watch.gone.state, 'done')
})

test('should end a link as added though its history doesn’t all go', async (t) => {
  for (const how of [
    'nothing',
    'none',
    'closed',
    'account',
    'odd',
    'gone',
    'cancelled',
    'expired'
  ]) {
    let made = null
    const history = async (entry) => {
      if (how === 'account' && entry.id === made.link.sent[0].id) throw new Error('No such room')
      if (how === 'gone') await made.words.close()
      if (how === 'cancelled') made.link.cancel()
      if (how === 'expired') made.link._stop('expired')
      if (how === 'closed') return null
      if (how === 'odd') return { before: '', last: true, keys: [{ id: 1 }] }
      return { before: '', last: true, keys: [] }
    }
    const asked = {
      parts: 4,
      rooms: [
        { room: 0, before: '' },
        { room: 1, before: '' }
      ]
    }
    made = await linked(t, { history: asked }, how === 'nothing' ? {} : { history })
    const { watch, link } = made
    const ended = waitFor(link, 'state', (view) => link.ended)
    const ran = watch.run()
    await stateOf(link, 'asking')
    link.accept()
    const view = await ended
    await ran
    t.is(view.state, 'added', how + ': it has its statuses')
    t.is(
      watch.given.length,
      { none: 2, account: 1 }[how] ?? 0,
      how + ': a room that fails stops no other'
    )
  }
})

test('should fit a batch of the longest keys in one part', (t) => {
  const id = 'z'.repeat(64)
  const batch = {
    room: watchlink.MAX_ROOMS - 1,
    before: id,
    last: false,
    keys: Array.from({ length: watchlink.HISTORY_BATCH }, () => ({ ...keyOf(1), id }))
  }
  t.is(partsOf(TYPE.keys, c.encode(encodings.keys, batch)).length, 1)
  const body = c.encode(encodings.writers, { joins: [], history: null })
  t.alike(c.decode(encodings.writers, body), { joins: [], history: null }, 'none asked')
})
