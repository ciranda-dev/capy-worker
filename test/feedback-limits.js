const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const crypto = require('hypercore-crypto')
const Feedback = require('../workers/lib/feedback')
const { LIMITS, RATES, parseKey, inboxKeys } = Feedback
const { sleep } = require('./helpers')
const { FAST, fakeSocket, network, startInbox, channelOn, newId } = require('./helpers/feedback')

function rawClient(t, node, key) {
  const socket = node().connect(parseKey(key).dht)
  socket.on('error', () => {})
  t.teardown(() => socket.destroy())
  const acks = []
  const channel = channelOn(socket, { onack: (answer) => acks.push(answer) })
  const closed = new Promise((resolve) => socket.once('close', resolve))
  return {
    socket,
    channel,
    acks,
    closed,
    send: (id, sealed) => channel.messages[0].send({ id, sealed })
  }
}

const sealFor = (inbox, report) =>
  crypto.encrypt(b4a.from(JSON.stringify(report)), parseKey(inbox.key).seal)

function aReport(id, extra = {}) {
  return { v: 1, id, at: Date.now(), kind: 'feedback', message: 'Hello team', ...extra }
}

test('a modified client can’t flood the inbox: garbage, oversized, too many, sealed wrong', async (t) => {
  const node = await network(t)
  const inbox = await startInbox(t, node, { limits: { perConnection: 3, hour: 4 } })

  // Garbage frames: the connection goes, the inbox goes on
  const garbage = rawClient(t, node, inbox.key)
  await new Promise((resolve) => garbage.socket.once('open', resolve))
  garbage.channel.messages[0].send({ id: 'not an id', sealed: b4a.alloc(4) })
  await garbage.closed
  t.ok(inbox.stats.dropped >= 1, 'dropped')

  // A frame bigger than any report
  const big = rawClient(t, node, inbox.key)
  big.send(newId(), b4a.alloc(LIMITS.sealed + 1))
  await big.closed

  // Sealed to another key, not JSON, not a report, and the same id twice
  const client = rawClient(t, node, inbox.key)
  const [a, b, d] = [newId(), newId(), newId()]
  client.send(a, crypto.encrypt(b4a.from('{}'), crypto.encryptionKeyPair().publicKey))
  client.send(b, crypto.encrypt(b4a.from('not json'), parseKey(inbox.key).seal))
  client.send(d, sealFor(inbox, aReport(newId())))
  while (client.acks.length < 3) await sleep(20)
  t.alike(
    client.acks.map((ack) => ack.error),
    ['unreadable', 'invalid', 'invalid']
  )
  client.send(newId(), sealFor(inbox, aReport(newId()))) // a fourth on one connection
  await client.closed
  t.is(inbox.stored.size, 0, 'nothing kept')

  // Honest reports, then the hour's limit
  const honest = rawClient(t, node, inbox.key)
  const ids = [newId(), newId(), newId()]
  for (const id of ids) honest.send(id, sealFor(inbox, aReport(id)))
  while (honest.acks.length < 3) await sleep(20)
  t.alike(
    honest.acks.map((ack) => ack.ok),
    [true, true, true]
  )

  const late = rawClient(t, node, inbox.key)
  const [e, f] = [newId(), newId()]
  late.send(e, sealFor(inbox, aReport(e)))
  late.send(ids[0], sealFor(inbox, aReport(ids[0], { message: 'a second copy' })))
  late.send(f, sealFor(inbox, aReport(f)))
  while (late.acks.length < 3) await sleep(20)
  const answer = (id) => late.acks.find((ack) => ack.id === id)
  t.is(answer(e).ok, true, 'one more this hour')
  t.is(answer(ids[0]).ok, true, 'a repeat is acknowledged')
  t.is(answer(f).error, 'busy', 'then the hour is full')
  t.is((await inbox.show(ids[0])).message, 'Hello team', 'the first copy wins')
  t.is(inbox.stored.size, 4)
})

