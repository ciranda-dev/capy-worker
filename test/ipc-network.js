const test = require('brittle')
const { keysOf } = require('../workers/lib/blind')
const { Relays } = require('../workers/lib/relays')
const { setup, json, parsed } = require('./helpers/ipc')

test('should hand the blind peer keys to the mirror and answer with its status', async (t) => {
  const key = 'axbh8o6daxbh8o6daxbh8o6daxbh8o6daxbh8o6daxbh8o6daxbo'
  let keys = []
  const mirror = {
    setKeys: (list) => {
      keys = keysOf(list) // the real check: it throws, as Mirror does, before anything changes
      return Promise.resolve()
    },
    status: () => keys.map((key) => ({ key, connected: false }))
  }
  const { handle, written } = setup({ mirror })

  await handle(json({ type: 'get-blind-peers' }))
  await handle(json({ type: 'blind-peers', keys: [key, key] }))
  await handle(json({ type: 'blind-peers', keys: ['not a key'] }))
  await handle(json({ type: 'blind-peers' }))

  t.alike(parsed(written), [
    { type: 'blind-peers', peers: [] },
    { type: 'blind-peers', peers: [{ key, connected: false }] },
    {
      type: 'error',
      request: 'blind-peers',
      message: 'That is not a blind peer key: paste the key it printed when it started'
    },
    { type: 'error', request: 'blind-peers', message: 'keys must be a list of blind peer keys' }
  ])
  t.alike(keys, [key], 'a refused list changes nothing')
})

test('should hand the blind relay keys to the swarm and say how many it uses', async (t) => {
  const key = 'axbh8o6daxbh8o6daxbh8o6daxbh8o6daxbh8o6daxbh8o6daxbo'
  const relays = new Relays()
  const { handle, written } = setup({ relays })
  await handle(json({ type: 'blind-relays', keys: [key, 'not a key', key] }))
  t.alike(parsed(written), [{ type: 'blind-relays', count: 1 }])
  t.is(relays.keys.length, 1)

  // A worker made without relays answers that none are in use
  const without = setup()
  await without.handle(json({ type: 'blind-relays', keys: [key] }))
  t.alike(parsed(without.written), [{ type: 'blind-relays', count: 0 }])
})

test('should answer Settings → Network, test it, and watch it while the tab is open', async (t) => {
  const calls = []
  const network = {
    status: () => ({ status: 'good', peers: 2 }),
    test: () => {
      calls.push('test')
      return Promise.resolve({ status: 'good', peers: 2, test: { asked: 5, answered: 5 } })
    },
    watch: () => calls.push('watch'),
    unwatch: () => calls.push('unwatch')
  }
  const { handle, written } = setup({ network })
  await handle(json({ type: 'get-network' }))
  await handle(json({ type: 'watch-network' }))
  await handle(json({ type: 'test-network' }))
  await handle(json({ type: 'unwatch-network' }))
  t.alike(calls, ['watch', 'test', 'unwatch'])
  t.alike(parsed(written), [
    { type: 'network', status: 'good', peers: 2 },
    { type: 'network', status: 'good', peers: 2 },
    { type: 'network', status: 'good', peers: 2, test: { asked: 5, answered: 5 } }
  ])

  // A test that fails answers an error the tab waits for
  network.test = () => Promise.reject(new Error('Node destroyed'))
  written.length = 0
  await handle(json({ type: 'test-network' }))
  t.alike(parsed(written), [{ type: 'error', request: 'test-network', message: 'Node destroyed' }])
})

test('should answer the lobby’s connection check with a test of the room (12.9, 16v)', async (t) => {
  const asked = []
  const network = {
    callTest: async (key, run, opts) => {
      asked.push({ key, opts, probe: await run() })
      return { source: 'peers', level: 'good', rtt: 30 }
    }
  }
  const session = {
    requireAccount: () => ({ callState: { probeRoom: (id, shape) => ({ id, shape }) } })
  }
  const { handle, written } = setup({ network, session })
  const shape = { video: 600000 }
  await handle(json({ type: 'test-connection', roomId: 'r1', ref: 7, shape }))
  await handle(json({ type: 'test-connection', roomId: 'r1', ref: 8, fresh: false, shape: 'x' }))
  t.alike(asked, [
    { key: 'r1', opts: { fresh: true }, probe: { id: 'r1', shape } },
    { key: 'r1', opts: { fresh: false }, probe: { id: 'r1', shape: null } }
  ])
  t.alike(parsed(written), [
    { type: 'connection-test', ref: 7, roomId: 'r1', source: 'peers', level: 'good', rtt: 30 },
    { type: 'connection-test', ref: 8, roomId: 'r1', source: 'peers', level: 'good', rtt: 30 }
  ])
})

