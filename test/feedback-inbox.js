const test = require('brittle')
const b4a = require('b4a')
const c = require('compact-encoding')
const fs = require('fs')
const path = require('path')
const crypto = require('hypercore-crypto')
const Feedback = require('../workers/lib/feedback')
const { generateWords } = require('../workers/lib/identity')
const { LIMITS, inboxKeys } = Feedback
const { sleep } = require('./helpers')
const {
  FAST,
  SHOT,
  fakeSocket,
  network,
  startInbox,
  channelOn,
  newId,
  aSummary
} = require('./helpers/feedback')

async function startClient(t, node, key, opts = {}) {
  const dir = opts.dir || (await t.tmp())
  const feedback = new Feedback(node(), dir, { key, ...FAST, ...opts })
  await feedback.ready()
  t.teardown(() => feedback.close(), { order: 0 })
  return feedback
}

// Resolves once the client's list passes `check`
function until(feedback, check) {
  if (check(feedback.list())) return Promise.resolve()
  return new Promise((resolve) => {
    feedback.on('reports', function onreports({ reports }) {
      if (!check(reports)) return
      feedback.removeListener('reports', onreports)
      resolve()
    })
  })
}

const statusOf = (feedback, id) => feedback.list().find((report) => report.id === id)?.status

test('feedback, a bug with a screenshot and an error report reach the inbox, sealed', async (t) => {
  const node = await network(t)
  const inbox = await startInbox(t, node)
  const dir = await t.tmp()
  const feedback = await startClient(t, node, inbox.key, {
    dir,
    env: { bare: '1.34.0' },
    network: () => aSummary()
  })
  t.ok(feedback.status().ready)
  t.alike(
    feedback.prepare({ kind: 'error', diagnostics: {} }, {}).diagnostics.network,
    aSummary(),
    'the preview has the network as it is'
  )
  const words = generateWords()
  const secrets = { words, values: [{ text: 'Bruno', label: '[name]' }] }

  const sent = [
    await feedback.send({ kind: 'feedback', message: 'Love the capybara' }, secrets),
    await feedback.send(
      { kind: 'bug', happened: 'The call froze', expected: 'It goes on', screenshot: SHOT },
      secrets
    ),
    await feedback.send(
      {
        kind: 'error',
        diagnostics: {
          app: '1.0.0',
          errors: [{ source: 'window', message: 'Bruno broke ' + words.join(' ') }]
        }
      },
      secrets,
      { auto: true }
    )
  ]
  await until(feedback, (reports) => reports.every((report) => report.status === 'delivered'))
  t.ok(
    feedback.list().every((report) => report.deliveredAt > 0),
    'delivered, with when'
  )

  // The outbox is empty, and nothing readable was ever in it
  t.alike(fs.readdirSync(path.join(dir, 'outbox')), [])
  const kept = fs.readdirSync(inbox.reportsDir)
  t.is(kept.length, 3)
  for (const name of kept) {
    const raw = fs.readFileSync(path.join(inbox.reportsDir, name), 'utf8')
    t.absent(raw.includes('capybara') || raw.includes('froze'), 'sealed on the inbox’s disk too')
  }

  const list = await inbox.list()
  t.alike(list.map((report) => report.kind).sort(), ['bug', 'error', 'feedback'])
  t.ok(list.some((report) => report.summary === 'Love the capybara'))
  t.ok(list.some((report) => report.summary === 'The call froze'))
  t.ok(
    list.some((report) => report.summary === '[name] broke [words]'),
    'the error’s first line'
  )
  const bug = await inbox.show(sent[1].id)
  t.is(bug.expected, 'It goes on')
  t.alike(bug.screenshot, SHOT)
  const error = await inbox.show(sent[2].id)
  t.is(error.diagnostics.bare, '1.34.0')
  t.alike(error.diagnostics.network, aSummary(), 'the network, as the inbox opens it')
  t.absent('diagnostics' in (await inbox.show(sent[0].id)), 'nothing of it without diagnostics')
  t.absent(JSON.stringify(error).includes(words[0] + ' ' + words[1]), 'no words')
  t.is(await inbox.show(newId()), null)

  // Your reports stay listed across a restart
  await feedback.close()
  const again = await startClient(t, node, inbox.key, { dir })
  t.alike(
    again.list().map((report) => report.status),
    ['delivered', 'delivered', 'delivered']
  )
  t.is(again.list()[0].kind, 'error', 'newest first')
})

test('the inbox stopped: reports wait in the outbox, sealed, and go when it’s back', async (t) => {
  const node = await network(t)
  const inboxDir = await t.tmp()
  const first = await startInbox(t, node, { dir: inboxDir })
  const key = first.key
  await first.close()

  const dir = await t.tmp()
  const feedback = await startClient(t, node, key, { dir })
  const { id } = await feedback.send({ kind: 'feedback', message: 'Are you there?' })
  await sleep(1500)
  t.is(statusOf(feedback, id), 'queued', 'still waiting')
  t.ok(feedback.attempt >= 1, 'it tried again')
  t.ok(feedback.lastError, 'and says why: ' + feedback.lastError)
  const sealed = fs.readFileSync(path.join(dir, 'outbox', id + '.report'))
  t.absent(b4a.toString(sealed).includes('there?'), 'unreadable at rest')

  const inbox = await startInbox(t, node, { dir: inboxDir })
  t.is(inbox.key, key, 'the same folder, the same key')
  await until(feedback, () => statusOf(feedback, id) === 'delivered')
  t.is((await inbox.show(id)).message, 'Are you there?')
})

