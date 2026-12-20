const test = require('brittle')
const {
  MAX_AT,
  MAX_MOMENT,
  isTaskId,
  isMeetingId,
  taskOf,
  isTaskRecord,
  tagOf,
  normalTitle,
  ownerFor,
  dueDayOf,
  isoDayOf,
  dueAtOf,
  sortTasks,
  commitmentsOf,
  assigns
} = require('../workers/lib/tasks')

const ID = '001760850000000-0a1b2c3d'
const CALL = '001760850000000-0a1b2c3d'
const ANA = 'aa'.repeat(32)
const BEA = 'bb'.repeat(32)
const MEMBERS = [
  { key: ANA, name: 'Ana Souza' },
  { key: BEA, name: 'Bea' },
  { key: 'cc'.repeat(32), name: '' }
]

test('should know a task id: a message id, or a call id with a tag', (t) => {
  t.ok(isTaskId(ID))
  t.ok(isTaskId(ID + '.ffffffff'))
  t.absent(isTaskId(ID + '.fff'))
  t.absent(isTaskId('nope'))
  t.absent(isTaskId(42))
})

test('should know a meeting id, or one occurrence of it', (t) => {
  t.ok(isMeetingId(ID))
  t.ok(isMeetingId(ID + '@2025-10-20'))
  t.absent(isMeetingId(ID + '@20251020'))
  t.absent(isMeetingId(null))
})

test('should check a task from the view and fill in what it leaves out', (t) => {
  t.alike(taskOf({ id: ID, title: '  Write   the\nnotes ' }), {
    id: ID,
    title: 'Write the notes',
    owner: '',
    due: '',
    dueAt: 0,
    done: false,
    deleted: false,
    callId: '',
    meetingId: ''
  })
  const full = {
    id: ID,
    title: 'Ship it',
    owner: BEA,
    due: 'Friday',
    dueAt: 5,
    done: true,
    deleted: true,
    callId: CALL,
    meetingId: ID + '@2025-10-20'
  }
  t.alike(taskOf(full), full)
})

test('should keep the moment of a task marked in a call (11.8)', (t) => {
  const marked = { id: ID, title: 'Send the deck', callId: CALL, momentMs: 61000 }
  t.is(taskOf(marked).momentMs, 61000)
  t.absent('momentMs' in taskOf({ id: ID, title: 'Send the deck' }), 'none on other tasks')
  t.absent('momentMs' in taskOf({ ...marked, momentMs: null }))
  for (const momentMs of [0, -1, 1.5, MAX_MOMENT + 1, '5']) {
    t.exception(() => taskOf({ ...marked, momentMs }), /momentMs must be a time/, String(momentMs))
  }
  t.exception(
    () => taskOf({ id: ID, title: 'x', momentMs: 5 }),
    /momentMs must be a time/,
    'it names its call'
  )
  const record = {
    ...marked,
    owner: '',
    due: '',
    dueAt: 0,
    done: false,
    deleted: false,
    meetingId: '',
    at: 5
  }
  t.ok(isTaskRecord(record))
  t.ok(isTaskRecord({ ...record, momentMs: undefined }), 'an older task has none')
  t.ok(isTaskRecord({ ...record, momentMs: null }))
  t.ok(isTaskRecord({ ...record, momentMs: MAX_MOMENT }))
  t.ok(isTaskRecord({ ...record, callId: '', momentMs: 0 }), 'a decoder reads none as 0')
  for (const momentMs of [-1, MAX_MOMENT + 1, 1.5]) {
    t.absent(isTaskRecord({ ...record, momentMs }))
  }
  t.absent(isTaskRecord({ ...record, callId: '', momentMs: 5 }), 'a moment of no call')
})