test('should hand reports to the feedback outbox, redacted with what the session knows (9.7)', async (t) => {
  const calls = []
  const words = ['abandon', 'ability']
  const session = { getWords: () => Promise.resolve(words), me: null, account: null }
  const feedback = {
    setKey: (key) => {
      calls.push(['setKey', key])
      if (key === 'bad') throw new Error('That is not a feedback key')
    },
    prepare: (report, secrets) => ({ ...report, words: secrets.words }),
    send: (report, secrets, { auto }) => {
      calls.push(['send', report.kind, secrets.words, auto])
      return Promise.resolve({ id: 'f'.repeat(32), kind: report.kind, at: 1 })
    },
    status: () => ({ ready: true, reports: [] })
  }
  const { handle, written } = setup({ session, feedback })
  await handle(json({ type: 'feedback-key', key: 'k' }))
  await handle(json({ type: 'feedback-key', key: 'bad' }))
  await handle(json({ type: 'feedback-preview', ref: 1, report: { kind: 'bug' } }))
  await handle(json({ type: 'feedback-send', ref: 2, report: { kind: 'error' }, auto: true }))
  await handle(json({ type: 'feedback-send', ref: 3, report: { kind: 'feedback' }, auto: 'yes' }))
  await handle(json({ type: 'get-feedback' }))
  t.alike(calls, [
    ['setKey', 'k'],
    ['setKey', 'bad'],
    ['send', 'error', words, true],
    ['send', 'feedback', words, false]
  ])
  t.alike(parsed(written), [
    { type: 'error', request: 'feedback-key', message: 'That is not a feedback key' },
    { type: 'feedback-preview', ref: 1, report: { kind: 'bug', words } },
    { type: 'feedback-sent', ref: 2, id: 'f'.repeat(32), kind: 'error', at: 1 },
    { type: 'feedback-sent', ref: 3, id: 'f'.repeat(32), kind: 'feedback', at: 1 },
    { type: 'feedback-reports', ready: true, reports: [] }
  ])
})

test('should hand main’s seal answers to the sealer, and none without one (13.2)', async (t) => {
  const answers = []
  const { handle, written } = setup({ sealer: { answer: (message) => answers.push(message) } })
  await handle(json({ type: 'sealed', ref: 1, ok: true, sealed: 'c2VhbGVk' }))
  t.alike(answers, [{ type: 'sealed', ref: 1, ok: true, sealed: 'c2VhbGVk' }])
  t.alike(written, [], 'nothing answers it')
  const none = setup()
  await none.handle(json({ type: 'sealed', ref: 2, ok: false, reason: 'failed' }))
  t.alike(none.written, [], 'a worker with no sealer drops it')
})

test('should hand the push forwarding blind peers to the mirror (mobile 0.0.4)', async (t) => {
  const key = 'axbh8o6daxbh8o6daxbh8o6daxbh8o6daxbh8o6daxbh8o6daxbo'
  const calls = []
  const mirror = {
    setPushKeys: (list) => calls.push(['push', list === null ? null : keysOf(list)]),
    setKeys: (list) => calls.push(['keys', keysOf(list)]),
    status: () => []
  }
  const { handle, written } = setup({ mirror })
  await handle(json({ type: 'blind-peers', keys: [key], push: [key] }))
  await handle(json({ type: 'blind-peers', keys: [key], push: null }))
  await handle(json({ type: 'blind-peers', keys: [key] })) // an app that names none keeps the last
  await handle(json({ type: 'blind-peers', keys: [key], push: ['not a key'] }))
  t.alike(calls, [
    ['push', [key]],
    ['keys', [key]],
    ['push', null],
    ['keys', [key]],
    ['keys', [key]]
  ])
  t.alike(parsed(written).at(-1), {
    type: 'error',
    request: 'blind-peers',
    message: 'That is not a blind peer key: paste the key it printed when it started'
  })
})

test('should hand the blind peers that forward a watch’s pushes to the mirror (capy-watch)', async (t) => {
  const key = 'axbh8o6daxbh8o6daxbh8o6daxbh8o6daxbh8o6daxbh8o6daxbo'
  const calls = []
  const mirror = {
    setPushKeys: (list) => calls.push(['push', list]),
    setWatchPushKeys: (list) => calls.push(['watch', list === null ? null : keysOf(list)]),
    setKeys: (list) => calls.push(['keys', keysOf(list)]),
    status: () => []
  }
  const { handle, written } = setup({ mirror })
  await handle(json({ type: 'blind-peers', keys: [key], watch: [key] }))
  await handle(json({ type: 'blind-peers', keys: [key], push: [key], watch: null }))
  await handle(json({ type: 'blind-peers', keys: [key] })) // an app that names none keeps the last
  await handle(json({ type: 'blind-peers', keys: [key], watch: ['not a key'] }))
  t.alike(calls, [
    ['watch', [key]],
    ['keys', [key]],
    ['push', [key]],
    ['watch', null],
    ['keys', [key]],
    ['keys', [key]]
  ])
  t.alike(parsed(written).at(-1), {
    type: 'error',
    request: 'blind-peers',
    message: 'That is not a blind peer key: paste the key it printed when it started'
  })
})

test("should answer a phone's push topics (mobile 0.0.4)", async (t) => {
  const topics = [{ roomId: 'r1', message: 'aa'.repeat(32), ring: 'bb'.repeat(32) }]
  const { handle, written } = setup({
    session: {
      requireAccount: () => ({ roomList: { getPushTopics: () => Promise.resolve(topics) } })
    }
  })
  await handle(json({ type: 'get-push-topics' }))
  t.alike(parsed(written), [{ type: 'push-topics', topics }])
})
