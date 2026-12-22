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
const Dispatch = require('../spec/dispatch')
const { deviceLabel } = require('../workers/lib/devices')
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
  t.absent(
    await accountB.links._offerFrom(hash, { nonce, to, from: fromA, proof: b4a.from([1]) }),
    'nor one that isn’t signed'
  )
  const gone = crypto.randomBytes(32)
  t.absent(
    await accountB.links._offerFrom(hash, {
      nonce,
      to,
      from: gone,
      proof: accountA.identity.sign(offerOf(gone))
    }),
    'nor one from a device the account doesn’t have'
  )
  t.absent(
    await accountA.links._readyFrom(fromA, hash, nonce, accountA.identity.sign(data(fromA))),
    'nor a ready from a device that keeps the words'
  )

  const watch = crypto.keyPair().publicKey
  await accountA.links._admit({ device: watch, writer: watch, platform: 'watchos' })
  await t.exception(accountA.links.sendWords(hex(watch)), /A watch doesn’t keep the 24 words/)
  const older = crypto.randomBytes(32)
  const at = Date.now()
  const entry = {
    key: older,
    name: deviceLabel({ key: older, platform: 'ios' }),
    platform: 'ios',
    origin: 'paired',
    at,
    seen: at
  }
  entry.proof = accountA.identity.sign(signable.device(entry))
  await accountA.base.append(Dispatch.encode('@capy/set-device', entry))
  await t.exception(
    accountA.links.sendWords(hex(older)),
    /doesn’t know that device’s key yet/,
    'nor to a device the account has no key for'
  )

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