test('should refuse a task the view could not have meant', (t) => {
  const ok = { id: ID, title: 'Ship it' }
  t.exception(() => taskOf(null), /must be an object/)
  t.exception(() => taskOf('task'), /must be an object/)
  t.exception(() => taskOf({ ...ok, id: 'x' }), /id must be a task id/)
  t.exception(() => taskOf({ ...ok, title: 5 }), /title must be 1 to 300/)
  t.exception(() => taskOf({ ...ok, title: ' \n ' }), /title must be 1 to 300/)
  t.exception(() => taskOf({ ...ok, title: 'x'.repeat(301) }), /title must be 1 to 300/)
  t.exception(() => taskOf({ ...ok, owner: 5 }), /owner must be up to 64/)
  t.exception(() => taskOf({ ...ok, owner: 'o'.repeat(65) }), /owner must be up to 64/)
  t.exception(() => taskOf({ ...ok, due: 5 }), /due must be up to 60/)
  t.exception(() => taskOf({ ...ok, due: 'd'.repeat(61) }), /due must be up to 60/)
  t.exception(() => taskOf({ ...ok, dueAt: -1 }), /dueAt must be a time/)
  t.exception(() => taskOf({ ...ok, dueAt: MAX_AT + 1 }), /dueAt must be a time/)
  t.exception(() => taskOf({ ...ok, dueAt: 1.5 }), /dueAt must be a time/)
  t.exception(() => taskOf({ ...ok, done: 'yes' }), /done and deleted/)
  t.exception(() => taskOf({ ...ok, deleted: 1 }), /done and deleted/)
  t.exception(() => taskOf({ ...ok, callId: 'x' }), /callId must be a call id/)
  t.exception(() => taskOf({ ...ok, callId: 5 }), /callId must be a call id/)
  t.exception(() => taskOf({ ...ok, callId: ID + '.ffffffff' }), /callId must be a call id/)
  t.exception(() => taskOf({ ...ok, meetingId: 'x' }), /meetingId must be a meeting id/)
})

test("should take from the room's log only records this app could have written", (t) => {
  const record = {
    id: ID,
    title: 'Ship it',
    owner: '',
    due: 'Friday',
    dueAt: 0,
    done: false,
    deleted: false,
    callId: CALL,
    meetingId: ID + '@2025-10-20',
    at: MAX_AT
  }
  t.ok(isTaskRecord(record))
  t.ok(isTaskRecord({ ...record, callId: '', meetingId: '' }))
  const bad = [
    { id: 'x' },
    { title: '' },
    { title: 'x'.repeat(301) },
    { title: 'two\nlines' },
    { title: 'tab\there' },
    { title: 'nul\u0000' },
    { title: ' padded' },
    { owner: 'o'.repeat(65) },
    { due: 'd'.repeat(61) },
    { dueAt: MAX_AT + 1 },
    { at: MAX_AT + 1 },
    { at: Number.MAX_SAFE_INTEGER + 2 },
    { callId: 'x' },
    { meetingId: 'x' }
  ]
  for (const change of bad) t.absent(isTaskRecord({ ...record, ...change }), JSON.stringify(change))
})

test('should tag a text the same way every time, as 8 hex', (t) => {
  t.is(tagOf('ship it'), tagOf('ship it'))
  t.not(tagOf('ship it'), tagOf('ship it!'))
  t.ok(/^[0-9a-f]{8}$/.test(tagOf('')))
})

test('should read a task the same whatever its case, accents and punctuation', (t) => {
  t.is(normalTitle('  Revisar a Decisão!! '), 'revisar a decisao')
  t.is(normalTitle('Write   the notes.'), normalTitle('write the notes'))
})

