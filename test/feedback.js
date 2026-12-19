const test = require('brittle')
const b4a = require('b4a')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const Feedback = require('../workers/lib/feedback')
const { generateWords } = require('../workers/lib/identity')
const {
  LIMITS,
  buildReport,
  checkReport,
  secretsOf,
  parseKey,
  inboxKeys,
  reportEncoding,
  jsonUpTo
} = Feedback
const { SHOT, network, newId, aSummary } = require('./helpers/feedback')

test('the key: z32 or hex, the inbox’s two keys, from one seed', (t) => {
  const seed = crypto.randomBytes(32)
  const keys = inboxKeys(seed)
  t.is(inboxKeys(seed).key, keys.key, 'the same seed, the same key')
  const key = parseKey(keys.key)
  t.alike(key.dht, keys.dht.publicKey)
  t.alike(key.seal, keys.seal.publicKey)
  const hex = b4a.toString(b4a.concat([key.dht, key.seal]), 'hex')
  t.is(parseKey('  ' + hex.toUpperCase() + ' ').text, keys.key)
  for (const bad of [
    '',
    'nope',
    keys.key.slice(0, 52),
    hex.slice(2),
    null,
    42,
    'pear://' + keys.key
  ]) {
    t.exception(() => parseKey(bad), /not a feedback key/)
  }
})

test('a report holds only its fields, cut to size, redacted, and the inbox checks it', (t) => {
  const words = generateWords()
  const secrets = {
    words,
    values: [
      { text: 'Bruno', label: '[name]' },
      { text: 'Design', label: '[room]' }
    ]
  }
  const feedback = buildReport(
    { kind: 'feedback', message: '  Love it, Bruno! ' + words.join(' '), extra: 1 },
    secrets
  )
  t.alike(
    feedback,
    { kind: 'feedback', message: 'Love it, Bruno! [words]' },
    'unknown fields dropped, words gone'
  )
  const bug = buildReport(
    {
      kind: 'bug',
      happened: 'Lorem ipsum. '.repeat(400),
      expected: null,
      screenshot: SHOT,
      diagnostics: {
        app: '1.0.0',
        os: 'darwin',
        osVersion: '15.1',
        arch: 'arm64',
        electron: '40.10.6',
        chrome: '144',
        node: 22,
        bare: 'from the window',
        flags: {
          theme: 'dark',
          accent: 2,
          readReceipts: true,
          'bad name': true,
          long: 'x'.repeat(40),
          nan: NaN,
          nested: {},
          ...Object.fromEntries(
            Array.from({ length: 30 }, (v, i) => ['f' + 'abcdefghijklmnopqrstuvwxyzabcd'[i], true])
          )
        },
        errors: [
          ...Array.from({ length: LIMITS.errors + 5 }, (v, i) => ({
            source: 'window',
            at: i,
            message: 'boom ' + i
          })),
          {
            source: 'worker',
            at: 1,
            message: 'Bruno left Design',
            code: 1,
            stderr: 'trace\n'.repeat(1000),
            count: 3
          },
          {
            source: 'ai-worker',
            code: null,
            stack: 'at /Users/bruno/x.js:1:1',
            message: null,
            count: 1
          },
          { source: 'elsewhere', message: 'dropped' },
          null
        ]
      }
    },
    secrets,
    { bare: '1.34.0', pearRuntime: '1.3.1' }
  )
  t.is(bug.happened.length, LIMITS.text)
  t.absent('expected' in bug, 'empty fields stay out')
  t.alike(bug.screenshot, SHOT)
  const d = bug.diagnostics
  t.is(d.bare, '1.34.0', 'the worker’s own versions win')
  t.is(d.pearRuntime, '1.3.1')
  t.absent('node' in d, 'a version is text')
  t.is(d.flags.theme, 'dark')
  t.is(d.flags.accent, 2)
  t.absent('bad name' in d.flags || 'long' in d.flags || 'nan' in d.flags || 'nested' in d.flags)
  t.ok(Object.keys(d.flags).length <= LIMITS.flags)
  t.is(d.errors.length, LIMITS.errors - 2, 'the newest 30, minus the ones that aren’t errors')
  const worker = d.errors.find((entry) => entry.source === 'worker')
  t.is(worker.message, '[name] left [room]')
  t.is(worker.code, 1)
  t.is(worker.count, 3)
  t.is(worker.stderr.length, LIMITS.stderr, 'the tail of stderr')
  const ai = d.errors.find((entry) => entry.source === 'ai-worker')
  t.is(ai.code, null)
  t.is(ai.at, 0)
  t.is(ai.message, '')
  t.is(ai.stack, 'at [path]:1:1')
  t.absent('count' in ai)

  t.alike(buildReport(bug, secrets), bug, 'building it again changes nothing')
  const error = buildReport({ kind: 'error', diagnostics: [] })
  t.alike(error, { kind: 'error', diagnostics: {} })
  t.alike(buildReport({ kind: 'error', diagnostics: { flags: 'no' } }), {
    kind: 'error',
    diagnostics: {}
  })

  for (const [input, message] of [
    [null, /must be an object/],
    ['text', /must be an object/],
    [{ kind: 'spam' }, /feedback, a bug or an error/],
    [{ kind: 'feedback', message: '   ' }, /Write something/],
    [{ kind: 'bug', expected: 'it works' }, /what happened/],
    [{ kind: 'feedback', message: 5 }, /Text must be text/],
    [{ kind: 'feedback', message: 'x', screenshot: SHOT }, /no screenshot/],
    [
      { kind: 'bug', happened: 'x', screenshot: { type: 'image/svg+xml', data: '' } },
      /JPEG or a PNG/
    ],
    [{ kind: 'bug', happened: 'x', screenshot: { type: 'image/png', data: '<svg>' } }, /base64/],
    [{ kind: 'bug', happened: 'x', screenshot: { type: 'image/png', data: 5 } }, /base64/],
    [
      {
        kind: 'bug',
        happened: 'x',
        screenshot: { type: 'image/jpeg', data: 'A'.repeat(LIMITS.screenshot * 2) }
      },
      /too big/
    ],
    [{ kind: 'error', diagnostics: 'all of it' }, /Diagnostics must be an object/]
  ]) {
    t.exception(() => buildReport(input), message)
  }

  // The inbox's check: exactly a report, and the id its envelope said
  const id = newId()
  const sent = { v: 1, id, at: 5, ...bug }
  t.ok(checkReport(sent, id))
  t.absent(checkReport(sent, newId()), 'another id')
  t.absent(checkReport({ ...sent, v: 2 }, id), 'another version')
  t.absent(checkReport({ ...sent, at: 'now' }, id), 'no time')
  t.absent(checkReport({ ...sent, extra: 'x' }, id), 'a field a report doesn’t have')
  t.absent(checkReport({ ...sent, happened: 'x'.repeat(LIMITS.text + 1) }, id), 'too long')
  t.absent(checkReport({ ...sent, kind: 'spam' }, id), 'not a kind')
  t.absent(checkReport(null, id))
})

