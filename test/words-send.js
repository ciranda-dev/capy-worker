const { performance } = require('perf_hooks')
const test = require('brittle')
const b4a = require('b4a')
const Corestore = require('corestore')
const Protomux = require('protomux')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const Session = require('../workers/lib/session')
const { setup, json, parsed } = require('./helpers/ipc')
const { MemoryDeviceFile } = require('../workers/lib/devicefile')
const IdentityKey = require('keet-identity-key')
const {
  WordsSend,
  WordsIn,
  channelIdOf,
  macOf,
  sameDevice,
  PROTOCOL
} = require('../workers/lib/wordsend')
const { signable, generateWords, Identity } = require('../workers/lib/identity')
const { createSwarms, waitFor, memoryWords, storage } = require('./helpers')

const SLOW = { timeout: 240000 }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const hex = (buffer) => b4a.toString(buffer, 'hex')
const stateOf = (emitter, event, state) => waitFor(emitter, event, (view) => view.state === state)

async function eventually(check, ms = 60000) {
  const start = performance.now()
  while (true) {
    const value = await check()
    if (value) return value
    if (performance.now() - start > ms) throw new Error('Still not true after ' + ms + ' ms')
    await sleep(50)
  }
}

function errorsOf(t) {
  const errors = []
  const error = console.error
  console.error = (...args) => errors.push(args.join(' '))
  t.teardown(() => {
    console.error = error
  })
  return errors
}

async function openSession(t, swarm, { platform = 'darwin' } = {}) {
  const dir = await storage(t)
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  })
  const words = memoryWords()
  const deviceFile = new MemoryDeviceFile()
  const session = new Session(store, swarm, words, {
    device: { platform },
    keysDir: dir + '-keys',
    deviceFile
  })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  return { session, words, deviceFile }
}

async function wordsDevice(t, swarm) {
  const opened = await openSession(t, swarm)
  opened.session.newWords()
  await opened.session.create({ name: 'lia', look: 2 })
  return opened
}

async function linkedTo(t, a, swarm, { words = false, platform = 'ios' } = {}) {
  const accountA = a.session.requireAccount()
  const { link } = accountA.links.createDeviceLink()
  const b = await openSession(t, swarm, { platform })
  const asked = stateOf(a.session, 'device-link', 'asked')
  await b.session.linkDevice(link)
  await asked
  const ready = waitFor(b.session, 'identity', (me) => me && b.session.state === 'ready')
  accountA.links.answerDeviceLink(true, { words })
  await ready
  b.writer = hex(b.session.requireAccount().base.local.key)
  return b
}

