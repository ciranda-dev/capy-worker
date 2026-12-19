const test = require('brittle')
const {
  POINTS_MAX,
  DRAFT_SCHEMA,
  DRAFT_FORMAT,
  sourceLinesOf,
  draftHistory,
  parseDraft,
  weekOf,
  isFriday,
  WEEK_SCHEMA,
  WEEK_FORMAT,
  weekDaysOf,
  weekHistory,
  parseWeek,
  weekDigest
} = require('../workers/lib/daily')

const SAID = [
  {
    startMs: 65000,
    text: 'Today I will send the beta invites, and I am waiting for the API review.'
  },
  { startMs: 1000, text: 'Yesterday I finished the invite emails.' }
]

test('should ask for three lists of points that each bring a quote', (t) => {
  t.alike(DRAFT_SCHEMA.required, ['yesterday', 'today', 'blockers'])
  t.is(DRAFT_FORMAT.json_schema.strict, true)
  t.alike(WEEK_SCHEMA.required, ['summary'])
  t.is(WEEK_FORMAT.json_schema.name, 'week_of_dailies')
  t.is(POINTS_MAX, 4)
})

test('should read the person’s own lines in order and leave out what is not one', (t) => {
  t.alike(sourceLinesOf(null), [])
  t.alike(sourceLinesOf([null, { text: 5 }, { startMs: -4, text: ' hi ' }, { text: '   ' }]), [
    { startMs: 0, text: 'hi' }
  ])
  t.alike(
    sourceLinesOf(SAID).map((line) => line.startMs),
    [1000, 65000]
  )
})

test('should build a chat from only what the person said', (t) => {
  const [system, user] = draftHistory(SAID, { language: 'en' })
  t.ok(system.content.includes('their own words'))
  t.ok(system.content.includes('write in English.'))
  t.ok(
    user.content.includes('<said>\n[0:01] Yesterday I finished the invite emails.\n[1:05] Today')
  )
  const long = Array.from({ length: 80 }, (_, i) => ({ startMs: i * 1000, text: 'w'.repeat(380) }))
  const [, cut] = draftHistory(long, { ctxSize: 2048 })
  t.ok(cut.content.includes('[1:19]'), 'the newest stay')
  t.absent(cut.content.includes('[0:00]'))
})

const answer = (value) => 'Here: ' + JSON.stringify(value)

test('should keep the points whose quote and words are in what was said', (t) => {
  const draft = parseDraft(
    answer({
      yesterday: [{ text: 'Finished the invite emails', quote: 'I finished the invite emails' }],
      today: [
        { text: 'Send the beta invites', quote: 'will send the beta invites' },
        { text: 'Send the beta invites', quote: 'will send the beta invites' }
      ],
      blockers: [{ text: 'Waiting for the API review', quote: 'I am waiting for the API review.' }]
    }),
    SAID
  )
  t.is(draft.yesterday, 'Finished the invite emails')
  t.is(draft.today, 'Send the beta invites', 'said twice, kept once')
  t.is(draft.blockers, 'Waiting for the API review')
  t.is(draft.dropped, 0)
  t.alike(
    draft.items.map((item) => item.field),
    ['yesterday', 'today', 'blockers']
  )
})

test('should drop a point the person never said and count it', (t) => {
  const draft = parseDraft(
    answer({
      yesterday: [
        { text: 'Deployed the new database', quote: 'I deployed the new database' },
        { text: 'Finished the invite emails', quote: 'I wrote the launch plan' },
        { text: 'Closed the budget', quote: 'I finished the invite emails' },
        { text: 'Fine', quote: '' },
        { text: '', quote: 'x' },
        { text: 'Short quote', quote: 'launch plan' },
        'not an object'
      ],
      today: 'not a list'
    }),
    SAID
  )
  t.is(draft.yesterday, '')
  t.is(draft.dropped, 5)
  t.alike(draft.items, [])
})

