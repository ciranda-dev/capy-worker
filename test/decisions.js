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
  byMoment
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
      rec('f', '001500000000000-0a1b2c3d', 0, '') // a call nothing else is known of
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
      // the same start for every call, and a call linked to a meeting the room doesn't have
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