test('should send the words only to the named device, once it says yes', SLOW, async (t) => {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const a = await wordsDevice(t, swarmA)
  const b = await linkedTo(t, a, swarmB)
  const c = await linkedTo(t, a, swarmC, { platform: 'android' })
  const accountA = a.session.requireAccount()
  t.is(accountA.links.wordsSendState(), null, 'adding a device sends nothing unless asked')
  const offers = []
  c.session.on('words-offer', (view) => offers.push(view))

  await t.exception(accountA.links.sendWords(hex(accountA.base.local.key)), /That is this device/)
  await t.exception(accountA.links.sendWords('ab'), /key must be a device key/)
  await t.exception(accountA.links.sendWords('ab'.repeat(32)), /No such device/)
  await t.exception(
    b.session.requireAccount().links.sendWords(hex(accountA.base.local.key)),
    /aren’t on this device/,
    'a device without the words has none to send'
  )

  const offered = stateOf(b.session, 'words-offer', 'offered')
  const asked = stateOf(a.session, 'words-send', 'asked')
  const sent = await accountA.links.sendWords(b.writer)
  t.is(sent.state, 'waiting')
  t.is(sent.device, b.writer)
  t.ok(sent.name.startsWith('iPhone · '), 'it names the device the words go to')
  const offer = await offered
  await asked
  t.is(offer.id.length, 16, 'it names the offer')
  t.exception(
    () => b.session.requireAccount().links.answerWordsOffer(true, '0'.repeat(16)),
    /Another offer came in/,
    'a yes for another offer takes nothing'
  )
  const desk = (await accountA.devices.getDevices()).find((device) => device.me)
  t.is(offer.from.name, desk.name, 'the prompt names the device sending them')
  t.is(b.words.saved, null, 'nothing came before the yes')

  const declined = stateOf(a.session, 'words-send', 'declined')
  b.session.requireAccount().links.answerWordsOffer(false)
  await declined
  t.is(b.session.requireAccount().links.wordsOfferState().state, 'declined')
  t.is(b.words.saved, null)

  const again = stateOf(b.session, 'words-offer', 'offered')
  await accountA.links.sendWords(b.writer)
  await again
  const done = stateOf(a.session, 'words-send', 'sent')
  const keeps = waitFor(b.session, 'identity', (me) => me && me.words === true)
  b.session.requireAccount().links.answerWordsOffer(true)
  await done
  await keeps
  t.is(b.words.saved, a.words.saved, 'the same words, kept through this device’s words file')
  t.is(b.deviceFile.saved, null, 'its linked key is gone')
  t.is(b.session.me.key, a.session.me.key, 'the same identity')
  t.is(b.session.state, 'ready')
  t.ok(b.session.requireAccount().links.createDeviceLink().link, 'and it adds devices now')
  b.session.requireAccount().links.cancelDeviceLink()
  t.is(hex(b.session.requireAccount().base.local.key), b.writer, 'as the same device')
  const list = await eventually(async () => {
    const devices = await accountA.devices.getDevices()
    const phone = devices.find((device) => device.key === b.writer)
    return phone?.words && devices
  })
  t.ok(list.find((device) => device.key === b.writer).words, 'the others see it keeps the words')
  t.absent(
    offers.some((view) => view.state === 'offered'),
    'the other linked device never heard of it'
  )
  t.is(c.words.saved, null)
  await t.exception(accountA.links.sendWords(b.writer), /keeps your 24 words already/)
})

test('should keep nothing when the words don’t open this identity', SLOW, async (t) => {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const a = await wordsDevice(t, swarmA)
  const b = await linkedTo(t, a, swarmB)
  const c = await linkedTo(t, a, swarmC)
  const accountA = a.session.requireAccount()
  const accountB = b.session.requireAccount()
  const saved = b.deviceFile.saved
  await t.exception(accountB.takeWords(generateWords()), /don’t open this account/)
  await t.exception(accountB.takeWords(['nope']), /Type all 24 words/)
  t.is(b.words.saved, null)
  t.is(b.deviceFile.saved, saved, 'its linked key stays')
  t.is(b.session.me.words, false)

  const hash = crypto.randomBytes(32)
  const nonce = crypto.randomBytes(32)
  const to = b4a.from(b.writer, 'hex')
  const data = (writer, at = hash) => signable.wordsReady(accountA.hex, { nonce, writer, hash: at })
  t.ok(await accountA.links._readyFrom(to, hash, nonce, accountB.identity.sign(data(to))))
  const accountC = c.session.requireAccount()
  t.absent(
    await accountA.links._readyFrom(to, hash, nonce, accountC.identity.sign(data(to))),
    'another device of the same identity can’t answer for it'
  )
  t.absent(
    await accountA.links._readyFrom(to, hash, nonce, accountB.identity.sign(data(to, nonce))),
    'nor can a ready over another connection'
  )

  const offerOf = (from) => signable.wordsOffer(accountA.hex, { nonce, to, from, hash })
  const fromA = accountA.base.local.key
  const fromC = accountC.base.local.key
  t.ok(
    await accountB.links._offerFrom(hash, {
      nonce,
      to,
      from: fromA,
      proof: accountA.identity.sign(offerOf(fromA))
    }),
    'an offer from the device that keeps the words'
  )
  t.absent(
    await accountB.links._offerFrom(hash, {
      nonce,
      to,
      from: fromA,
      proof: accountC.identity.sign(offerOf(fromA))
    }),
    'not one a linked device signed in its name'
  )
  t.absent(
    await accountB.links._offerFrom(hash, {
      nonce,
      to,
      from: fromC,
      proof: accountC.identity.sign(offerOf(fromC))
    }),
    'nor one from a device without the words'
  )

  const watch = crypto.keyPair().publicKey
  await accountA.links._admit({ device: watch, writer: watch, platform: 'watchos' })
  await t.exception(accountA.links.sendWords(hex(watch)), /A watch doesn’t keep the 24 words/)

  const errors = errorsOf(t)
  const whys = []
  a.session.on('words-send', (view) => view.why && whys.push(view.why))
  const failed = waitFor(a.session, 'words-send', (view) => view.state === 'failed')
  const unknown = crypto.randomBytes(32)
  accountA.links._sendWordsTo(unknown)
  t.alike(
    await failed,
    { state: 'failed', device: hex(unknown), why: 'No such device', expires: 0, slow: false },
    'a device added with the words says why they didn’t go'
  )

  await accountA.links.sendWords(b.writer)
  await accountA.devices.removeDevice(b.writer)
  t.absent(
    await accountA.links._readyFrom(to, hash, nonce, accountB.identity.sign(data(to))),
    'nor a device removed since'
  )
  accountA.links._sendWordsTo(to)
  await eventually(() => errors.filter((line) => line === 'words: No such device').length === 2)
  t.alike(whys, ['No such device'], 'nor one over the send to it that is running')
  t.ok(accountA.links.wordsSendState(), 'which goes on')
})

