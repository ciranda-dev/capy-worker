const test = require('brittle')
const b4a = require('b4a')
const {
  TEXT_MAX,
  SHOWN,
  isDecisionId,
  decisionOf,
  isDecisionRecord,
  mayReplace,
  decisionsLog,
  byMoment,
  reviewOf,
  isReviewRecord,
  dissentOf,
  isDissentRecord,
  othersOf,
  waitingOf
} = require('../workers/lib/decisions')
const { MAX_MOMENT } = require('../workers/lib/tasks')

const ID = '001760850000000-0a1b2c3d'
const CALL = '001760850000000-0a1b2c3d'
const CALL2 = '001760940000000-0a1b2c3d'
const CALL3 = '001761030000000-0a1b2c3d'
const ANA = b4a.alloc(32, 1)
const BEA = b4a.alloc(32, 2)
const startOf = (callId) => Number(callId.slice(0, 15))

test('should know a decision id: a message id, never a call id with a tag', (t) => {
  t.ok(isDecisionId(ID))
  t.absent(isDecisionId(ID + '.ffffffff'))
  t.absent(isDecisionId('nope'))
  t.absent(isDecisionId(7))
})

test('should read a decision from the view, with or without words', (t) => {
  t.alike(
    decisionOf({ id: ID, callId: CALL, text: '  We ship\n on Friday ', momentMs: 61000 }),
    { id: ID, callId: CALL, text: 'We ship on Friday', momentMs: 61000, deleted: false },
    'one line, trimmed'
  )
  t.is(decisionOf({ id: ID, callId: CALL, momentMs: 0 }).text, '', 'the moment alone')
  t.is(
    decisionOf({ id: ID, callId: CALL, text: 'x', momentMs: 5, deleted: true }).text,
    '',
    'a withdrawn one keeps no words'
  )
  t.is(decisionOf({ id: ID, callId: CALL, momentMs: MAX_MOMENT }).momentMs, MAX_MOMENT)
  const base = { id: ID, callId: CALL, text: 'x', momentMs: 1 }
  for (const bad of [
    null,
    'x',
    { ...base, id: 'x' },
    { ...base, callId: 'x' },
    { ...base, text: 7 },
    { ...base, text: 'x'.repeat(TEXT_MAX + 1) },
    { ...base, momentMs: -1 },
    { ...base, momentMs: 1.5 },
    { ...base, momentMs: MAX_MOMENT + 1 },
    { ...base, momentMs: undefined },
    { ...base, deleted: 'yes' }
  ]) {
    t.exception(() => decisionOf(bad), JSON.stringify(bad))
  }
})

test('should know a decision record this app could have written', (t) => {
  const record = { id: ID, callId: CALL, text: 'Ship', momentMs: 0, deleted: false, at: 5 }
  t.ok(isDecisionRecord(record))
  t.ok(isDecisionRecord({ ...record, text: '' }), 'with no words')
  t.ok(isDecisionRecord({ ...record, text: '', deleted: true }))
  for (const change of [
    { id: 'x' },
    { callId: 'x' },
    { text: 'two\nlines' },
    { text: ' padded' },
    { text: 'x'.repeat(TEXT_MAX + 1) },
    { text: 'gone', deleted: true },
    { deleted: 1 },
    { momentMs: MAX_MOMENT + 1 },
    { momentMs: -1 },
    { at: -1 },
    { at: Number.MAX_SAFE_INTEGER }
  ]) {
    t.absent(isDecisionRecord({ ...record, ...change }), JSON.stringify(change))
  }
})

test('should let only the author change a decision, newer, once, and never withdrawn', (t) => {
  const first = { key: ANA, momentMs: 10, deleted: false, at: 5 }
  t.ok(mayReplace(null, first), 'the first copy of an id')
  t.ok(mayReplace(first, { ...first, at: 6 }), 'an edit by its author')
  t.ok(mayReplace(first, { ...first, at: 5 }), 'a tie goes to the later one in the log')
  t.absent(mayReplace(first, { ...first, at: 4 }), 'an older one')
  t.absent(mayReplace(first, { ...first, key: BEA, at: 9 }), 'someone else')
  t.absent(mayReplace(first, { ...first, momentMs: 11, at: 9 }), 'the moment stays')
  t.absent(mayReplace({ ...first, deleted: true }, { ...first, at: 9 }), 'withdrawn for good')
  t.ok(mayReplace(first, { ...first, deleted: true, at: 9 }), 'withdrawing')
})

