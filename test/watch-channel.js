// Linking an Apple Watch (watchchannel.js): the watch dials the words device on the topic of the
// four digits it shows, and the link's mailbox runs on one channel of that connection.
// The watch is the test's (helpers/watch.js), on a swarm of its own; in the app it reaches the DHT
// through @hyperswarm/dht-relay, which only dials, as it does here
const test = require('brittle')
const b4a = require('b4a')
const c = require('compact-encoding')
const Protomux = require('protomux')
const Corestore = require('corestore')
const Session = require('../workers/lib/session')
const { LinkChannel, MailboxError, topicOf, PROTOCOL } = require('../workers/lib/watchchannel')
const { STATUS } = require('../workers/lib/watchlink')
const { Watch } = require('./helpers/watch')
const { createSwarms, waitFor, memoryWords } = require('./helpers')

const SLOW = { timeout: 120000 }
// The words device's connection on the watch's swarm (one per peer once the swarm dedups)
const toMac = (wrist, mac) =>
  [...wrist.connections].find((socket) => b4a.equals(socket.remotePublicKey, mac.keyPair.publicKey))
const stateOf = (emitter, state) => waitFor(emitter, 'watch-link', (view) => view.state === state)

async function wordsDevice(t, swarm) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    if (!store.closing) store.replicate(connection)
  })
  const session = new Session(store, swarm, memoryWords(), {
    device: { platform: 'darwin' },
    keysDir: dir + '-keys',
    secureDir: dir + '-secure'
  })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  session.newWords()
  await session.create({ name: 'lia', look: 2 })
  return { session, account: session.requireAccount() }
}

test('should link a watch that dials the words device', SLOW, async (t) => {
  const [mac, wrist] = await createSwarms(t, 2)
  const { session, account } = await wordsDevice(t, mac)
  await account.roomList.addRoom('Design', { at: 1 })

  const watch = new Watch(new LinkChannel(wrist))
  const { nameplate, secret, dialled } = await watch.dial()
  const asking = stateOf(session, 'asking')
  t.is(account.links.createWatchLink({ nameplate, secret }).state, 'connecting')
  await dialled
  const ran = watch.run()
  await asking
  const added = stateOf(session, 'added')
  account.links.answerWatchLink(true)
  await ran
  await added
  t.is(watch.welcome.rooms.length, 1, 'the room')
  t.alike(watch.statuses, [STATUS.added], 'its writer in it')
  t.ok(watch.asked.code, 'whom to accept it on')
  await watch.mailbox.close()
})

test('should end the link on a wrong code, on both sides', SLOW, async (t) => {
  const [mac, wrist] = await createSwarms(t, 2)
  const { session, account } = await wordsDevice(t, mac)

  const watch = new Watch(new LinkChannel(wrist), { secret: 'QK7M3X' })
  const { nameplate, dialled } = await watch.dial()
  const wrong = stateOf(session, 'wrong')
  account.links.createWatchLink({ nameplate, secret: 'QK7M3Y' })
  await dialled
  await watch.run()
  await wrong
  t.ok(watch.wrong || watch.gone?.state === 'burnt', 'the watch hears it')
  await watch.mailbox.close()
})

test(
  'should say so when no watch dials in time, and take only the first channel',
  SLOW,
  async (t) => {
    const [mac, one, two] = await createSwarms(t, 3)
    const alone = new LinkChannel(mac, { reachFor: 300 })
    await t.exception(alone.claim('4821'), /no-mailbox/)
    await alone.close()

    const words = new LinkChannel(mac)
    const claimed = words.claim('1234')
    const first = new LinkChannel(one, { lookEvery: 200 })
    await first.dial('1234')
    await claimed
    const second = new LinkChannel(two, { lookEvery: 200 })
    const late = second.dial('1234')
    await first.post('pake', b4a.from('hi'))
    t.alike((await words.poll(0)).messages[0].body, b4a.from('hi'), 'from the first')
    await words.post('done')
    await t.exception(first.poll(1), MailboxError, 'it ends with done')
    t.is(first.ended, 'done')
    await second.close()
    await t.exception(late, MailboxError, 'the second never got one')
    await words.close()
    await first.close()
    t.alike(topicOf(' 1234 '), topicOf('1234'))
  }
)