test('should send the words to a device as it is added, when asked to', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await wordsDevice(t, swarmA)
  const sending = stateOf(a.session, 'words-send', 'waiting')
  const b = await openSession(t, swarmB, { platform: 'ios' })
  const offered = stateOf(b.session, 'words-offer', 'offered')
  const accountA = a.session.requireAccount()
  const { link } = accountA.links.createDeviceLink()
  const asked = stateOf(a.session, 'device-link', 'asked')
  await b.session.linkDevice(link)
  await asked
  const readWords = accountA.readWords
  accountA.readWords = null
  t.exception(
    () => accountA.links.answerDeviceLink(true, { words: true }),
    /aren’t on this device/,
    'no words to send along'
  )
  accountA.readWords = readWords
  accountA.links.answerDeviceLink(true, { words: true })
  t.is((await sending).device, hex(await eventually(() => b.session.account?.base?.local.key)))
  await offered
  t.is(b.session.me.words, false)
  const keeps = waitFor(b.session, 'identity', (me) => me && me.words === true)
  b.session.requireAccount().links.answerWordsOffer(true)
  await keeps
  t.is(b.words.saved, a.words.saved)
})

test('should say the send stopped on the other device when it is cancelled', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await wordsDevice(t, swarmA)
  const b = await linkedTo(t, a, swarmB)
  const accountA = a.session.requireAccount()
  const offered = stateOf(b.session, 'words-offer', 'offered')
  await accountA.links.sendWords(b.writer)
  await offered
  const cancelled = stateOf(b.session, 'words-offer', 'cancelled')
  accountA.links.cancelWordsSend()
  await cancelled
  t.is(accountA.links.wordsSendState(), null, 'an ended send is no longer where one stands')
  t.exception(() => b.session.requireAccount().links.answerWordsOffer(true), /No words are waiting/)
  t.is(b.words.saved, null)
})

test(
  'should end a send as sent once the device’s record says it keeps the words',
  SLOW,
  async (t) => {
    const [swarmA, swarmB] = await createSwarms(t, 2)
    const a = await wordsDevice(t, swarmA)
    const b = await linkedTo(t, a, swarmB)
    const accountA = a.session.requireAccount()
    const offered = stateOf(b.session, 'words-offer', 'offered')
    await accountA.links.sendWords(b.writer)
    await offered
    const send = accountA._wordsSend
    send.keptFor = SLOW.timeout
    const onmessage = send._onmessage.bind(send)
    send._onmessage = (m, ...rest) => (m.t === 'kept' ? undefined : onmessage(m, ...rest))
    const sent = stateOf(a.session, 'words-send', 'sent')
    b.session.requireAccount().links.answerWordsOffer(true)
    await sent
    t.is(b.words.saved, a.words.saved, 'with its kept message lost')
  }
)