test('should accept a quote that lost a word if most of it is in one line', (t) => {
  const draft = parseDraft(
    answer({
      yesterday: [
        {
          text: 'Finished the invite emails',
          quote: 'Yesterday I finished the invite really emails'
        }
      ]
    }),
    SAID
  )
  t.is(draft.yesterday, 'Finished the invite emails')
  const wide = parseDraft(
    answer({
      yesterday: [{ text: 'Finished the invite emails', quote: 'invite emails Today send' }]
    }),
    SAID
  )
  t.is(wide.yesterday, '', 'words from two lines are not a quote')
})

test('should ignore accents and case, and keep at most four points in 600 characters', (t) => {
  const said = [{ startMs: 0, text: 'Terminei a revisão, número UM. ' + 'abc '.repeat(50) }]
  const many = Array.from({ length: 6 }, (_, i) => ({
    text: ('Terminei a revisao ' + i + ' ').padEnd(160, 'z'),
    quote: 'TERMINEI A REVISÃO'
  }))
  const draft = parseDraft(answer({ today: many }), said)
  t.is(draft.today.split('\n').length, 3, 'four would pass 600 characters')
  const wordy = parseDraft(
    answer({
      today: Array.from({ length: 4 }, (_, i) => ({
        text: ('Terminei a revisao ' + i + ' ').padEnd(160, 'z'),
        quote: 'terminei a revisao'
      }))
    }),
    said
  )
  t.ok(wordy.today.length <= 600)
  t.is(wordy.today.split('\n').length, 3, 'the last point that did not fit goes')
  t.is(wordy.items.length, 3)
  t.is(parseDraft(answer({ today: [{ text: 'Ok', quote: 'terminei' }] }), said).today, 'Ok')
})

test('should say when the answer is not a draft', (t) => {
  t.exception(() => parseDraft('nothing', SAID), /not JSON/)
  t.is(parseDraft('{}', SAID).today, '')
})

test('should find the week a date is in and know a Friday', (t) => {
  t.alike(weekOf('2026-10-22'), {
    monday: '2026-10-19',
    friday: '2026-10-23',
    sunday: '2026-10-25',
    weekday: 4
  })
  t.is(weekOf('2026-10-25').monday, '2026-10-19', 'a Sunday belongs to the week before it')
  t.is(weekOf('2026-10-19').monday, '2026-10-19')
  t.is(weekOf('2026-11-01').monday, '2026-10-26', 'across a month')
  t.ok(isFriday('2026-10-23'))
  t.absent(isFriday('2026-10-22'))
  t.absent(isFriday('soon'))
  t.exception(() => weekOf('soon'), /YYYY-MM-DD/)
})

const DAYS = [
  {
    date: '2026-10-20',
    entries: [
      {
        name: 'Bruno',
        yesterday: '',
        today: 'Linux build',
        blockers: [{ text: 'Waiting for the API review', state: 'open' }, 'plain', { text: ' ' }]
      }
    ]
  },
  {
    date: '2026-10-19',
    entries: [
      { name: 'Ana', yesterday: 'Invite emails', today: '', blockers: [] },
      { name: 'Empty', yesterday: '', today: '', blockers: [] },
      null
    ]
  },
  { date: 'x', entries: [] },
  { date: '2026-10-19', entries: [{ name: 'Bea', today: 'Docs' }] },
  { date: '2026-10-21', entries: [] }
]

test('should tidy the week the window hands over, oldest day first', (t) => {
  const days = weekDaysOf(DAYS)
  t.alike(
    days.map((day) => day.date),
    ['2026-10-19', '2026-10-19', '2026-10-20']
  )
  t.alike(days[2].entries[0].blockers, [
    { text: 'Waiting for the API review', state: 'open' },
    { text: 'plain', state: '' }
  ])
  t.alike(weekDaysOf('no'), [])
  t.is(
    weekDaysOf([{ date: '2026-10-19', entries: [{ name: 5, today: 'x' }] }])[0].entries[0].name,
    'Someone'
  )
  t.alike(weekDaysOf([{ date: '2026-10-19', entries: 3 }]), [])
  t.is(
    weekDaysOf([
      { date: '2026-10-19', entries: [{ name: 'A', blockers: [{ text: 'b', state: 'done' }] }] }
    ])[0].entries[0].blockers[0].state,
    'done'
  )
})

