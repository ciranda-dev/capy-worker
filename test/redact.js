const test = require('brittle')
const { redact, redactTyped } = require('../workers/lib/redact')
const { generateWords } = require('../workers/lib/identity')

// What a report may never carry: planted in errors the way they'd show up, then looked
// for after redaction
const WORDS = generateWords()
const KEY_HEX = 'a1'.repeat(32)
const KEY_Z32 = 'ybndrfg8ejkmcpqxot1uwisza345h769ybndrfg8ejkmcpqxot1u'
const INVITE = 'yryy' + 'ejkmcpqxot1uwisza345h769ybndrfg8'.repeat(3)
const SECRETS = {
  words: WORDS,
  values: [
    { text: 'Bruno Costa', label: '[name]' },
    { text: 'Ana', label: '[name]' },
    { text: 'Design team', label: '[room]' },
    { text: INVITE, label: '[invite]' },
    { text: 'Room', label: '[name]' }, // a person called Room can't break the labels
    { text: ' ', label: '[name]' }, // nothing, and too short, are skipped
    { text: 'x', label: '[name]' },
    null
  ]
}

test('a label already in place never joins a run of your words', (t) => {
  // "invite" is a recovery word: next to the [invite] label it must not eat half of it
  const words = ['invite', 'room', ...generateWords().slice(2)]
  const out = redact(`no room for that (invite ${INVITE})`, {
    words,
    values: [{ text: INVITE, label: '[invite]' }]
  })
  t.ok(out.includes('[invite]'), out)
  t.absent(out.includes(']]'), 'no label cut in half')
})

test('the 24 words go, in a row, numbered or one per line', (t) => {
  const planted = [
    'restore failed for ' + WORDS.join(' '),
    WORDS.map((word, i) => `${i + 1}. ${word}`).join('\n'),
    'first two: ' + WORDS.slice(0, 2).join(', ') + ' and then nothing'
  ]
  for (const text of planted) {
    const out = redact(text, SECRETS)
    for (let i = 0; i < WORDS.length - 1; i++) {
      t.absent(out.includes(WORDS[i] + ' ' + WORDS[i + 1]), 'no two of the words together')
    }
    t.ok(out.includes('[words]'))
    t.is(redactTyped(text, SECRETS).includes('[words]'), true, 'typed text loses them too')
  }
  // Anyone's words: six recovery-list words in a row, even without knowing them
  t.is(redact('abandon ability able about above absent', {}), '[words]')
  t.is(redact('the call can open', {}), 'the call can open', 'a few list words are just words')
  t.is(redact('Q'.repeat(45), { words: null }), 'Q'.repeat(45), 'long, but not base64')
  t.is(redact('', SECRETS), '')
  t.is(redact(null, SECRETS), '')
  t.is(redactTyped(undefined, SECRETS), '')
  t.is(
    redact('abandon      ' + ' '.repeat(20) + 'ability', { words: ['abandon', 'ability'] }),
    'abandon' + ' '.repeat(26) + 'ability',
    'far apart is not a run'
  )
})

test('keys, invites, links, paths, files, e-mail and addresses go', (t) => {
  const error = [
    `Error: no room ${KEY_HEX} for ${KEY_Z32} (invite ${INVITE})`,
    '    at open (file:///Users/ana/Apps/Capy.app/Contents/Resources/app/workers/lib/room.js:12:3)',
    '    at /Users/ana/Desktop/notes/plan.js:1:1',
    `    blob http://127.0.0.1:41234/core/${KEY_HEX}?token=${'f0'.repeat(16)}`,
    "ENOENT: open '/Users/ana/Pictures/holiday photo.jpg' and contract.pdf",
    'C:\\Users\\Ana\\AppData\\Local\\Capy\\secret.txt',
    'mail ana@example.com from 192.168.1.20:4000, pear://abcdef',
    'data iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
  ].join('\n')
  const out = redact(error, SECRETS)
  for (const secret of [
    KEY_HEX,
    KEY_Z32,
    INVITE,
    'ana',
    'Ana',
    'holiday',
    'contract',
    'secret',
    'example.com',
    '192.168',
    'iVBOR',
    'pear://',
    'Desktop',
    'f0f0'
  ]) {
    t.absent(out.includes(secret), 'no ' + secret)
  }
  t.ok(
    out.includes('(workers/lib/[name].js:12:3)'),
    'the app’s own code keeps its place (a person named Room aside)'
  )
  t.ok(out.includes('[invite]') && out.includes('[key]') && out.includes('[link]'))
  t.ok(out.includes('[path]') && out.includes('[file]') && out.includes('[email]'))
  t.ok(out.includes('[ip]') && out.includes('[data]'))
  t.is(redact(out, SECRETS), out, 'redacting again changes nothing')
  t.is(
    redact('see node_modules/@qvac/llm-llamacpp/build/Release/qvac-llm-v1.node', {}),
    'see node_modules/@qvac/llm-llamacpp/build/Release/qvac-llm-v1.node',
    'a code path is not base64'
  )
  t.is(redact('/a/b', {}), '[path]')
})

test('names this device knows go from diagnostics, and stay in what you typed', (t) => {
  const text = 'Bruno Costa joined Design team; ana said hi to ANA and Anabel. Room [room]'
  const out = redact(text, SECRETS)
  t.is(out, '[name] joined [room]; [name] said hi to [name] and Anabel. [name] [room]')
  t.is(redact(out, SECRETS), out, 'stable')
  const typed = redactTyped(
    `Bruno Costa can’t join Design team with ${INVITE} or ${KEY_HEX} (http://x)`,
    SECRETS
  )
  t.is(typed, 'Bruno Costa can’t join Design team with [invite] or [key] ([link])')
  t.is(redactTyped('plain', {}), 'plain', 'no secrets given')
  t.is(
    redactTyped('It froze on /Users/ana/Documents/notes.txt and renderer/js/app.js', {}),
    'It froze on [path] and renderer/js/app.js',
    'a path says whose computer it is; the app’s own code stays'
  )
})
