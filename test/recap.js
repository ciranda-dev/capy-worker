const test = require('brittle')
const b4a = require('b4a')
const {
  MAX_PEOPLE,
  MIN_WORTH,
  recapDataOf,
  moveOnOf,
  worthRecap,
  undiscussedOf,
  hostOf,
  recapOf,
  checksOf,
  lastTimeOf
} = require('../workers/lib/recap')

const ANA = 'a'.repeat(64)
const BEA = 'b'.repeat(64)
const CALL = '001760850000000-0a1b2c3d'
const CALL2 = '001760940000000-0a1b2c3d'
const CALL3 = '001761030000000-0a1b2c3d'
const MEETING = '001760000000000-00000001'
const hex = (key) => b4a.toString(key, 'hex')

test('should read the facts of a recap, and refuse a broken one (11.20)', (t) => {
  const data = { lengthMs: 60000, plannedMin: 15, people: [ANA, BEA] }
  t.alike(recapDataOf(data), data)
  t.alike(recapDataOf({ ...data, people: [] }).people, [], 'a call nobody was named in')
  t.not(recapDataOf(data).people, data.people, 'a copy')
  for (const bad of [
    null,
    [],
    'x',
    { ...data, lengthMs: -1 },
    { ...data, lengthMs: 1.5 },
    { ...data, lengthMs: 7 * 24 * 60 * 60 * 1000 + 1 },
    { ...data, plannedMin: -1 },
    { ...data, plannedMin: 721 },
    { ...data, plannedMin: 1.5 },
    { ...data, people: 'x' },
    { ...data, people: Array(MAX_PEOPLE + 1).fill(ANA) },
    { ...data, people: ['nope'] },
    { ...data, people: [ANA, ANA] }
  ]) {
    t.exception(() => recapDataOf(bad), JSON.stringify(bad)?.slice(0, 60))
  }
})

test('should read a vote to move on, and nothing else (11.15)', (t) => {
  t.alike(moveOnOf({ item: 'abc123', since: 5 }), { item: 'abc123', since: 5 })
  t.alike(moveOnOf({ item: 'a', since: 0, extra: 1 }), { item: 'a', since: 0 }, 'only the vote')
  for (const bad of [
    null,
    undefined,
    'x',
    [],
    {},
    { item: 'a b', since: 1 },
    { item: '', since: 1 },
    { item: 7, since: 1 },
    { item: 'a', since: -1 },
    { item: 'a', since: 1.5 },
    { item: 'a', since: 'x' }
  ]) {
    t.is(moveOnOf(bad), null, JSON.stringify(bad))
  }
})

test('should leave no recap for a call that left nothing (11.20)', (t) => {
  t.absent(worthRecap({ people: 1, lengthMs: MIN_WORTH - 1 }), 'a call nobody joined')
  t.ok(worthRecap({ people: 2, lengthMs: 1 }), 'two people were in it')
  t.ok(worthRecap({ people: 1, lengthMs: MIN_WORTH }), 'a while')
  t.ok(worthRecap({ people: 1, lengthMs: 1, marks: 1 }), 'something was marked')
})

test('should list the agenda items nobody got to (11.15)', (t) => {
  t.alike(undiscussedOf(null), [])
  t.alike(undiscussedOf({}), [])
  const agenda = {
    items: [
      { id: 'a', title: 'One', minutes: 5, done: true, spent: 1 },
      { id: 'b', title: 'Two', minutes: 10, done: false, spent: 0 },
      { id: 'c', title: 'Three', minutes: 0, done: false, spent: 0 }
    ]
  }
  t.alike(undiscussedOf(agenda), [
    { id: 'b', title: 'Two', minutes: 10 },
    { id: 'c', title: 'Three', minutes: 0 }
  ])
})

const note = (id, kind, text, done, pos, deleted = false) => ({
  id,
  kind,
  text,
  done,
  owner: '',
  pos,
  deleted
})

test('should list the notes’ checkboxes with words, in the document’s order', (t) => {
  const blocks = [
    note('z', 'check', 'Later', true, '0020'),
    note('y', 'check', 'First', false, '0010'),
    note('x', 'check', '   ', false, '0015'),
    note('w', 'text', 'Not a box', false, '0005'),
    note('v', 'check', 'Gone', false, '0006', true),
    note('u', 'check', 'Same place b', false, '0010'),
    note('t', 'check', 'Same place a', false, '0010')
  ]
  t.alike(
    checksOf(blocks).map((block) => block.text),
    ['Same place a', 'Same place b', 'First', 'Later'],
    'by place, then id'
  )
})

