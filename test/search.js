const test = require('brittle')
const { fold, termsOf, snippetOf, minutesLines, searchRoom } = require('../workers/lib/search')

const ANA = 'aa'.repeat(32)
const BEA = 'bb'.repeat(32)

test('should fold case and accents one character for one', (t) => {
  t.is(fold('Decisão ÁRVORE'), 'decisao arvore')
  t.is(fold('İstanbul'), 'istanbul', 'the dotted I is one letter again')
  t.is(fold('한국 Linux'), '한국 linux', 'a Hangul syllable stays whole')
  t.is(fold('ship 🚀 it').length, 'ship 🚀 it'.length)
  t.is(fold(42), '42')
  // Arabic as one spelling: no harakat or tatweel, one alef, ى as ي and ة as ه
  t.is(fold('أَحْمَد'), 'احمد')
  t.is(fold('إبراهيم وآمنة'), 'ابراهيم وامنه')
  t.is(fold('مـــدرســة مستشفى'), 'مدرسه مستشفي')
  t.is(fold('ٱلله'), 'الله')
})

test('should take the words of a query, each once, up to 8', (t) => {
  t.alike(termsOf('  Linux, linux; AppImage!'), ['linux', 'appimage'])
  t.alike(termsOf('decisão'), ['decisao'])
  t.is(termsOf('a b c d e f g h i j').length, 8)
  t.alike(termsOf('...'), [])
  t.alike(termsOf(null), [])
})

test('should cut a snippet around the first word found and mark every word in it', (t) => {
  const text = 'We ship macOS first and Linux right after, Linux users are half of the testers'
  const snippet = snippetOf(text, ['linux'])
  t.is(snippet.text, text, 'short: all of it')
  t.alike(
    snippet.ranges.map(([from, to]) => snippet.text.slice(from, to)),
    ['Linux', 'Linux']
  )
  t.is(snippetOf(text, ['linux', 'windows']), null, 'every word must be there')
  t.alike(snippetOf('A decisão foi tomada', ['decisao']).ranges, [[2, 9]])
  // what is marked is where it is in the text, Arabic marks and all
  const arabic = snippetOf('قال أَحْمَدُ: المدرسة جاهزة', termsOf('احمد المدرسه'))
  t.alike(
    arabic.ranges.map(([from, to]) => arabic.text.slice(from, to)),
    ['أَحْمَدُ', 'المدرسة']
  )
  t.alike(termsOf('أحمد'), ['احمد'], 'the query is folded the same way')
})

test('should cut a long text at spaces, with an ellipsis on each cut side', (t) => {
  const before = 'word '.repeat(40)
  const after = ' more'.repeat(60)
  const text = before + 'The Linux build ships Friday' + after
  const snippet = snippetOf(text, ['linux', 'friday'])
  t.ok(snippet.text.startsWith('…'), 'cut before')
  t.ok(snippet.text.endsWith('…'), 'cut after')
  t.ok(snippet.text.length < 230)
  t.ok(snippet.text.slice(1).startsWith('word '), 'starts on a whole word')
  t.ok(snippet.text.slice(0, -1).endsWith(' more'), 'and ends on one')
  const marked = snippet.ranges.map(([from, to]) => snippet.text.slice(from, to))
  t.alike(marked, ['Linux', 'Friday'])
  const nospace = 'x'.repeat(100) + 'linux' + 'y'.repeat(200)
  const solid = snippetOf(nospace, ['linux'])
  t.is(solid.text.slice(1, -1), nospace.slice(30, 240), 'no space to cut at: by characters')
})

test('should read the lines of the minutes, whatever wrote them', (t) => {
  t.alike(minutesLines(null), [])
  t.alike(minutesLines('minutes'), [])
  const lines = minutesLines({
    title: 'Beta',
    summary: ' ',
    topics: [{ title: 'Platforms', summary: 'Which ones' }, null],
    decisions: ['Ship on Linux', 5],
    actionItems: [{ task: 'Build it', owner: 'Bea' }, { task: 'Notes' }],
    openQuestions: ['Windows?'],
    nextSteps: ['Demo']
  })
  t.alike(lines, [
    { field: 'title', text: 'Beta' },
    { field: 'topic', text: 'Platforms: Which ones' },
    { field: 'decision', text: 'Ship on Linux' },
    { field: 'task', text: 'Build it — Bea' },
    { field: 'task', text: 'Notes' },
    { field: 'question', text: 'Windows?' },
    { field: 'step', text: 'Demo' }
  ])
  t.alike(minutesLines({ topics: 'not a list', decisions: { 0: 'x' } }), [], 'lists that are not')
})