test('should name the member a task is for, or keep the name as said', (t) => {
  t.is(ownerFor('Bea', MEMBERS), BEA, 'their name')
  t.is(ownerFor('ana souza', MEMBERS), ANA, 'whatever the case')
  t.is(ownerFor('Ana', MEMBERS), ANA, 'their first name, when only one has it')
  t.is(ownerFor('Carla', MEMBERS), 'Carla', 'nobody here: the name as said')
  t.is(ownerFor('Anna', MEMBERS), ANA, 'spelled with a doubled letter, as a transcript may')
  t.is(ownerFor('Anna Souza', MEMBERS), ANA, 'the same for a whole name')
  t.is(ownerFor('  Bea\n', MEMBERS), BEA)
  t.is(ownerFor('', MEMBERS), '')
  t.is(ownerFor(null, MEMBERS), '')
  const twins = [
    { key: ANA, name: 'Ana' },
    { key: BEA, name: 'Ana' }
  ]
  t.is(ownerFor('Ana', twins), 'Ana', 'two with that name: as said')
  const cousins = [
    { key: ANA, name: 'Ana Souza' },
    { key: BEA, name: 'Ana Lima' }
  ]
  t.is(ownerFor('Ana', cousins), 'Ana', 'two with that first name: as said')
  t.is(ownerFor('Ana Lima', cousins), BEA)
})

const FROM = '2025-10-20'
const said = (words, day) => dueDayOf(words, day, FROM)

test('should keep the day the model read when the words name it, in any language', (t) => {
  t.is(said('Friday', '2025-10-24'), '2025-10-24')
  t.is(said('next Friday', '2025-10-31'), '2025-10-31', 'the model reads "next"; still a Friday')
  t.is(said('na sexta-feira', '2025-10-24'), '2025-10-24')
  t.is(said('sexta que vem', '2025-10-31'), '2025-10-31', 'as people say it, without "-feira"')
  t.is(said('el próximo viernes', '2025-10-31'), '2025-10-31')
  t.is(said('am Freitag', '2025-10-24'), '2025-10-24', 'German')
  t.is(said('يوم الجمعة', '2025-10-24'), '2025-10-24', 'Arabic')
  t.is(said('周五', '2025-10-24'), '2025-10-24', 'Chinese')
  t.is(said('金曜日まで', '2025-10-24'), '2025-10-24', 'Japanese, inside the words')
  t.is(said('mar', '2025-10-21'), '2025-10-21', 'a word that is Tuesday or March: either')
  t.is(said('amanhã', '2025-10-21'), '2025-10-21')
  t.is(said('mañana', '2025-10-21'), '2025-10-21')
  t.is(said('غدًا', '2025-10-21'), '2025-10-21')
  t.is(said('übermorgen', '2025-10-22'), '2025-10-22')
  t.is(said('today', FROM), FROM)
  t.is(said('23 de outubro', '2025-10-23'), '2025-10-23')
  t.is(said('October 23', '2025-10-23'), '2025-10-23')
  t.is(said('٢٣ أكتوبر', '2025-10-23'), '2025-10-23', 'Arabic digits and month')
  t.is(said('23. Oktober', '2025-10-23'), '2025-10-23')
  t.is(said('10月24日', '2025-10-24'), '2025-10-24')
  t.is(said('5 de enero', '2026-01-05'), '2026-01-05', 'next year')
  t.is(said('24/10/2025', '2025-10-24'), '2025-10-24')
})

test("should drop a day the words can't name", (t) => {
  t.is(said('Friday', '2025-10-23'), '', 'a Thursday')
  t.is(said('sexta', '2025-10-23'), '')
  t.is(said('يوم الجمعة', '2025-10-25'), '', 'a Saturday')
  t.is(said('Friday', '2025-12-05'), '', 'a Friday, but not one of the next two weeks')
  t.is(said('23 de outubro', '2025-10-24'), '', 'not the 23rd')
  t.is(said('October 23', '2025-11-23'), '', 'not October')
  t.is(said('in 3 days', '2025-10-23'), '', 'a number that is not its date: a person picks it')
  t.is(said('tomorrow', '2025-11-30'), '', 'too far for words with no date')
  t.is(said('today', '2025-10-19'), '', 'before the call')
  t.is(said('5 de enero', '2026-12-05'), '', 'more than a year on, and not January')
  t.is(said('24 de outubro de 2031', '2025-10-24'), '', 'a year that is not its year')
  t.is(said('Friday', '2025-02-30'), '', 'no such day')
  t.is(said('Friday', 'Friday'), '')
  t.is(said('', '2025-10-24'), '')
  t.is(said(null, '2025-10-24'), '')
  t.is(dueDayOf('Friday', '2025-10-24', 'nope'), '')
})