const decision = (id, callId, text, momentMs, deleted = false) => ({
  id,
  callId,
  text,
  momentMs,
  deleted
})
const task = (id, callId, title, done = false, extra = {}) => ({
  id,
  callId,
  title,
  owner: '',
  due: '',
  dueAt: 0,
  done,
  deleted: false,
  meetingId: '',
  ...extra
})

test('should build the recap card from what the room holds of the call (11.20)', (t) => {
  const record = {
    callId: CALL,
    key: b4a.alloc(32, 1),
    at: 99,
    data: { lengthMs: 3300000, plannedMin: 45, people: [ANA, BEA] }
  }
  const recap = recapOf({
    record,
    decisions: [
      decision('d2', CALL, 'Second', 20),
      decision('d1', CALL, 'First', 10),
      decision('d3', CALL, 'Withdrawn', 30, true),
      decision('d4', CALL, '', 40),
      decision('d5', CALL2, 'Another call', 5),
      decision('d0', CALL, 'Tie b', 20)
    ],
    tasks: [
      task('2', CALL, 'Write', false, { owner: ANA, due: 'Fri' }),
      task('1', CALL, 'Book', true),
      { ...task('3', CALL, 'Removed'), deleted: true },
      task('4', CALL2, 'Another call')
    ],
    notes: [note('a', 'check', 'Ship it', true, '0001')],
    agenda: {
      items: [
        { id: 'a', title: 'One', minutes: 5, owner: null, done: true, spent: 100, notes: 'x' },
        { id: 'b', title: 'Two', minutes: 5, owner: ANA, done: false, spent: 0, notes: '' }
      ]
    },
    title: 'Weekly',
    link: { meetingId: MEETING, occurrence: '2026-10-22' },
    hex
  })
  t.is(recap.callId, CALL)
  t.is(recap.by, hex(record.key))
  t.is(recap.title, 'Weekly')
  t.is(recap.meetingId, MEETING)
  t.is(recap.occurrence, '2026-10-22')
  t.is(recap.lengthMs, 3300000)
  t.is(recap.plannedMin, 45)
  t.alike(recap.people, [ANA, BEA])
  t.alike(
    recap.decisions.map((item) => item.text),
    ['First', 'Tie b', 'Second'],
    'this call’s, in the order marked, none withdrawn or empty'
  )
  t.alike(
    recap.tasks.map((item) => [item.title, item.done]),
    [
      ['Book', true],
      ['Write', false]
    ]
  )
  t.alike(recap.checks, [{ id: 'a', text: 'Ship it', done: true, owner: '' }])
  t.alike(recap.agenda, [
    { id: 'a', title: 'One', minutes: 5, owner: null, done: true },
    { id: 'b', title: 'Two', minutes: 5, owner: ANA, done: false }
  ])
  t.alike(recap.undiscussed, [{ id: 'b', title: 'Two', minutes: 5 }])

  t.is(recap.host, null, 'nobody named')
  t.is(recapOf({ record, hex, host: BEA }).host, BEA)

  const bare = recapOf({ record, hex })
  t.alike(
    [bare.meetingId, bare.occurrence, bare.decisions, bare.tasks, bare.checks, bare.agenda],
    [null, null, [], [], [], []],
    'a call with nothing else has empty lists, never invented ones'
  )
  t.is(bare.title, '')
  t.alike(recapOf({ record, hex, agenda: {} }).agenda, [])
})

test('should name who ran the call: the organizer of its meeting, else who came first', (t) => {
  const link = { meetingId: MEETING, occurrence: '2026-10-22' }
  const meetings = [{ id: MEETING, organizer: BEA }]
  const attendance = [
    { key: BEA, joinedMs: 900 },
    { key: ANA, joinedMs: 0 }
  ]
  t.is(hostOf({ link, meetings, attendance }), BEA, 'the meeting’s organizer')
  t.is(
    hostOf({ link, meetings, attendance: [{ key: ANA, joinedMs: 0 }] }),
    ANA,
    'an organizer who did not come did not run it'
  )
  t.is(hostOf({ link: null, meetings, attendance }), ANA, 'a call of no meeting: who came first')
  t.is(hostOf({ link, meetings: [], attendance }), ANA, 'a meeting this device does not have')
  t.is(
    hostOf({
      attendance: [
        { key: BEA, joinedMs: 0 },
        { key: ANA, joinedMs: 0 }
      ]
    }),
    ANA,
    'the same moment: the same one on every device'
  )
  t.is(hostOf({}), null)
})