test('should drop words that come to an account that has closed', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const a = await wordsDevice(t, swarm)
  const account = a.session.account
  await a.session.logout()
  const errors = errorsOf(t)
  account.emit('words-kept', generateWords())
  await eventually(() => errors.length > 0)
  t.alike(errors, ['the words came to an account that closed'])
  t.is(a.session.account, null)
  t.is(a.session.me, null)
})

function sender(swarm, identity, opts = {}) {
  return new WordsSend(swarm, {
    secret: identity.pairingSecret,
    to: crypto.randomBytes(32),
    from: crypto.randomBytes(32),
    label: { name: 'iPhone', platform: 'ios', code: '' },
    offer: () => b4a.alloc(64),
    check: () => false,
    words: () => {
      throw new Error('never asked')
    },
    openEvery: 200,
    ...opts
  })
}

async function stranger(t, reply, opts) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const identity = await Identity.from(generateWords())
  const send = sender(swarmA, identity, opts)
  t.teardown(() => send.close())
  const heard = []
  let closed = null
  const closes = new Promise((resolve) => (closed = resolve))
  swarmB.on('connection', (socket) => {
    const mux = Protomux.from(socket)
    const id = channelIdOf(identity.pairingSecret, socket.handshakeHash)
    mux.pair({ protocol: PROTOCOL, id }, () => {
      let message = null
      const channel = mux.createChannel({ protocol: PROTOCOL, id, onclose: closed })
      message = channel.addMessage({
        encoding: c.raw,
        onmessage: (raw) => {
          const m = JSON.parse(b4a.toString(raw))
          heard.push(m.t)
          const answer = reply(m, socket, identity.pairingSecret)
          for (const one of Array.isArray(answer) ? answer : [answer]) {
            if (one) message.send(b4a.from(typeof one === 'string' ? one : JSON.stringify(one)))
          }
        }
      })
      channel.open()
    })
  })
  const topic = crypto.randomBytes(32)
  swarmA.join(topic)
  swarmB.join(topic)
  await closes
  return { heard, send }
}

test('should send no offer to a peer that doesn’t know the pairing secret', async (t) => {
  const { heard, send } = await stranger(
    t,
    (m) => m.t === 'hello' && { t: 'hello', mac: 'ab'.repeat(32) }
  )
  t.alike(heard, ['hello'], 'closed on its wrong proof, with no offer')
  t.is(send.state, 'waiting')
})

test('should send no offer to a peer that sends the sender’s own proof back', async (t) => {
  const { heard, send } = await stranger(t, (m) => m.t === 'hello' && m)
  t.alike(heard, ['hello'], 'a proof is bound to the key of the side that made it')
  t.is(send.state, 'waiting')
})

const known = (m, socket, secret) => ({
  t: 'hello',
  mac: hex(macOf(secret, socket.handshakeHash, socket.publicKey))
})

test('should send no words for a ready the named device didn’t sign', async (t) => {
  let read = 0
  const words = () => {
    read++
    return ['words']
  }
  const { heard, send } = await stranger(
    t,
    (m, socket, secret) => {
      if (m.t === 'hello') return known(m, socket, secret)
      if (m.t === 'offer') return { t: 'ready', nonce: m.nonce, proof: '00'.repeat(64) }
    },
    { words }
  )
  t.alike(heard, ['hello', 'offer', 'refuse'])
  t.is(send.state, 'failed')
  t.is(read, 0, 'the words were never read')
})

test('should fail a send at once when the device refuses the words', async (t) => {
  const { heard, send } = await stranger(
    t,
    (m, socket, secret) => {
      if (m.t === 'hello') return known(m, socket, secret)
      if (m.t === 'offer') return { t: 'ready', nonce: m.nonce, proof: '00'.repeat(64) }
      if (m.t === 'words') return { t: 'refuse', nonce: m.nonce, why: 'failed' }
    },
    { check: () => true, words: () => ['words'] }
  )
  t.alike(heard, ['hello', 'offer', 'words'])
  t.is(send.state, 'failed')
})

test('should fail a send the device never answers once the words went', async (t) => {
  const { heard, send } = await stranger(
    t,
    (m, socket, secret) => {
      if (m.t === 'hello') return known(m, socket, secret)
      if (m.t === 'offer') return { t: 'ready', nonce: m.nonce, proof: '00'.repeat(64) }
    },
    { check: () => true, words: () => ['words'], keptFor: 300 }
  )
  t.alike(heard, ['hello', 'offer', 'words', 'refuse'])
  t.is(send.state, 'failed')
})