test('should list decisions meeting by meeting, newest first, in the order marked', (t) => {
  const meetings = [
    {
      id: '001700000000000-0a1b2c3d',
      title: 'Daily',
      changes: { '2026-10-02': { title: 'Daily, moved' } }
    }
  ]
  const calls = new Map([
    [CALL, { title: '', link: { meetingId: meetings[0].id, occurrence: '2026-10-01' } }],
    [CALL2, { title: '', link: { meetingId: meetings[0].id, occurrence: '2026-10-02' } }],
    [CALL3, { title: 'Kickoff', link: null }]
  ])
  const rec = (id, callId, momentMs, text, extra = {}) => ({
    id,
    callId,
    text,
    momentMs,
    at: momentMs + 1,
    deleted: false,
    by: 'ana',
    ...extra
  })
  const log = decisionsLog(
    [
      rec('b', CALL, 9000, 'Second'),
      rec('a', CALL, 1000, 'First'),
      rec('c', CALL2, 500, 'Other day'),
      rec('d', CALL3, 70, 'One-off'),
      rec('e', CALL3, 90, 'Gone', { deleted: true }),
      rec('f', '001500000000000-0a1b2c3d', 0, '')
    ],
    { calls, meetings, startOf }
  )
  t.alike(
    log.groups.map((group) => [group.callId, group.title, group.meetingId, group.occurrence]),
    [
      [CALL3, 'Kickoff', null, null],
      [CALL2, 'Daily, moved', meetings[0].id, '2026-10-02'],
      [CALL, 'Daily', meetings[0].id, '2026-10-01'],
      ['001500000000000-0a1b2c3d', null, null, null]
    ]
  )
  t.alike(
    log.groups[2].decisions.map((decision) => decision.text),
    ['First', 'Second'],
    'in the order they were marked in the call'
  )
  t.is(log.groups[0].decisions.length, 1, 'a withdrawn one is not listed')
  t.alike(
    log.meetings.map(({ filter, title, scheduled, count }) => [filter, title, scheduled, count]),
    [
      [CALL3, 'Kickoff', false, 1],
      [meetings[0].id, 'Daily, moved', true, 3],
      ['001500000000000-0a1b2c3d', null, false, 1]
    ],
    "a scheduled meeting's occurrences filter together; an ad-hoc call on its own"
  )
  t.alike(decisionsLog([], { startOf }), { groups: [], meetings: [] })
})

test('should list no more than SHOWN decisions, the newest meetings first', (t) => {
  const records = []
  for (let i = 0; i < SHOWN + 5; i++) {
    records.push({
      id: String(i).padStart(15, '0') + '-0a1b2c3d',
      callId: i < 5 ? CALL : CALL2,
      text: 'x',
      momentMs: i,
      at: i,
      deleted: false,
      by: 'ana'
    })
  }
  const log = decisionsLog(records, { startOf })
  t.is(
    log.groups.reduce((sum, group) => sum + group.decisions.length, 0),
    SHOWN
  )
  t.is(log.groups[0].callId, CALL2)
  t.is(log.groups.length, 1, 'the older meeting is left out whole')
})

test('should order moments by their time, and the same time by id', (t) => {
  const moments = [
    { id: 'c', momentMs: 5 },
    { id: 'b', momentMs: 9 },
    { id: 'a', momentMs: 5 }
  ]
  t.alike(
    moments.sort(byMoment).map((moment) => moment.id),
    ['a', 'c', 'b']
  )
  t.is(byMoment({ id: 'a', momentMs: 1 }, { id: 'b', momentMs: 1 }), -1)
  t.is(byMoment({ id: 'b', momentMs: 1 }, { id: 'a', momentMs: 1 }), 1)
})