test(
  'should end the link on a message too big, one too many, or one after its end',
  SLOW,
  async (t) => {
    const [mac, wrist] = await createSwarms(t, 2)
    const link = async (nameplate) => {
      const words = new LinkChannel(mac)
      t.teardown(() => words.close())
      const claimed = words.claim(nameplate)
      const watch = new LinkChannel(wrist, { lookEvery: 200 })
      t.teardown(() => watch.close())
      await watch.dial(nameplate)
      await claimed
      return { words, watch }
    }

    const big = await link('1111')
    await big.watch.post('pake', b4a.alloc(16 * 1024 + 1))
    await t.exception(big.words.poll(0), MailboxError, 'a body over 16 KB')
    t.is(big.words.ended, 'closed')

    const many = await link('2222')
    for (let i = 0; i < 33; i++) await many.watch.post('noise', b4a.from('x'))
    await t.exception(many.words.poll(32), MailboxError, 'a 33rd message')
    t.is(many.words.received.length, 32)
    t.is(many.words.ended, 'closed')

    const words = new LinkChannel(mac)
    t.teardown(() => words.close())
    const claimed = words.claim('3333')
    const mux = Protomux.from(toMac(wrist, mac))
    const raw = mux.createChannel({ protocol: PROTOCOL, id: topicOf('3333') })
    const message = raw.addMessage({ encoding: c.raw })
    const frame = (kind) => b4a.concat([c.encode(c.string, kind), c.encode(c.buffer, b4a.alloc(0))])
    mux.cork()
    raw.open()
    message.send(frame('done'))
    message.send(frame('pake'))
    mux.uncork()
    await claimed
    await t.exception(words.poll(0), MailboxError, 'the messages that came with the open')
    t.is(words.ended, 'done')
    t.is(words.received.length, 0, 'nothing after its done')
  }
)

test(
  'should keep to the first channel, and close one that opens after the end',
  SLOW,
  async (t) => {
    const [mac, wrist] = await createSwarms(t, 2)
    const unused = new LinkChannel(wrist)
    t.teardown(() => unused.close())
    await t.exception(unused.post('pake'), MailboxError, 'nothing goes before a channel')
    await unused.close()

    const words = new LinkChannel(mac)
    t.teardown(() => words.close())
    const claimed = words.claim('4444')
    const watch = new LinkChannel(wrist, { lookEvery: 200 })
    t.teardown(() => watch.close())
    await watch.dial('4444')
    await claimed

    const extra = Protomux.from(toMac(wrist, mac)).createChannel({
      protocol: PROTOCOL,
      id: topicOf('4444'),
      unique: false
    })
    const refused = new Promise((resolve) => (extra.onclose = resolve))
    extra.open()
    await refused
    t.pass('the words device takes no second channel')

    const again = new LinkChannel(wrist)
    t.teardown(() => again.close())
    const dialling = t.exception(again.dial('4444'), MailboxError)
    t.is(again.channel, null, 'nor does the watch on the same connection')
    await again.close()
    await dialling

    const late = new LinkChannel(mac)
    t.teardown(() => late.close())
    const answered = late.claim('5555')
    const quitter = new LinkChannel(wrist)
    t.teardown(() => quitter.close())
    const dialled = t.exception(quitter.dial('5555'), MailboxError)
    await quitter.close()
    await dialled
    await answered
    await t.exception(late.poll(0), MailboxError, 'the watch closed it once it opened')
    t.is(late.ended, 'closed')

    await late.close()
    await watch.close()
    await words.close()
  }
)

test('should keep a claim when one before it of the same code closes', SLOW, async (t) => {
  const [mac, wrist] = await createSwarms(t, 2)
  // a link started again on the same digits: the one before closes once the new one claimed.
  // 6666 reaches the watch through the DHT, 7777 on the connection already there
  for (const nameplate of ['6666', '7777']) {
    if (nameplate === '7777') t.ok(toMac(wrist, mac), 'connected already')
    const before = new LinkChannel(mac)
    t.teardown(() => before.close())
    const ended = t.exception(before.claim(nameplate), MailboxError, 'the one before ended')
    const words = new LinkChannel(mac, { reachFor: 15000 })
    t.teardown(() => words.close())
    const claimed = words.claim(nameplate)
    await before.close()
    await ended
    const watch = new LinkChannel(wrist, { lookEvery: 200 })
    t.teardown(() => watch.close())
    watch.dial(nameplate).catch(noop)
    await t.execution(claimed, 'the new claim still answers the watch: ' + nameplate)
  }
})

function noop() {}