test('should ignore a frame that isn’t a message, and log none of it', async (t) => {
  const errors = errorsOf(t)
  const { heard, send } = await stranger(t, (m, socket, secret) => {
    if (m.t === 'hello') return known(m, socket, secret)
    if (m.t !== 'offer') return
    const big = { t: 'refuse', nonce: m.nonce, why: 'failed', pad: 'ab'.repeat(8192) }
    return [
      'abandon ability able about',
      big,
      'null',
      '7',
      { t: 'refuse', nonce: m.nonce, why: 'declined' }
    ]
  })
  t.alike(heard, ['hello', 'offer'])
  t.is(send.state, 'declined', 'only the last one counted')
  t.alike(errors, [], 'nothing it read was logged')
})

test('should fail a send when the words can’t be read', async (t) => {
  const errors = errorsOf(t)
  const { heard, send } = await stranger(
    t,
    (m, socket, secret) => {
      if (m.t === 'hello') return known(m, socket, secret)
      if (m.t === 'offer') return { t: 'ready', nonce: m.nonce, proof: '00'.repeat(64) }
    },
    { check: () => true, words: () => Promise.reject(new Error('The words file is locked')) }
  )
  t.alike(heard, ['hello', 'offer', 'refuse'])
  t.is(send.state, 'failed')
  t.alike(errors, ['words: The words file is locked'])
})

function receiver(swarm, identity, me, opts = {}) {
  return new WordsIn(swarm, {
    secret: identity.pairingSecret,
    me,
    checkOffer: () => ({ name: 'Mac', platform: 'darwin', code: '' }),
    ready: () => b4a.alloc(64),
    take: () => {},
    ...opts
  })
}

async function pair(t, n, opts) {
  const swarms = await createSwarms(t, n)
  const identity = await Identity.from(generateWords())
  const me = crypto.randomBytes(32)
  const wordsIn = receiver(swarms[0], identity, me, opts)
  t.teardown(() => wordsIn.close())
  const topic = crypto.randomBytes(32)
  swarms[0].join(topic)
  const sendFrom = (swarm, opts) => {
    const send = sender(swarm, identity, { to: me, check: () => true, ...opts })
    t.teardown(() => send.close())
    swarm.join(topic)
    return send
  }
  return { swarms, wordsIn, sendFrom }
}

test('should end a send as sent when told it was kept while sending', async (t) => {
  const { swarms, wordsIn, sendFrom } = await pair(t, 2)
  const send = sendFrom(swarms[1], { words: () => new Promise(noop) })
  await stateOf(wordsIn, 'state', 'offered')
  const sending = stateOf(send, 'state', 'sending')
  wordsIn.accept()
  await sending
  send.kept()
  t.is(send.state, 'sent')
})

test('should fail an offer whose channel closes before the words come', async (t) => {
  const { swarms, wordsIn, sendFrom } = await pair(t, 2)
  const send = sendFrom(swarms[1], { words: () => new Promise(noop) })
  await stateOf(wordsIn, 'state', 'offered')
  const sending = stateOf(send, 'state', 'sending')
  wordsIn.accept()
  await sending
  const failed = stateOf(wordsIn, 'state', 'failed')
  for (const socket of swarms[1].connections) socket.destroy()
  await failed
  t.is(send.state, 'sending', 'the sender waits a while for that device to come back')
})

test('should refuse the first offer when a second one comes in', async (t) => {
  const { swarms, wordsIn, sendFrom } = await pair(t, 3)
  const first = sendFrom(swarms[1])
  await stateOf(wordsIn, 'state', 'offered')
  const failed = stateOf(first, 'state', 'failed')
  const second = sendFrom(swarms[2])
  const id = hex(second.nonce).slice(0, 16)
  const again = waitFor(wordsIn, 'state', (view) => view.state === 'offered' && view.id === id)
  await failed
  await again
  t.is(wordsIn.view().id, id, 'the second offer is the one waiting')
})