test('should list the same way on every device when times tie (12.7)', (t) => {
  const rec = (id, callId, extra = {}) => ({
    id,
    callId,
    text: 'x',
    momentMs: 5,
    at: 7,
    deleted: false,
    by: 'ana',
    ...extra
  })
  const calls = ['c', 'a', 'b']
  const log = decisionsLog(
    [
      ...calls.map((callId) => rec('2', callId)),
      ...calls.map((callId) => rec('1', callId)),
      rec('3', 'a')
    ],
    {
      calls: new Map([['a', { title: '', link: { meetingId: 'gone', occurrence: '2026-10-01' } }]]),
      startOf: () => 1000
    }
  )
  t.alike(
    log.groups.map((group) => group.callId),
    ['a', 'b', 'c'],
    'by id when they began together'
  )
  t.alike(
    log.groups[0].decisions.map((decision) => decision.id),
    ['1', '2', '3'],
    'by id at the same moment and time'
  )
  t.is(log.groups[0].meetingId, null, 'a meeting the room does not have is no meeting')
})

test('should read a "still true?" from the view: a day to ask again, or an answer', (t) => {
  const base = { callId: CALL, id: ID }
  const OTHER = CALL2 + '/' + ID
  t.alike(reviewOf({ ...base, due: '2027-01-15' }), {
    ...base,
    due: '2027-01-15',
    verdict: '',
    replacedBy: ''
  })
  t.alike(
    reviewOf(base),
    { ...base, due: '', verdict: '', replacedBy: '' },
    'the question taken back'
  )
  t.is(reviewOf({ ...base, verdict: 'true' }).verdict, 'true')
  t.is(reviewOf({ ...base, verdict: 'outdated', replacedBy: OTHER }).replacedBy, OTHER)
  t.exception(() => reviewOf(null), /must be an object/)
  t.exception(() => reviewOf({ ...base, id: 'x' }), /Not a decision/)
  t.exception(() => reviewOf({ ...base, callId: 'x' }), /Not a decision/)
  for (const bad of [
    { due: '2027-02-30' },
    { due: 5 },
    { verdict: 'maybe' },
    { verdict: 'true', due: '2027-01-15' },
    { verdict: 'true', replacedBy: OTHER },
    { verdict: 'outdated', replacedBy: 'x' },
    { verdict: 'outdated', replacedBy: 7 },
    { verdict: 'outdated', replacedBy: CALL + '/' + ID }
  ]) {
    t.exception(
      () => reviewOf({ ...base, ...bad }),
      /a day to ask again, or an answer/,
      JSON.stringify(bad)
    )
  }
  const record = { ...base, due: '', verdict: 'outdated', replacedBy: OTHER, at: 5 }
  t.ok(isReviewRecord(record))
  t.absent(isReviewRecord({ ...record, id: 'x' }))
  t.absent(isReviewRecord({ ...record, callId: 'x' }))
  t.absent(isReviewRecord({ ...record, verdict: 'true' }))
  t.absent(isReviewRecord({ ...record, at: -1 }))
})

test('should read a dissent from the view, and know one this app could have written', (t) => {
  const base = { callId: CALL, id: ID }
  t.alike(dissentOf({ ...base, reason: '  Too\nsoon ' }), { ...base, reason: 'Too soon' })
  t.is(dissentOf(base).reason, '', 'no reason takes it back')
  t.exception(() => dissentOf(null), /must be an object/)
  t.exception(() => dissentOf({ ...base, id: 'x' }), /Not a decision/)
  t.exception(() => dissentOf({ ...base, callId: 'x' }), /Not a decision/)
  t.exception(() => dissentOf({ ...base, reason: 7 }), /up to 300/)
  t.exception(() => dissentOf({ ...base, reason: 'x'.repeat(301) }), /up to 300/)
  const record = { ...base, reason: 'Too soon', at: 5 }
  t.ok(isDissentRecord(record))
  t.ok(isDissentRecord({ ...record, reason: '' }))
  for (const change of [
    { id: 'x' },
    { callId: 'x' },
    { reason: 'two\nlines' },
    { reason: 'x'.repeat(301) },
    { at: -1 }
  ]) {
    t.absent(isDissentRecord({ ...record, ...change }), JSON.stringify(change))
  }
})

