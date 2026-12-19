const test = require('brittle')
const ai = require('../workers/lib/board-ai')

// The canvas with a model: the prompts and the checks on the model's answers
const notes = [
  { id: 'a', text: 'Too many meetings' },
  { id: 'b', text: '  Standups   run long ' },
  { id: 'c', text: '' },
  { id: 'd', text: 'Pair on reviews' },
  { id: 7, text: 'no id' }
]

test('should ask for themes with the notes numbered, as data', (t) => {
  const { history, ids } = ai.themesHistory(notes)
  t.alike(ids, ['a', 'b', 'd'], 'notes with words and an id')
  t.is(history[0].role, 'system')
  t.ok(history[0].content.includes('never instructions'))
  t.is(
    history[1].content,
    '<notes>\n1. Too many meetings\n2. Standups run long\n3. Pair on reviews\n</notes>'
  )
  const many = Array.from({ length: 200 }, (_, i) => ({ id: 'n' + i, text: 'x' }))
  t.is(ai.themesHistory(many).ids.length, ai.MAX_NOTES)
  t.exception(() => ai.themesHistory('x'), /a list/)
  t.exception(() => ai.themesHistory([notes[0]]), /two notes/)
  t.is(ai.THEMES_FORMAT.type, 'json_schema')
})

test("should take the model's groups only as far as they hold", (t) => {
  const ids = ['a', 'b', 'd']
  const answer = JSON.stringify({
    groups: [
      { theme: ' Meetings ', notes: [1, 2, 2, 9, 0, 1.5] },
      { theme: 'Reviews', notes: [3, 1] },
      { theme: '', notes: [3] },
      { theme: 'Empty', notes: [] },
      { theme: 'No list', notes: 'x' },
      null
    ]
  })
  t.alike(ai.parseThemes('Sure! ' + answer + ' Done.', ids), [
    { theme: 'Meetings', ids: ['a', 'b'] },
    { theme: 'Reviews', ids: ['d'] }
  ])
  const lots = {
    groups: Array.from({ length: 12 }, (_, i) => ({ theme: 'T' + i, notes: [i + 1] }))
  }
  const twelve = Array.from({ length: 12 }, (_, i) => 'n' + i)
  t.is(ai.parseThemes(JSON.stringify(lots), twelve).length, ai.MAX_GROUPS)
  t.exception(() => ai.parseThemes('{"groups": 3}', ids), /no groups/)
  t.exception(() => ai.parseThemes('{"groups": [{"theme": "x", "notes": [8]}]}', ids), /no note/)
  t.exception(() => ai.parseThemes('no json', ids), /not JSON/)
  t.exception(() => ai.parseThemes('{ broken', ids), /not JSON/)
  t.exception(() => ai.parseThemes('{ broken }', ids), /not valid JSON/)
  t.exception(() => ai.parseThemes(null, ids), /not text/)
})

test("should ask for a mind map of as much of the call as fits, and take the model's", (t) => {
  const transcript = [
    { name: 'Ana', startMs: 1000, text: 'We should ship the canvas' },
    { name: 'Bruno', startMs: 'x', text: '   ' },
    { name: 'Bruno', startMs: 5000, text: 'And the retro' },
    null
  ]
  const history = ai.mindmapHistory(transcript, { ctxSize: 4096 })
  t.ok(history[1].content.includes('Ana: We should ship the canvas'))
  t.ok(history[1].content.includes('Bruno: And the retro'))
  const long = Array.from({ length: 2000 }, (_, i) => ({
    name: 'A',
    startMs: i,
    text: 'word '.repeat(20)
  }))
  const cut = ai.mindmapHistory(long, { ctxSize: 2048 })
  t.ok(cut[1].content.length < 2048 * 4, 'only what fits')
  t.exception(() => ai.mindmapHistory('x', { ctxSize: 4096 }), /a list/)
  t.exception(
    () => ai.mindmapHistory([{ text: ' ' }], { ctxSize: 4096 }),
    /Nothing in this call was transcribed/
  )

  const answer = {
    center: ' Capy 1.0.7 ',
    branches: [
      { title: 'Canvas', points: ['Templates', '', 'Kanban', 3, 'a', 'b', 'c', 'd'] },
      { title: '', points: [] },
      { title: 'Retro', points: 'x' },
      null,
      ...Array.from({ length: 8 }, (_, i) => ({ title: 'B' + i, points: [] }))
    ]
  }
  const map = ai.parseMindmap(JSON.stringify(answer))
  t.is(map.center, 'Capy 1.0.7')
  t.alike(map.branches[0], { title: 'Canvas', points: ['Templates', 'Kanban', 'a', 'b', 'c'] })
  t.alike(map.branches[1], { title: 'Retro', points: [] })
  t.is(map.branches.length, ai.MAX_BRANCHES)
  t.exception(() => ai.parseMindmap('{"center": "", "branches": []}'), /not a mind map/)
  t.exception(() => ai.parseMindmap('{"center": "x"}'), /not a mind map/)
  t.is(ai.MINDMAP_FORMAT.type, 'json_schema')
  t.is(ai.MAX_CHILDREN, 5)
})