test('should refuse the words when this device can’t keep them', async (t) => {
  const errors = errorsOf(t)
  const { swarms, wordsIn, sendFrom } = await pair(t, 2, {
    take: () => Promise.reject(new Error('The words file is locked'))
  })
  const send = sendFrom(swarms[1], { words: () => ['words'] })
  await stateOf(wordsIn, 'state', 'offered')
  const failed = stateOf(send, 'state', 'failed')
  wordsIn.accept()
  await failed
  t.is(wordsIn.state, 'failed')
  t.alike(errors, ['words: The words file is locked'])
})

test('should say a send is slow, then that it expired', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const send = sender(swarm, await Identity.from(generateWords()), {
    sendFor: 600,
    reachFor: 100
  })
  t.teardown(() => send.close())
  const slow = await waitFor(send, 'state', (view) => view.slow)
  t.is(slow.state, 'waiting')
  const expired = await waitFor(send, 'state', (view) => view.state === 'expired')
  t.is(expired.slow, false)
  send.cancel()
  t.is(send.state, 'expired', 'an ended send stays as it ended')
})

test('should take a ready only when the named device signed this handshake', async (t) => {
  const words = generateWords()
  const identity = await Identity.from(words)
  const linkedKey = crypto.keyPair()
  const lineage = await IdentityKey.bootstrap({ mnemonic: words.join(' ') }, linkedKey.publicKey)
  const linked = Identity.fromDevice({
    identity: identity.key,
    publicKey: linkedKey.publicKey,
    secretKey: linkedKey.secretKey,
    proof: lineage,
    pairingSecret: identity.pairingSecret
  })
  const at = (hash) =>
    signable.wordsReady('ab', { nonce: b4a.alloc(32, 1), writer: b4a.alloc(32, 2), hash })
  const data = at(b4a.alloc(32, 3))
  t.ok(sameDevice(linked.sign(data), data, lineage), 'its own key')
  t.absent(sameDevice(identity.sign(data), data, lineage), 'another device of the same identity')
  t.absent(sameDevice(linked.sign(at(b4a.alloc(32, 4))), data, lineage), 'another handshake')
  t.absent(sameDevice(b4a.from([1]), data, lineage), 'nor a proof that isn’t one')
})

test('should drive a words send and an offer over IPC', async (t) => {
  const calls = []
  const account = {
    opened: true,
    links: {
      sendWords: (device) => {
        calls.push(['send', device])
        return Promise.resolve({ state: 'waiting', device })
      },
      cancelWordsSend: () => calls.push(['cancel']),
      wordsSendState: () => ({ state: 'asked' }),
      answerWordsOffer: (accept, id) => calls.push(['answer', accept, id]),
      wordsOfferState: () => ({ state: 'offered', from: { name: 'Mac · abc123' } }),
      answerDeviceLink: (accept, opts) => calls.push(['link', accept, opts])
    }
  }
  const session = { account: null, requireAccount: () => account }
  const { handle, written } = setup({ session })
  await handle(json({ type: 'get-words-send' }))
  await handle(json({ type: 'get-words-offer' }))
  session.account = account
  await handle(json({ type: 'words-send-start', device: 'ab'.repeat(32) }))
  await handle(json({ type: 'words-send-cancel' }))
  await handle(json({ type: 'get-words-send' }))
  await handle(json({ type: 'words-offer-accept', id: 'abcd' }))
  await handle(json({ type: 'words-offer-decline' }))
  await handle(json({ type: 'get-words-offer' }))
  await handle(json({ type: 'device-link-answer', accept: true, words: true }))
  await handle(json({ type: 'device-link-answer', accept: true, words: 'yes' }))
  t.alike(calls, [
    ['send', 'ab'.repeat(32)],
    ['cancel'],
    ['answer', true, 'abcd'],
    ['answer', false, undefined],
    ['link', true, { words: true }],
    ['link', true, { words: false }]
  ])
  const types = parsed(written).map((message) => message.type + ':' + message.state)
  t.alike(types, [
    'words-send-state:none',
    'words-offer:none',
    'words-send-state:waiting',
    'words-send-state:asked',
    'words-offer:offered'
  ])
})

function noop() {}