test('the inbox: full, a disk that fails, idle and too many connections, too many from one address', async (t) => {
  const node = await network(t)
  const dir = await t.tmp()
  fs.mkdirSync(path.join(dir, 'reports'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'inbox-seed'), 'short')
  fs.writeFileSync(path.join(dir, 'reports', 'notes.txt'), 'not a report')
  const inbox = await startInbox(t, node, { dir, limits: { stored: 1, idle: 300 } })
  t.is(fs.readFileSync(path.join(dir, 'inbox-seed'), 'utf8').length, 64, 'a bad seed is made again')

  const client = rawClient(t, node, inbox.key)
  const [a, b] = [newId(), newId()]
  client.send(a, sealFor(inbox, aReport(a)))
  while (client.acks.length < 1) await sleep(20)
  client.send(b, sealFor(inbox, aReport(b)))
  while (client.acks.length < 2) await sleep(20)
  t.alike(
    client.acks.map((ack) => ack.ok || ack.error),
    [true, 'full']
  )
  await client.closed
  t.pass('a connection that says nothing more is closed')

  // A report kept before is counted when the inbox opens again
  await inbox.close()
  const again = await startInbox(t, node, { dir, limits: { stored: 5, bytes: 10 } })
  t.is(again.stored.size, 1)
  t.ok(again.bytes > 0)
  const second = rawClient(t, node, again.key)
  const id = newId()
  second.send(id, sealFor(again, aReport(id)))
  while (second.acks.length < 1) await sleep(20)
  t.is(second.acks[0].error, 'full', 'over the bytes it may keep')

  const third = await startInbox(t, node, { dir: await t.tmp() })
  fs.rmSync(third.reportsDir, { recursive: true })
  const broken = rawClient(t, node, third.key)
  const lost = newId()
  broken.send(lost, sealFor(third, aReport(lost)))
  while (broken.acks.length < 1) await sleep(20)
  t.is(broken.acks[0].error, 'busy', 'the disk said no: try later')

  // Connections: at most `connections` at once, and `perAddress` from one address
  const fake = {
    on() {},
    destroy() {
      this.destroyed = true
    }
  }
  third.limits.connections = 0
  third._onconnection(fake)
  t.ok(fake.destroyed, 'one too many is closed at once')
  t.is(third._firewall({ host: '10.0.0.1' }), true, 'and refused before holepunching')
  third.limits.connections = 16
  t.is(third._firewall(undefined), false, 'no address: nothing to count')
  third.limits.perAddress = 2
  t.is(third._firewall({ host: '10.0.0.2' }), false)
  t.is(third._firewall({ host: '10.0.0.2' }), false)
  t.is(third._firewall({ host: '10.0.0.2' }), true, 'a third from the same address')
  for (let i = 0; i < 10001; i++) third._firewall({ host: 'h' + i })
  t.ok(third.attempts.size <= 10000, 'it forgets the oldest addresses')
})

test('the inbox lists every kind, and a closing inbox takes nothing', async (t) => {
  const node = await network(t)
  const inbox = await startInbox(t, node)
  const client = rawClient(t, node, inbox.key)
  const reports = [
    aReport(newId(), { kind: 'bug', message: undefined, happened: 'First line\nsecond' }),
    aReport(newId(), {
      kind: 'error',
      message: undefined,
      diagnostics: { errors: [{ source: 'main', at: 1, message: 'boom' }] }
    }),
    // An older app sends the oldest first; a newer one the newest first: either way the
    // summary is the most recent
    aReport(newId(), {
      kind: 'error',
      message: undefined,
      diagnostics: {
        app: '1.0.9',
        errors: [
          { source: 'window', at: 1, message: 'FLAT is not defined' },
          { source: 'worker', at: 9, message: 'the real one\nwith a stack' }
        ]
      }
    }),
    aReport(newId(), {
      kind: 'error',
      message: undefined,
      diagnostics: {
        errors: [
          { source: 'worker', at: 9, message: 'newest first' },
          { source: 'window', at: 1, message: 'old' }
        ]
      }
    }),
    aReport(newId(), { kind: 'error', message: undefined }),
    aReport(newId(), { kind: 'error', message: undefined, diagnostics: {} })
  ].map((report) => JSON.parse(JSON.stringify(report)))
  for (const report of reports) client.send(report.id, sealFor(inbox, report))
  while (client.acks.length < 6) await sleep(20)
  t.ok(
    client.acks.every((ack) => ack.ok),
    JSON.stringify(client.acks)
  )
  const summaries = (await inbox.list()).map((report) => report.summary).sort()
  t.alike(summaries, ['', '', 'First line', 'boom', 'newest first', 'the real one'])
  t.alike(
    (await inbox.list()).map((report) => report.app).sort(),
    ['', '', '', '', '', '1.0.9'],
    'the version the report says'
  )

  const fake = {
    on() {},
    destroy() {
      this.destroyed = true
    }
  }
  await inbox.close()
  inbox._onconnection(fake)
  t.ok(fake.destroyed)
})