test('should keep no words once this device has left the account', SLOW, async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await wordsDevice(t, swarmA)
  const b = await linkedTo(t, a, swarmB)
  const { takeWords } = b.session.requireAccount()
  const words = a.words.saved.split(' ')
  const taking = t.exception(
    takeWords(words),
    /Not this device’s account/,
    'not when it left as they were checked'
  )
  await b.session.logout()
  await taking
  await t.exception(takeWords(words), /Not this device’s account/, 'nor after')
  t.is(b.words.saved, null)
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

const readyOnOffer = (m, socket, secret) => {
  if (m.t === 'hello') return known(m, socket, secret)
  if (m.t === 'offer') return { t: 'ready', nonce: m.nonce, proof: '00'.repeat(64) }
}

test('should refuse a ready that carries no proof', async (t) => {
  let checked = 0
  const { heard, send } = await stranger(
    t,
    (m, socket, secret) => {
      if (m.t === 'hello') return known(m, socket, secret)
      if (m.t === 'offer') return { t: 'ready', nonce: m.nonce, proof: 'not a proof' }
    },
    { check: () => ++checked }
  )
  t.alike(heard, ['hello', 'offer', 'refuse'])
  t.is(send.state, 'failed')
  t.is(checked, 0, 'there was nothing to check')
})

test('should stay cancelled when cancelled as the ready is checked or the words read', async (t) => {
  const checked = await stranger(t, readyOnOffer, {
    check() {
      this.cancel()
      return true
    }
  })
  t.alike(checked.heard, ['hello', 'offer', 'refuse'])
  t.is(checked.send.state, 'cancelled', 'with the words never read')
  const unsigned = await stranger(t, readyOnOffer, {
    check() {
      this.cancel()
      return false
    }
  })
  t.is(unsigned.send.state, 'cancelled', 'and when the ready turns out not signed after it')
  const read = await stranger(t, readyOnOffer, {
    check: () => true,
    words() {
      this.cancel()
      return ['words']
    }
  })
  t.alike(read.heard, ['hello', 'offer', 'refuse'], 'no words go once it is cancelled')
  t.is(read.send.state, 'cancelled')
})

test('should fail a send whose device went away as the words were read', async (t) => {
  const { send } = await stranger(t, readyOnOffer, {
    check: () => true,
    words() {
      for (const socket of this.swarm.connections) socket.destroy()
      return sleep(500).then(() => ['words'])
    }
  })
  await eventually(() => send.state === 'failed')
  t.is(send.state, 'failed', 'with no channel left to send them on')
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
  await handle(json({ type: 'words-offer-accept' }))
  await handle(json({ type: 'words-offer-decline' }))
  await handle(json({ type: 'get-words-offer' }))
  await handle(json({ type: 'device-link-answer', accept: true, words: true }))
  await handle(json({ type: 'device-link-answer', accept: true, words: 'yes' }))
  t.alike(calls, [
    ['send', 'ab'.repeat(32)],
    ['cancel'],
    ['answer', true, 'abcd'],
    ['answer', true, null],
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

test('should wait on a device that saw the offer, and pair a connection once', async (t) => {
  const { swarms, wordsIn, sendFrom } = await pair(t, 2)
  const send = sendFrom(swarms[1], { reachFor: 100, words: () => ['words'] })
  await stateOf(send, 'state', 'asked')
  for (const swarm of swarms) {
    for (const socket of swarm.connections) swarm.emit('connection', socket)
  }
  await sleep(500)
  t.is(send.slow, false, 'a device that saw the offer isn’t slow to reach')
  const taken = stateOf(wordsIn, 'state', 'taken')
  wordsIn.accept()
  await taken
  t.is(wordsIn.state, 'taken', 'over the one channel each side has')
})

async function talker(t, opts) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const identity = await Identity.from(generateWords())
  const me = crypto.randomBytes(32)
  const wordsIn = receiver(swarmA, identity, me, opts)
  t.teardown(() => wordsIn.close())
  const heard = []
  const opened = new Promise((resolve) => {
    swarmB.once('connection', (socket) => {
      const id = channelIdOf(identity.pairingSecret, socket.handshakeHash)
      let message = null
      const say = (m) => message.send(b4a.from(JSON.stringify(m)))
      const channel = Protomux.from(socket).createChannel({
        protocol: PROTOCOL,
        id,
        onopen: () => resolve({ socket, channel, say }),
        onclose: () => heard.push('closed')
      })
      message = channel.addMessage({
        encoding: c.raw,
        onmessage: (raw) => heard.push(JSON.parse(b4a.toString(raw)).t)
      })
      channel.open()
    })
  })
  const topic = crypto.randomBytes(32)
  swarmA.join(topic)
  swarmB.join(topic)
  const peer = await opened
  const offer = {
    t: 'offer',
    nonce: hex(crypto.randomBytes(32)),
    to: hex(me),
    from: hex(crypto.randomBytes(32)),
    left: 60000,
    proof: '00'.repeat(64)
  }
  const hello = known(null, peer.socket, identity.pairingSecret)
  return { wordsIn, heard, offer, hello, ...peer }
}

test('should close on a sender whose hello isn’t one', async (t) => {
  const { wordsIn, heard, say } = await talker(t)
  say({ t: 'hello', mac: 'not a mac' })
  await eventually(() => heard.includes('closed'))
  t.is(wordsIn.state, 'none')
})

test('should take no offer it can’t read or check', async (t) => {
  const { wordsIn, heard, say, hello, offer } = await talker(t, { checkOffer: () => null })
  wordsIn.decline()
  t.is(wordsIn.state, 'none', 'with no offer there is nothing to decline')
  say(hello)
  say({ ...offer, nonce: 'ab' })
  say({ ...offer, left: 'soon' })
  say(offer)
  await eventually(() => heard.includes('closed'))
  t.alike(heard, ['hello', 'closed'], 'closed once it didn’t check, with nothing seen')
  t.is(wordsIn.state, 'none')
})

test('should hear no offer once it is closed', async (t) => {
  const { wordsIn, heard, say, hello, offer } = await talker(t)
  say(hello)
  wordsIn.close()
  say(offer)
  await sleep(500)
  t.alike(heard, ['hello'], 'no offer seen')
  t.is(wordsIn.state, 'none')
})

test('should refuse an offer the sender withdrew while it was checked', async (t) => {
  let release = null
  const from = { name: 'Mac', platform: 'darwin', code: '' }
  const { wordsIn, heard, say, hello, offer } = await talker(t, {
    checkOffer: () => new Promise((resolve) => (release = () => resolve(from)))
  })
  say(hello)
  say(offer)
  say({ t: 'refuse', nonce: offer.nonce, why: 'cancelled' })
  say(offer)
  await eventually(() => heard.includes('refuse'))
  release()
  await sleep(100)
  t.alike(heard, ['hello', 'refuse'], 'never seen, and refused when it came again')
  t.is(wordsIn.state, 'none', 'nor once its check came back')
})

test('should keep its offer when the same one comes again', async (t) => {
  let checks = 0
  const from = { name: 'Mac', platform: 'darwin', code: '' }
  const { wordsIn, heard, say, hello, offer } = await talker(t, {
    checkOffer: () => ++checks && from
  })
  say(hello)
  const offered = stateOf(wordsIn, 'state', 'offered')
  say(offer)
  await offered
  say(offer)
  await eventually(() => checks === 2)
  t.alike(heard, ['hello', 'seen'], 'seen once')
  const failed = stateOf(wordsIn, 'state', 'failed')
  say({ t: 'refuse', nonce: offer.nonce, why: 'no reason' })
  await failed
  t.is(wordsIn.state, 'failed', 'a refusal it can’t read fails it')
})

test('should pass words that aren’t text on as none', async (t) => {
  const taken = []
  const { wordsIn, heard, say, hello, offer } = await talker(t, {
    take: (words) => taken.push(words)
  })
  say(hello)
  const offered = stateOf(wordsIn, 'state', 'offered')
  say(offer)
  await offered
  wordsIn.accept()
  await eventually(() => heard.includes('ready'))
  const done = stateOf(wordsIn, 'state', 'taken')
  say({ t: 'words', nonce: offer.nonce, words: 7 })
  await done
  await eventually(() => heard.includes('kept'))
  t.alike(taken, [[]], 'and says it kept them')
})

test('should take no offer once its sender went away', async (t) => {
  const { wordsIn, say, hello, offer, channel } = await talker(t)
  say(hello)
  const offered = stateOf(wordsIn, 'state', 'offered')
  say(offer)
  await offered
  channel.close()
  await eventually(() => wordsIn._offer.opened.channel.closed)
  t.exception(() => wordsIn.accept(), /The other device went away/)
  t.is(wordsIn.state, 'offered', 'it waits for the sender to come back')
})

function noop() {}