test('should find the previous held occurrence and what it left (11.19)', (t) => {
  const links = [
    { callId: CALL, meetingId: MEETING, occurrence: '2026-10-08' },
    { callId: CALL2, meetingId: MEETING, occurrence: '2026-10-15' },
    { callId: CALL3, meetingId: MEETING, occurrence: '2026-10-22' },
    { callId: 'x1', meetingId: '001760000000000-00000002', occurrence: '2026-10-20' },
    { callId: 'x2', meetingId: MEETING, occurrence: '2026-10-19' }
  ]
  const held = new Set([CALL, CALL2, CALL3])
  const base = {
    links,
    held,
    meetingId: MEETING,
    occurrence: '2026-10-22',
    decisions: [
      decision('d1', CALL2, 'Ship QR', 10),
      decision('d0', CALL2, 'Standup at 9:30', 10),
      decision('d2', CALL, 'Older call', 5),
      decision('d3', CALL2, 'Withdrawn', 6, true),
      decision('d4', CALL3, 'This one', 1)
    ],
    tasks: [
      task('t1', CALL, 'From two weeks ago', false, { owner: ANA }),
      task('t2', CALL2, 'From last time', false),
      task('t3', CALL2, 'Done already', true),
      task('t4', '', 'Named by the occurrence', false, { meetingId: MEETING + '@2026-10-15' }),
      task('t5', CALL3, 'Born in this one', false),
      task('t6', 'x1', 'Another meeting', false),
      { ...task('t7', CALL2, 'Removed'), deleted: true },
      task('t0', CALL2, 'From last time too', false)
    ],
    notesOf: (callId) =>
      callId === CALL2
        ? [
            note('h', 'heading', 'Plan', false, '0001'),
            note('c1', 'check', 'Open box', false, '0002'),
            note('c2', 'check', 'Ticked box', true, '0003'),
            note('b', 'bullet', 'A point', false, '0004'),
            note('b2', 'bullet', 'Tied place', false, '0004'),
            note('e', 'text', '', false, '0005'),
            note('g', 'text', 'Gone', false, '0006', true)
          ]
        : [],
    minutesOf: (callId) => (callId === CALL2 ? { summary: 'We talked about the beta.' } : null),
    startOf: (callId) => Number(callId.slice(0, 15))
  }
  const last = lastTimeOf(base)
  t.is(last.callId, CALL2, 'the latest held occurrence before this one')
  t.is(last.occurrence, '2026-10-15')
  t.is(last.startedAt, Number(CALL2.slice(0, 15)))
  t.alike(
    last.decisions.map((item) => item.text),
    ['Standup at 9:30', 'Ship QR'],
    'its decisions only'
  )
  t.alike(
    last.tasks.map((item) => [item.title, item.previous]),
    [
      ['From last time too', true],
      ['From last time', true],
      ['From two weeks ago', false],
      ['Named by the occurrence', false]
    ],
    'still open, the previous occurrence’s first, then the ones before it'
  )
  t.is(last.notes.summary, 'We talked about the beta.')
  t.alike(
    last.notes.lines.map((line) => line.text),
    ['Plan', 'Open box', 'Ticked box', 'A point', 'Tied place']
  )
  t.is(last.notes.open, 1)
  t.is(last.notes.total, 2)

  t.is(lastTimeOf({ ...base, occurrence: '2026-10-08' }), null, 'nothing came before the first')
  t.is(lastTimeOf({ ...base, held: new Set([CALL3]) }), null, 'nothing held')
  const quiet = lastTimeOf({
    ...base,
    notesOf: () => [],
    minutesOf: () => ({ summary: 7 }),
    links: [...links, { ...links[1], callId: CALL2.replace('0a1b', '0a1c') }],
    held: new Set([CALL, CALL2, CALL2.replace('0a1b', '0a1c')])
  })
  t.is(quiet.callId, CALL2.replace('0a1b', '0a1c'), 'two calls for one occurrence: the later id')
  t.is(quiet.notes.summary, '')
  t.alike(quiet.notes.lines, [])
  const long = lastTimeOf({
    ...base,
    minutesOf: () => ({ summary: 'x'.repeat(900) }),
    notesOf: () =>
      Array.from({ length: 12 }, (_, i) => note('n' + i, 'text', 'l' + i, false, '00' + (10 + i)))
  })
  t.is(long.notes.summary.length, 600)
  t.is(long.notes.lines.length, 8, 'a few lines of the notes')
})