test('the client’s own limits: no inbox, an hour’s worth, errors on their own, a full outbox', async (t) => {
  const none = new Feedback(null, await t.tmp(), FAST)
  t.teardown(() => none.close())
  t.is(none.status().ready, false, 'this build has no inbox')
  await t.exception(none.send({ kind: 'feedback', message: 'x' }), /no inbox/)
  t.exception(() => none.setKey('nope'), /not a feedback key/)
  t.alike(none.prepare({ kind: 'feedback', message: ' hi ' }, {}), {
    kind: 'feedback',
    message: 'hi'
  })

  // No network at all: every connection fails, so everything waits
  const dht = {
    connect() {
      const socket = fakeSocket()
      socket.destroy = () => {}
      setTimeout(() => socket.emit('close'), 5)
      return socket
    }
  }
  const key = inboxKeys(crypto.randomBytes(32)).key
  let now = 1e12
  const feedback = new Feedback(dht, await t.tmp(), { key, ...FAST, now: () => now })
  t.teardown(() => feedback.close())
  let changes = 0
  feedback.on('reports', () => changes++)
  feedback.setKey(key)
  t.is(changes, 0, 'the same key changes nothing')
  for (let i = 0; i < RATES.autoHour; i++) {
    await feedback.send({ kind: 'error', diagnostics: {} }, {}, { auto: true })
  }
  await t.exception(
    feedback.send({ kind: 'error', diagnostics: {} }, {}, { auto: true }),
    /enough error reports/
  )
  for (let i = RATES.autoHour; i < RATES.hour; i++) {
    await feedback.send({ kind: 'feedback', message: 'x' + i })
  }
  await t.exception(
    feedback.send({ kind: 'feedback', message: 'one more' }),
    /Try again in an hour/
  )
  for (let hour = 1; hour < RATES.queued / RATES.hour; hour++) {
    now += 61 * 60 * 1000
    for (let i = 0; i < RATES.hour; i++) {
      await feedback.send({ kind: 'feedback', message: 'later ' + i })
    }
  }
  now += 61 * 60 * 1000
  await t.exception(
    feedback.send({ kind: 'feedback', message: 'the 51st' }),
    /Too many reports are waiting/
  )
  t.is(feedback.list().length, RATES.queued)
  feedback.setKey(null)
  t.is(feedback.status().ready, false)
  feedback.setKey('')
  t.ok(changes > 0)
})

test('the outbox on disk: a broken list, lost copies and old reports are tidied', async (t) => {
  const dir = await t.tmp()
  fs.mkdirSync(path.join(dir, 'outbox'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'reports.json'), '{ not json')
  const broken = new Feedback(null, dir, FAST)
  await broken.ready()
  t.alike(broken.list(), [])
  await broken.close()

  fs.writeFileSync(path.join(dir, 'reports.json'), JSON.stringify({ not: 'a list' }))
  const notList = new Feedback(null, dir, FAST)
  await notList.ready()
  t.alike(notList.list(), [])
  await notList.close()

  const delivered = Array.from({ length: RATES.kept + 3 }, (v, i) => ({
    id: newId(),
    kind: 'feedback',
    at: 1000 + i,
    auto: false,
    status: 'delivered',
    deliveredAt: 2000 + i
  }))
  const lost = {
    id: newId(),
    kind: 'bug',
    at: 5000,
    auto: false,
    status: 'queued',
    deliveredAt: null
  }
  const junk = [
    null,
    { id: 'x', kind: 'feedback', at: 1 },
    { id: newId(), kind: 'spam', at: 1 },
    { id: newId(), kind: 'bug', at: 0 }
  ]
  fs.writeFileSync(path.join(dir, 'reports.json'), JSON.stringify([...delivered, lost, ...junk]))
  const key = inboxKeys(crypto.randomBytes(32)).key
  const dht = {
    connect() {
      const socket = fakeSocket()
      socket.destroy = () => {}
      return socket // never opens
    }
  }
  const feedback = new Feedback(dht, dir, { key, ...FAST, connectTimeout: 50 })
  await feedback.ready()
  t.is(feedback.list().length, RATES.kept + 3, 'the lost copy is dropped, the junk too')
  await feedback.send({ kind: 'feedback', message: 'new' })
  t.is(feedback.list().length, RATES.kept + 1, 'the newest delivered ones, and the queued one')
  t.ok(feedback.list().every((report) => report.at >= 1003 || report.status === 'queued'))
  // Closing while it tries to connect
  await sleep(10)
  await feedback.close()
  t.pass('closed while connecting')
})