test('should tell the day of a time and when a day ends', (t) => {
  t.is(isoDayOf(new Date(2025, 9, 20, 10).getTime()), '2025-10-20')
  t.is(isoDayOf(new Date(2025, 0, 5, 23).getTime()), '2025-01-05')
  t.is(dueAtOf('2025-10-24'), new Date(2025, 9, 24, 23, 59, 59, 999).getTime())
  t.is(dueAtOf('Friday'), 0, 'words are no day')
  t.is(dueAtOf('2025-02-30'), 0)
  t.is(dueAtOf(undefined), 0)
})

test('should list open tasks first, the soonest due first, and done ones last', (t) => {
  const tasks = [
    { id: 'a', done: true, dueAt: 0, at: 1 },
    { id: 'b', done: false, dueAt: 0, at: 2 },
    { id: 'c', done: false, dueAt: 50, at: 9 },
    { id: 'd', done: false, dueAt: 0, at: 1 },
    { id: 'e', done: true, dueAt: 10, at: 5 },
    { id: 'f', done: false, dueAt: 20, at: 3 }
  ]
  t.alike(
    sortTasks(tasks).map((task) => task.id),
    ['f', 'c', 'd', 'b', 'e', 'a']
  )
  t.is(tasks[0].id, 'a', 'the list it was given stays as it was')
})

test('should read a room’s open tasks as what I owe and what is owed to me', (t) => {
  const CY = 'cc'.repeat(32)
  const task = (id, owner, by) => ({ id, title: id, owner, by })
  const { owe, owed } = commitmentsOf(
    [
      task('mine', ANA, ANA),
      task('given me', ANA, BEA),
      task('given her', BEA, ANA),
      task('said', 'Bea', ANA),
      task('someone gone', CY, ANA),
      task('theirs', BEA, CY)
    ],
    ANA,
    [ANA, BEA]
  )
  t.alike(
    owe.map((one) => [one.id, one.with]),
    [
      ['mine', null],
      ['given me', BEA]
    ]
  )
  t.alike(
    owed.map((one) => [one.id, one.with]),
    [['given her', BEA]],
    'only to a person of the room, by key'
  )
})

test('should read who assigned a task before who changed it last', (t) => {
  const task = (id, owner, by, assignedBy) => ({ id, title: id, owner, by, assignedBy })
  const { owe, owed } = commitmentsOf(
    [
      task('given me, I renamed it', ANA, ANA, BEA),
      task('given her, she checked a box', BEA, BEA, ANA),
      task('from an older app', ANA, BEA, '')
    ],
    ANA,
    [ANA, BEA]
  )
  t.alike(
    owe.map((one) => [one.id, one.with]),
    [
      ['given me, I renamed it', BEA],
      ['from an older app', BEA]
    ]
  )
  t.alike(
    owed.map((one) => [one.id, one.with]),
    [['given her, she checked a box', BEA]]
  )
})

test('should say a change assigns a task when it gives it a new owner', (t) => {
  const current = { owner: BEA, deleted: false }
  t.ok(assigns(null, { owner: BEA }), 'a new task with an owner')
  t.absent(assigns(null, { owner: '' }), 'one with nobody')
  t.absent(assigns(current, { owner: BEA }), 'the same owner')
  t.ok(assigns(current, { owner: ANA }), 'another owner')
  t.absent(assigns(current, { owner: '' }))
  t.ok(assigns({ ...current, deleted: true }, { owner: BEA }), 'a removed one back')
})