test('should compare a decision with the standing ones that have words, newest first', (t) => {
  const rec = (id, at, extra = {}) => ({
    id,
    callId: CALL,
    text: 'x' + id,
    at,
    deleted: false,
    ...extra
  })
  const records = [
    rec('a', 1),
    rec('b', 5),
    rec('c', 3, { deleted: true, text: '' }),
    rec('d', 4, { text: '' }),
    rec('e', 2),
    rec('f', 9),
    rec('g', 5)
  ]
  const reviews = [
    { callId: CALL, id: 'e', verdict: 'outdated' },
    { callId: CALL, id: 'a', verdict: 'true' }
  ]
  t.alike(
    othersOf(records, reviews, { callId: CALL, id: 'f' }, 10).map((record) => record.id),
    ['b', 'g', 'a'],
    'not itself, withdrawn, wordless or no longer true; a tie in the room’s order'
  )
  t.is(othersOf(records, [], { callId: CALL, id: 'f' }, 2).length, 2, 'at most max')
})

test('should list the "still true?" waiting for an answer, of decisions that stand', (t) => {
  const records = [
    { callId: CALL, id: 'a', text: 'Ship', deleted: false },
    { callId: CALL, id: 'b', text: '', deleted: true }
  ]
  const reviews = [
    { callId: CALL, id: 'a', due: '2027-01-15', verdict: '' },
    { callId: CALL, id: 'b', due: '2027-01-15', verdict: '' },
    { callId: CALL2, id: 'a', due: '', verdict: 'true' }
  ]
  t.alike(waitingOf(records, reviews), [{ callId: CALL, id: 'a', due: '2027-01-15', text: 'Ship' }])
})

test('should show each decision with its "still true?", its dissents and what it replaced', (t) => {
  const rec = (id, callId, text, deleted = false) => ({
    id,
    callId,
    text,
    momentMs: 0,
    at: 1,
    deleted,
    by: 'ana'
  })
  const outdated = (callId, id, by) => ({
    callId,
    id,
    due: '',
    verdict: 'outdated',
    replacedBy: by,
    by: 'bea',
    at: 7
  })
  const log = decisionsLog(
    [rec(ID, CALL, 'Friday'), rec(ID, CALL2, 'Monday'), rec('gone', CALL2, '', true)],
    {
      startOf,
      reviews: [
        outdated(CALL, ID, CALL2 + '/' + ID),
        { callId: CALL2, id: ID, due: '2027-01-15', verdict: '', replacedBy: '', by: 'ana', at: 8 },
        outdated(CALL2, 'gone', CALL + '/' + ID)
      ],
      dissents: [
        { callId: CALL, id: ID, reason: 'Later', by: 'cris', at: 9 },
        { callId: CALL, id: ID, reason: 'Sooner', by: 'bea', at: 3 },
        { callId: CALL, id: ID, reason: '', by: 'dan', at: 4 }
      ]
    }
  )
  const friday = log.groups[1].decisions[0]
  t.alike(friday.review, {
    due: '',
    verdict: 'outdated',
    replacedBy: { callId: CALL2, id: ID },
    by: 'bea',
    at: 7
  })
  t.alike(
    friday.dissents,
    [
      { by: 'bea', reason: 'Sooner', at: 3 },
      { by: 'cris', reason: 'Later', at: 9 }
    ],
    'the oldest first, and none taken back'
  )
  t.alike(friday.replaces, [], 'a withdrawn decision it replaced is not named')
  const monday = log.groups[0].decisions[0]
  t.alike(monday.review, { due: '2027-01-15', verdict: '', replacedBy: null, by: 'ana', at: 8 })
  t.alike(monday.dissents, [])
  t.alike(monday.replaces, [{ callId: CALL, id: ID }], 'what the room said it replaced')

  const later = decisionsLog([rec(ID, CALL, 'Friday'), rec(ID, CALL2, '', true)], {
    startOf,
    reviews: [
      outdated(CALL, ID, CALL2 + '/' + ID),
      { callId: CALL2, id: ID, due: '', verdict: '', replacedBy: '', by: 'bea', at: 9 }
    ]
  })
  t.is(
    later.groups[0].decisions[0].review.replacedBy,
    null,
    'replaced by a decision since withdrawn: no longer true, by nothing listed'
  )
  t.is(
    decisionsLog([rec(ID, CALL2, 'Monday')], {
      startOf,
      reviews: [{ callId: CALL2, id: ID, due: '', verdict: '', replacedBy: '', by: 'bea', at: 9 }]
    }).groups[0].decisions[0].review,
    null,
    'a question taken back is none'
  )
})