test('should build a chat from the week, day by day', (t) => {
  const [system, user] = weekHistory(DAYS, { language: 'pt' })
  t.ok(system.content.includes('Do not name anyone'))
  t.ok(user.content.includes('Monday 2026-10-19\n- Ana | yesterday: Invite emails'))
  t.ok(
    user.content.includes(
      'Tuesday 2026-10-20\n- Bruno | today: Linux build | blockers: Waiting for the API review [task open]; plain'
    )
  )
})

test('should cut a week that is too long, then drop its oldest days', (t) => {
  const days = Array.from({ length: 5 }, (_, d) => ({
    date: '2026-10-' + (19 + d),
    entries: Array.from({ length: 8 }, (_, p) => ({
      name: 'Person' + p,
      yesterday: 'y'.repeat(590),
      today: 't'.repeat(590),
      blockers: [{ text: 'b'.repeat(290), state: '' }]
    }))
  }))
  const [, user] = weekHistory(days, { ctxSize: 8192 })
  t.ok(user.content.includes('Friday 2026-10-23'), 'the newest stay')
  t.ok(user.content.length < 8192 * 3.5)
  const [, tiny] = weekHistory(days, { ctxSize: 3000 })
  t.absent(tiny.content.includes('Monday 2026-10-19\n'), 'the oldest goes first')
})

test('should read the week’s summary, and only that from the model', (t) => {
  t.alike(parseWeek(answer({ summary: '  A good week.  ', done: [{ who: 'x' }] })), {
    summary: 'A good week.'
  })
  t.exception(() => parseWeek('{"summary":""}'), /empty/)
  t.exception(() => parseWeek('{}'), /empty/)
})

test('should work out what each person reported from the check-ins, not from a model', (t) => {
  const digest = weekDigest([
    {
      date: '2026-10-20',
      entries: [
        {
          name: 'Bruno',
          yesterday: 'Linux build\nTests',
          blockers: [{ text: 'API review', state: 'open' }]
        },
        { name: 'Ana', yesterday: 'Invite emails' }
      ]
    },
    {
      date: '2026-10-19',
      entries: [
        {
          name: 'Bruno',
          yesterday: 'linux build.\nDocs',
          blockers: [
            { text: 'API  review', state: '' },
            { text: 'Other', state: 'done' }
          ]
        }
      ]
    }
  ])
  t.alike(digest, [
    { name: 'Ana', done: ['Invite emails'], blockers: [] },
    {
      name: 'Bruno',
      done: ['linux build.', 'Docs', 'Tests'],
      blockers: [
        { text: 'API review', state: 'open' },
        { text: 'Other', state: 'done' }
      ]
    }
  ])
  t.alike(weekDigest('no'), [])
  const twins = weekDigest([
    {
      date: '2026-10-19',
      entries: [
        { key: 'a1', name: 'Sam', yesterday: 'One' },
        { key: 'b2', name: 'Sam', yesterday: 'Two' }
      ]
    }
  ])
  t.alike(
    twins.map((person) => person.done),
    [['One'], ['Two']],
    'two people with one name stay two'
  )
})

test('should put a point in one list only', (t) => {
  const said = [{ startMs: 0, text: 'I will test the signup flow.' }]
  const draft = parseDraft(
    answer({
      yesterday: [{ text: 'Test the signup flow', quote: 'I will test the signup flow' }],
      today: [{ text: 'Test the signup flow', quote: 'I will test the signup flow' }]
    }),
    said
  )
  t.is(draft.yesterday, 'Test the signup flow')
  t.is(draft.today, '')
})