test('what this device knows by heart: the words, names, rooms, invites and keys', async (t) => {
  const words = generateWords()
  const session = {
    getWords: () => Promise.resolve(words),
    me: { name: 'Ana', key: 'a1'.repeat(32), tag: 'a1a1' },
    hostNames: ['Anas-MacBook.local'], // this computer's, and its devices' names
    account: {
      devices: { deviceNames: () => Promise.resolve(['Anas iPhone', 'Mac · ybndrf']) },
      roomList: {
        getRooms: () =>
          Promise.resolve([
            { id: 'r1', name: 'Design', invite: 'inv1' },
            { id: 'r2', name: 'Secret plans', invite: null, secure: {} },
            { id: 'r3', name: 'Gone', secure: {} }
          ])
      },
      members: {
        getMembers: (id) =>
          id === 'r3' ? Promise.reject(new Error('erased')) : Promise.resolve([{ name: 'Carla' }])
      },
      contactBook: { getContacts: () => Promise.resolve([{ name: 'Bruno', key: 'b2'.repeat(32) }]) }
    }
  }
  const secrets = await secretsOf(session)
  t.alike(secrets.words, words)
  const texts = secrets.values.map((value) => value.label + ' ' + value.text)
  for (const expected of [
    '[name] Ana',
    '[key] ' + 'a1'.repeat(32),
    '[name] #a1a1',
    '[room] Design',
    '[invite] inv1',
    '[key] r1',
    '[room] Secret plans',
    '[name] Carla',
    '[name] Bruno',
    '[key] ' + 'b2'.repeat(32),
    '[device] Anas-MacBook.local',
    '[device] Anas iPhone',
    '[device] Mac · ybndrf'
  ]) {
    t.ok(texts.includes(expected), expected)
  }
  const broken = {
    getWords: () => Promise.reject(new Error('No identity on this device')),
    me: null,
    account: {
      devices: { deviceNames: () => Promise.reject(new Error('closing')) },
      roomList: { getRooms: () => Promise.reject(new Error('closing')) },
      contactBook: { getContacts: () => Promise.reject(new Error('closing')) }
    }
  }
  t.alike(await secretsOf(broken), { words: [], values: [] })
  t.alike(await secretsOf({ getWords: () => Promise.resolve([]), me: null, account: null }), {
    words: [],
    values: []
  })
})