test('a fake inbox can’t take a report: another key, or the right key without its secret', async (t) => {
  const node = await network(t)
  const real = inboxKeys(crypto.randomBytes(32))
  // Someone listens with a key pair of their own: dialing the inbox's key never reaches it
  const other = node().createServer(() => t.fail('the wrong inbox got a connection'))
  await other.listen(crypto.keyPair())
  t.teardown(() => other.close())
  // Someone claims the inbox's public key without its secret key: the handshake fails
  const fake = node().createServer(() => t.fail('the fake inbox got a connection'))
  try {
    await fake.listen({ publicKey: real.dht.publicKey, secretKey: crypto.keyPair().secretKey })
  } catch {}
  t.teardown(() => fake.close())

  const feedback = await startClient(t, node, real.key)
  const { id } = await feedback.send({ kind: 'feedback', message: 'For the team only' })
  await sleep(2500)
  t.is(statusOf(feedback, id), 'queued', 'never delivered, still waiting')
})

test('the client double-checks who answered, and gives up on a connection that never opens', async (t) => {
  const real = inboxKeys(crypto.randomBytes(32))
  const opened = []
  const dht = {
    connect(key, { keyPair }) {
      opened.push(keyPair.publicKey)
      const socket = fakeSocket()
      socket.destroy = () => socket.emit('close')
      if (opened.length === 1) {
        socket.remotePublicKey = crypto.keyPair().publicKey
        setTimeout(() => socket.emit('open'), 10)
      }
      return socket
    }
  }
  const feedback = new Feedback(dht, await t.tmp(), { key: real.key, ...FAST, connectTimeout: 100 })
  await feedback.ready()
  t.teardown(() => feedback.close())
  const { id } = await feedback.send({ kind: 'feedback', message: 'hi' })
  await sleep(150)
  t.is(feedback.lastError, 'WRONG_INBOX')
  await sleep(500)
  t.is(feedback.lastError, 'CONNECT_TIMEOUT')
  t.is(statusOf(feedback, id), 'queued')
  t.ok(opened.length >= 2)
  t.absent(b4a.equals(opened[0], opened[1]), 'a new key for each connection')
})

test('an inbox that never answers, answers garbage, or says busy: reports stay queued', async (t) => {
  const node = await network(t)
  const keys = inboxKeys(crypto.randomBytes(32))
  let mode = 'silent'
  const seen = []
  const server = node().createServer((socket) => {
    socket.on('error', () => {})
    channelOn(socket, {
      ack: c.raw,
      onreport(report, channel) {
        seen.push(report.id)
        const answer = (value) => channel.messages[1].send(b4a.from(JSON.stringify(value)))
        if (mode === 'garbage') {
          channel.messages[1].send(crypto.randomBytes(40)) // not even a string
          channel.messages[1].send(c.encode(c.string, 'x'.repeat(LIMITS.ack + 1)))
          channel.messages[1].send(c.encode(c.json, { id: newId(), ok: true })) // someone else's
          channel.messages[1].send(c.encode(c.json, null))
          channel.messages[1].send(c.encode(c.json, { id: 5, ok: true }))
        } else if (mode === 'busy') {
          channel.messages[1].send(c.encode(c.json, { id: report.id, ok: false, error: 'busy' }))
          channel.messages[1].send(c.encode(c.json, { id: report.id, ok: true })) // a second answer is ignored
        } else if (mode === 'close') {
          socket.destroy()
        } else if (mode === 'refuse') {
          channel.messages[1].send(c.encode(c.json, { id: report.id, ok: false, error: 'invalid' }))
        }
        if (mode === 'never') answer({})
      }
    })
  })
  await server.listen(keys.dht)
  t.teardown(() => server.close())

  const feedback = await startClient(t, node, keys.key)
  const { id } = await feedback.send({ kind: 'feedback', message: 'anyone?' })
  for (const next of ['silent', 'garbage', 'busy', 'close']) {
    mode = next
    const before = seen.length
    while (seen.length === before) await sleep(50)
    await sleep(100)
    t.is(statusOf(feedback, id), 'queued', next + ': still queued')
  }
  t.ok(fs.existsSync(path.join(feedback.outbox, id + '.report')), 'and still in the outbox')
  mode = 'refuse'
  await until(feedback, () => statusOf(feedback, id) === 'refused')
  await sleep(50)
  t.absent(fs.existsSync(path.join(feedback.outbox, id + '.report')), 'refused for good, and gone')
  t.is(feedback.attempt, 0)
})