test('should search the calls, newest first, and the messages', (t) => {
  const calls = [
    {
      callId: '001760850000000-0a1b2c3d',
      startedAt: 1760850000000,
      minutes: { title: 'Beta platforms', decisions: ['Ship the beta on macOS and Linux'] },
      segments: [
        { key: ANA, startMs: 0, text: 'Which platforms?' },
        { key: BEA, startMs: 6000, text: 'Linux right after macOS' },
        { key: ANA, startMs: 9000, text: '' }
      ]
    },
    {
      callId: '001760950000000-0a1b2c3d',
      startedAt: 1760950000000,
      minutes: { title: { not: 'a string' } },
      segments: [{ key: ANA, startMs: 1200, text: 'The linux AppImage is ready' }]
    },
    { callId: '001760990000000-0a1b2c3d', startedAt: 1760990000000, minutes: null },
    { callId: '001760999000000-0a1b2c3d', startedAt: 1760999000000, segments: [] }
  ]
  const messages = [
    { id: 'm1', from: ANA, at: 1, text: 'Linux notes are up' },
    { id: 'm2', from: BEA, at: 2, text: 'nothing here' },
    { id: 'm3', from: BEA, at: 3, text: 'linux again' },
    { id: 'm4', from: BEA, at: 4 } // a clip: no text
  ]
  const result = searchRoom({ query: 'Linux', calls, messages })
  t.alike(result.terms, ['linux'])
  t.alike(
    result.calls.map((call) => [call.callId, call.title, call.hits.map((hit) => hit.kind)]),
    [
      ['001760950000000-0a1b2c3d', '', ['segment']],
      ['001760850000000-0a1b2c3d', 'Beta platforms', ['minutes', 'segment']]
    ]
  )
  const [minutes, said] = result.calls[1].hits
  t.is(minutes.field, 'decision')
  t.alike({ key: said.key, startMs: said.startMs }, { key: BEA, startMs: 6000 })
  t.alike(
    result.messages.map((message) => message.id),
    ['m3', 'm1'],
    'newest first'
  )
  t.alike(searchRoom({ query: '  ', calls, messages }), { terms: [], calls: [], messages: [] })
  t.alike(searchRoom({ query: 'linux' }), { terms: ['linux'], calls: [], messages: [] })
})

test('should find the decisions marked in a call, between its minutes and its transcript (11.8)', (t) => {
  const calls = [
    {
      callId: '001760850000000-0a1b2c3d',
      startedAt: 1760850000000,
      minutes: { decisions: ['Ship the beta'] },
      decisions: [
        { id: 'd2', key: BEA, momentMs: 9000, text: 'Beta goes out Friday' },
        { id: 'd1', key: ANA, momentMs: 2000, text: 'Nothing about it' },
        { id: 'd3', key: ANA, momentMs: 3000, text: '' }
      ],
      segments: [{ key: ANA, startMs: 100, text: 'when is the beta' }]
    },
    {
      callId: '001760950000000-0a1b2c3d',
      startedAt: 1760950000000,
      decisions: [{ id: 'd4', key: BEA, momentMs: 40, text: 'Ana owns the BETA' }]
    }
  ]
  const result = searchRoom({ query: 'beta', calls })
  t.alike(
    result.calls.map((call) => call.hits.map((hit) => hit.kind)),
    [['decision'], ['minutes', 'decision', 'segment']]
  )
  const decision = result.calls[1].hits[1]
  t.alike(
    { id: decision.id, key: decision.key, startMs: decision.startMs, text: decision.text },
    { id: 'd2', key: BEA, startMs: 9000, text: 'Beta goes out Friday' }
  )
  t.alike(decision.ranges, [[0, 4]])
})

test('should stop at 200 hits', (t) => {
  const segments = Array.from({ length: 150 }, (_, i) => ({ key: ANA, startMs: i, text: 'linux' }))
  const calls = [
    { callId: '001760850000000-0a1b2c3d', startedAt: 2, segments },
    { callId: '001760840000000-0a1b2c3d', startedAt: 1, segments },
    { callId: '001760830000000-0a1b2c3d', startedAt: 0, segments }
  ]
  const messages = [{ id: 'm1', from: ANA, at: 1, text: 'linux' }]
  const result = searchRoom({ query: 'linux', calls, messages })
  t.alike(
    result.calls.map((call) => call.hits.length),
    [150, 50]
  )
  t.alike(result.messages, [])
  const few = searchRoom({
    query: 'linux',
    calls: [{ ...calls[0], segments: [...segments, ...segments].slice(0, 199) }],
    messages: [...messages, { id: 'm2', from: ANA, at: 2, text: 'linux' }]
  })
  t.is(few.messages.length, 1, 'one more, then no more')
})