test('the codecs never throw: garbage, long and oversized frames decode to null', (t) => {
  const id = newId()
  const good = c.encode(reportEncoding, { id, sealed: b4a.from('sealed') })
  t.alike(c.decode(reportEncoding, good), { id, sealed: b4a.from('sealed') })
  t.is(
    c.decode(reportEncoding, c.encode(reportEncoding, { id: 'nope', sealed: b4a.alloc(1) })),
    null
  )
  const big = c.encode(reportEncoding, { id, sealed: b4a.alloc(LIMITS.sealed + 1) })
  t.is(c.decode(reportEncoding, big), null, 'over the size a report may be')
  t.is(c.decode(reportEncoding, good.subarray(0, 10)), null, 'cut short')
  t.is(c.decode(reportEncoding, b4a.from([0xff, 0xff, 0xff, 0xff])), null)
  const ack = jsonUpTo(10)
  t.alike(c.decode(ack, c.encode(ack, { ok: 1 })), { ok: 1 })
  t.is(c.decode(ack, c.encode(c.string, 'x'.repeat(11))), null, 'too long')
  t.is(c.decode(ack, c.encode(c.string, '{nope')), null, 'not JSON')
})

test('a report’s network summary: only its words and counts, the one the preview showed', (t) => {
  const summary = aSummary()
  const build = (network, env) =>
    buildReport({ kind: 'error', diagnostics: network === undefined ? {} : { network } }, {}, env)
      .diagnostics.network
  t.alike(build(undefined, { network: summary }), summary, 'the worker’s, as it is')
  t.alike(build(summary, { network: aSummary({ peers: 9 }) }).peers, 3, 'the preview’s wins')
  t.is(build(undefined, {}), undefined, 'none to say')
  t.is(build({ ...summary, status: 'great' }, {}), undefined, 'not a summary')
  t.is(build('limited', {}), undefined)

  // What isn't one of its words or counts goes
  const odd = build(
    {
      ...summary,
      ip: '203.0.113.42',
      dhtKey: 'ab'.repeat(32),
      reason: 'because',
      relay: 'yes',
      nat: 'symmetric',
      firewalled: 1,
      randomized: null,
      version: '6.34.1 on 203.0.113.42',
      port: 70000,
      peers: -1,
      connections: {
        direct: 1.5,
        relayed: '1',
        punches: { random: 2, extra: 5 },
        relaying: 'many',
        failures: [
          { code: 'not a code', at: 1 },
          { code: 'PEER_NOT_FOUND', at: 'now', relay: 1, retry: { relay: 'x', opened: 'x' } },
          { code: 'PEER_NOT_FOUND', at: 3, peer: 'ab'.repeat(32), retry: 'soon' },
          null,
          ...Array.from({ length: LIMITS.failures + 5 }, (v, i) => ({ code: 'ETIMEDOUT', at: i }))
        ]
      }
    },
    {}
  )
  t.alike(Object.keys(odd), Object.keys(summary), 'only a summary’s fields, in its order')
  t.alike(
    [odd.reason, odd.relay, odd.nat, odd.firewalled, odd.randomized, odd.version, odd.port],
    [null, false, null, false, false, null, null]
  )
  t.is(odd.peers, 0)
  t.alike(odd.connections.punches, { consistent: 0, random: 2, open: 0, tryLater: 0 })
  t.alike(odd.connections.relaying, { attempts: 0, successes: 0, aborts: 0 })
  t.alike(odd.connections.connects, { attempted: 0, opened: 0, accepted: 0 })
  t.alike([odd.connections.direct, odd.connections.relayed, odd.connections.failed], [0, 0, 0])
  t.alike(odd.connections.failures.slice(0, 2), [
    { code: 'PEER_NOT_FOUND', at: 0, relay: false, retry: { relay: false, opened: null } },
    { code: 'PEER_NOT_FOUND', at: 3, relay: false, retry: null }
  ])
  t.ok(odd.connections.failures.length <= LIMITS.failures, 'the latest few')
  t.absent(JSON.stringify(odd).includes('203.0.113') || JSON.stringify(odd).includes('abab'))
  t.alike(build({ status: 'offline', reason: 'loss' }, {}), {
    status: 'offline',
    reason: 'loss',
    relay: false,
    nat: null,
    firewalled: false,
    randomized: false,
    version: null,
    port: null,
    peers: 0,
    connections: {
      direct: 0,
      relayed: 0,
      failed: 0,
      punches: { consistent: 0, random: 0, open: 0, tryLater: 0 },
      relaying: { attempts: 0, successes: 0, aborts: 0 },
      connects: { attempted: 0, opened: 0, accepted: 0 },
      failures: []
    },
    calls: [],
    callLog: null
  })

  // The call connections: their level and their numbers, and nothing else
  t.alike(build(summary, {}).calls, aSummary().calls, 'the readings as they are')
  t.alike(
    build({ ...summary, calls: [{ level: 'great', rtt: 'x', lost: -1, jitter: null }] }, {}).calls,
    [{ level: null, rtt: null, lost: null, jitter: null, relayed: false }],
    'a reading that is not one keeps nothing but its shape'
  )
  t.alike(build({ ...summary, calls: [null, 'x', 7] }, {}).calls, [], 'and what is not an object')

  // A call's diagnostics (calllog.js): its lines, each only that file's words and numbers
  const lines = ['3 relay poor rtt=420 lost=9 send=310 lag=280 links=1 asr llm', '4 direct good']
  t.alike(
    build({ ...summary, callLog: { ongoing: true, lines: [...lines, '5 direct good Ana', 7] } }, {})
      .callLog,
    { ongoing: true, lines },
    'the lines it writes, and nothing else'
  )
  t.alike(
    build({ ...summary, callLog: { ongoing: 'yes', lines: ['x'] } }, {}).callLog,
    null,
    'none left: none'
  )
  t.is(build({ ...summary, callLog: { lines: 'x' } }, {}).callLog, null)
  t.is(build({ ...summary, callLog: 'lots' }, {}).callLog, null)
  const many = Array.from({ length: 2000 }, (_, i) => i + ' direct good')
  const kept = build({ ...summary, callLog: { ongoing: false, lines: many } }, {}).callLog
  t.is(kept.lines.length, 900, 'the last 15 minutes')
  t.is(kept.lines[0], '1100 direct good')

  // A peer the network couldn't reach is an error of its own in the log
  const trouble = {
    source: 'network',
    at: 7,
    message: "A peer couldn't be reached: the hole-punch failed (HOLEPUNCH_ABORTED)"
  }
  t.alike(buildReport({ kind: 'error', diagnostics: { errors: [trouble] } }).diagnostics.errors, [
    trouble
  ])

  // An error says the version it happened in, and the report lists the newest first;
  // the inbox, which only checks, keeps the order an older app sent (oldest first) as it is
  const entries = [
    { source: 'window', at: 1, app: '1.0.8', message: 'FLAT is not defined' },
    { source: 'worker', at: 3, app: '1.0.10', message: 'newest' },
    { source: 'promise', at: 2, app: 1, message: 'no version' }
  ]
  const sorted = buildReport({ kind: 'error', diagnostics: { errors: entries } }).diagnostics.errors
  t.alike(
    sorted.map((entry) => entry.message),
    ['newest', 'no version', 'FLAT is not defined']
  )
  t.is(sorted[0].app, '1.0.10')
  t.absent('app' in sorted[1], 'a version is text')
  const old = { kind: 'error', diagnostics: { errors: entries.map(({ app, ...rest }) => rest) } }
  t.ok(checkReport({ v: 1, id: '1'.repeat(32), at: 1, ...old }, '1'.repeat(32)), 'an old one reads')
  t.alike(
    buildReport(old, {}, {}, { scrub: false }).diagnostics.errors.map((entry) => entry.at),
    [1, 3, 2],
    'in the order it came'
  )

  // Built again, or checked by the inbox, it reads the same
  const report = buildReport({ kind: 'bug', happened: 'x', diagnostics: { network: summary } })
  t.alike(buildReport(report), report)
  t.ok(checkReport({ v: 1, id: '0'.repeat(32), at: 1, ...report }, '0'.repeat(32)))
})
