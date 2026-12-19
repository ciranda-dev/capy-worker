const test = require('brittle')
const { heldOf, meetingsOf, yoursOf, byShare, SERIES, YOURS } = require('../workers/lib/series')

const DAY = 24 * 60 * 60 * 1000
const BASE = Date.UTC(2026, 9, 1, 9, 0)
const id = (n) => String(BASE + n * DAY).padStart(15, '0') + '-0000000' + (n % 10)

// A call of `n` days after BASE, where each person in `who` talked [key, from, to] and was there
// for `length` ms
function call(n, who, { length = 900000, link = null, title = '', tasks = [], decisions } = {}) {
  return {
    callId: id(n),
    startedAt: BASE + n * DAY,
    talks: who.map(([key, from, to]) => ({ key, intervals: [[from, to]] })),
    segments: [],
    attendance: who.map(([key]) => ({ key, joinedMs: 0, leftMs: length })),
    title,
    link,
    tasks,
    ...(decisions === undefined ? {} : { decisions })
  }
}

const daily = {
  id: '001700000000000-0a1b2c3d',
  title: 'Daily',
  minutes: 15,
  repeat: { freq: 'daily', days: [], until: null },
  changes: { '2026-10-03': { minutes: 30, title: 'Daily, long one' } }
}
const oneOff = { ...daily, id: '001700000000001-0a1b2c3d', repeat: { freq: 'none' }, changes: {} }
const linkOf = (n) => ({ meetingId: daily.id, occurrence: `2026-10-0${n + 1}` })

test('should work out one meeting on its own: length, planned length, who talks, who is quiet', (t) => {
  const held = heldOf(
    call(
      0,
      [
        ['ana', 0, 500000],
        ['bruno', 600000, 700000],
        ['lia', 0, 1] // there, hardly heard
      ],
      {
        length: 900000,
        link: linkOf(0),
        decisions: 3,
        tasks: [
          { done: true, dueAt: 0 },
          { done: false, dueAt: BASE - 1 },
          { done: false, dueAt: BASE + 99 * DAY },
          { done: false, dueAt: 0 }
        ]
      }
    ),
    { meetings: [daily], now: BASE }
  )
  t.is(held.durationMs, 900000)
  t.is(held.plannedMs, 15 * 60000)
  t.is(held.title, 'Daily')
  t.is(held.meetingId, daily.id)
  t.is(held.occurrence, '2026-10-01')
  t.alike(held.tasks, { total: 4, done: 1, late: 1 })
  t.is(held.decisions, 3, 'the decisions marked in it (11.8)')
  t.is(heldOf(call(1, [['ana', 0, 1000]]), {}).decisions, 0, 'none when nothing says')
  const byKey = Object.fromEntries(held.people.map((person) => [person.key, person]))
  t.ok(byKey.ana.share > 0.8)
  t.absent(byKey.ana.quiet)
  t.ok(byKey.bruno.quiet, 'there, and under half of an even share')
  t.ok(byKey.lia.quiet)
  t.is(held.people[0].key, 'ana', 'the most talkative first')
})

test('should take an occurrence’s own title and length, and a call nobody scheduled', (t) => {
  const moved = heldOf(call(1, [['ana', 0, 1000]], { link: linkOf(1) }), { meetings: [daily] })
  t.is(moved.title, 'Daily')
  const changed = heldOf(call(2, [['ana', 0, 1000]], { link: linkOf(2) }), { meetings: [daily] })
  t.is(changed.title, 'Daily, long one')
  t.is(changed.plannedMs, 30 * 60000)

  const adhoc = heldOf(call(3, [['ana', 0, 1000]], { title: 'Quick sync' }), {})
  t.is(adhoc.title, 'Quick sync', 'the minutes’ title')
  t.is(adhoc.plannedMs, null)
  t.is(adhoc.meetingId, null)
  t.is(adhoc.occurrence, null)
  t.is(heldOf(call(4, [['ana', 0, 1000]]), {}).title, null, 'no title at all')
  const gone = heldOf(call(5, [['ana', 0, 1000]], { link: { meetingId: 'x', occurrence: 'y' } }), {
    meetings: [daily]
  })
  t.is(gone.meetingId, null, 'a meeting this device has not got (yet) is an ad-hoc call')
  const lone = heldOf(call(6, [['ana', 0, 1000]]), {})
  t.absent(lone.people[0].quiet, 'alone, nobody is quiet')
  t.is(lone.interruptions, 0)
})

test('should take talk from the transcript of a call from before the detector wrote any', (t) => {
  const old = call(0, [])
  old.segments = [{ key: 'ana', startMs: 0, endMs: 2000, text: 'hi' }]
  old.attendance = [{ key: 'ana', joinedMs: 0, leftMs: 3000 }]
  const held = heldOf(old, {})
  t.is(held.people[0].talkMs, 2000)
})

test('should list the meetings newest first, and leave out a call that left nothing', (t) => {
  const empty = call(9, [])
  empty.attendance = []
  const { meetings } = meetingsOf(
    [
      call(0, [['ana', 0, 1000]]),
      empty,
      call(2, [['ana', 0, 1000]]),
      Object.assign(call(1, []), { segments: [{ key: 'ana', startMs: 0, endMs: 100, text: '' }] }),
      Object.assign(call(3, []), { attendance: [{ key: 'ana', joinedMs: 0, leftMs: 100 }] })
    ],
    {}
  )
  t.alike(
    meetings.map((item) => item.callId),
    [id(3), id(2), id(1), id(0)]
  )
  const same = meetingsOf(
    [
      call(0, [['ana', 0, 1000]]),
      { ...call(0, [['ana', 0, 1000]]), callId: id(0).slice(0, -1) + 'f' }
    ],
    {}
  )
  t.is(same.meetings.length, 2, 'two calls at the same moment keep an order')
  t.is(meetingsOf([], {}).series.length, 0)
})

test('should follow a repeating meeting over its latest six, against the five before', (t) => {
  const calls = []
  for (let n = 0; n < 8; n++) {
    calls.push(
      call(
        n,
        [
          ['ana', 0, 600000],
          ['bruno', 700000, n === 7 ? 800000 : 760000]
        ],
        { length: (20 + n) * 60000, link: linkOf(n), decisions: n % 3 }
      )
    )
  }
  // another one-off meeting, and an ad-hoc call: not in the series
  calls.push(
    call(8, [['ana', 0, 1000]], { link: { meetingId: oneOff.id, occurrence: '2026-10-01' } })
  )
  calls.push(call(9, [['ana', 0, 1000]]))
  // a second call of an occurrence that was started twice: the longest one counts
  calls.push({
    ...call(7, [['ana', 0, 1000]], { length: 1000, link: linkOf(7) }),
    callId: id(7) + 'x'
  })
  const longer = {
    ...call(7, [['ana', 0, 1000]], { length: 99 * 60000, link: linkOf(7) }),
    callId: id(7) + 'y'
  }
  calls.push(longer)

  const { series } = meetingsOf(calls, { meetings: [daily, oneOff], now: BASE })
  t.is(series.length, 1, 'only a repeating meeting is a series')
  const [daily1] = series
  t.is(daily1.meetingId, daily.id)
  t.is(daily1.freq, 'daily')
  t.is(daily1.held, 8)
  t.is(daily1.occurrences.length, SERIES, 'the latest six')
  t.alike(
    daily1.occurrences.map((item) => item.occurrence),
    ['2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08'],
    'oldest first'
  )
  t.is(daily1.occurrences[5].durationMs, 99 * 60000, 'the longest call of an occurrence')
  t.is(
    daily1.previousMs,
    Math.round(((22 + 23 + 24 + 25 + 26) * 60000) / 5),
    'the five before the latest'
  )
  t.is(daily1.title, 'Daily')
  t.is(daily1.plannedMs, 15 * 60000)
  t.is(daily1.decisions, 5, 'decisions of the latest six (the call that counts for an occurrence)')
  const [ana, bruno] = daily1.people
  t.is(ana.key, 'ana')
  t.is(ana.present, 6)
  t.ok(ana.share > bruno.share)
  t.is(bruno.present, 5, 'not in the latest one')
  t.is(bruno.quiet, 5, 'and quiet in all the ones he was in')
  t.is(ana.quiet, 0)

  const once = meetingsOf([call(0, [['ana', 0, 1000]], { link: linkOf(0) })], { meetings: [daily] })
  t.is(once.series[0].previousMs, null, 'nothing to compare yet')
  t.is(meetingsOf([], { meetings: [daily] }).series.length, 0, 'no calls of it yet')

  const two = meetingsOf(
    [
      call(0, [['ana', 0, 1000]], { link: { meetingId: oneOff.id, occurrence: '2026-10-01' } }),
      call(1, [['ana', 0, 1000]], { link: linkOf(1) })
    ],
    { meetings: [{ ...oneOff, repeat: { freq: 'weekly' } }, daily] }
  )
  t.alike(
    two.series.map((item) => item.meetingId),
    [daily.id, oneOff.id],
    'the series that met last first'
  )
  const tie = meetingsOf(
    [
      call(0, [['ana', 0, 1000]], { link: { meetingId: oneOff.id, occurrence: '2026-10-01' } }),
      call(0, [['ana', 0, 1000]], { link: linkOf(0) })
    ],
    { meetings: [{ ...oneOff, repeat: { freq: 'weekly' } }, daily] }
  )
  t.alike(
    tie.series.map((item) => item.meetingId),
    [daily.id, oneOff.id].sort(),
    'and a tie by id'
  )
})

test('should keep only the latest hundred meetings listed', (t) => {
  const calls = []
  for (let n = 0; n < 105; n++) calls.push(call(n, [['ana', 0, 1000]]))
  const { meetings } = meetingsOf(calls, {})
  t.is(meetings.length, 100)
  t.is(meetings[0].callId, id(104))
})

test('should read how you spoke over your latest meetings, from your own words only', (t) => {
  const words = Array.from({ length: 40 }, (_, i) => 'word' + i).join(' ')
  const spoken = (n, key, text = words) => {
    const item = call(n, [])
    item.segments = [{ key, startMs: 0, endMs: 30000, text, lang: 'en' }]
    return item
  }
  const calls = [
    spoken(0, 'me'),
    spoken(1, 'someone else'), // never read
    spoken(2, 'me', ''), // nothing transcribed
    Object.assign(spoken(3, 'me'), { link: linkOf(3) }),
    Object.assign(spoken(4, 'me'), { title: 'Retro' })
  ]
  const yours = yoursOf(calls, 'me', { meetings: [daily] })
  t.alike(
    yours.map((item) => [item.callId, item.title]),
    [
      [id(4), 'Retro'],
      [id(3), 'Daily'],
      [id(0), null]
    ],
    'newest first, only where something of yours was transcribed'
  )
  t.is(yours[0].words, 40)
  t.is(yours[0].wpm, 80)
  t.is(typeof yours[0].fillers, 'number')
  t.is(typeof yours[0].pauses, 'number')
  t.ok('fillersPerMinute' in yours[0])
  t.is(yoursOf([], 'me').length, 0)
  // said in a language Capy has no filler words for: not available, which is not 0
  const german = spoken(5, 'me', 'ich glaube er hat um drei uhr angerufen')
  german.segments[0].lang = 'de'
  const [de] = yoursOf([german], 'me')
  t.is(de.fillers, null)
  t.is(de.fillersPerMinute, null)

  const many = []
  for (let n = 0; n < YOURS + 5; n++) many.push(spoken(n, 'me'))
  t.is(yoursOf(many, 'me').length, YOURS)
})

test('should list the same way on every device when times tie (12.7)', (t) => {
  const others = [
    { ...daily, id: '001700000000002-0a1b2c3d', changes: {} },
    { ...daily, id: '001700000000003-0a1b2c3d', changes: {} }
  ]
  const meetings = [others[1], daily, others[0]]
  // three meetings held at the same time with the same people, who talked the same
  const calls = meetings.map((meeting, i) => ({
    ...call(
      0,
      [
        ['cy', 0, 100],
        ['bb', 0, 100],
        ['ab', 0, 100]
      ],
      { link: { meetingId: meeting.id, occurrence: '2026-10-01' } }
    ),
    callId: id(0).slice(0, -1) + 'abc'[i]
  }))
  const { meetings: held, series } = meetingsOf([...calls].reverse(), { meetings, now: BASE })
  t.alike(
    held.map((item) => item.callId),
    calls.map((item) => item.callId).sort()
  )
  t.alike(
    series.map((one) => one.meetingId),
    [daily.id, ...others.map((other) => other.id)],
    'by id when they were held together'
  )
  t.alike(
    series[0].people.map((person) => person.key),
    ['ab', 'bb', 'cy'],
    'people who spoke the same, by key'
  )
})

test('should order people by how much they spoke, and the same share by key (12.7)', (t) => {
  t.ok(byShare({ share: 0.5, key: 'a' }, { share: 0.2, key: 'b' }) < 0)
  t.is(byShare({ share: 0.5, key: 'a' }, { share: 0.5, key: 'b' }), -1)
  t.is(byShare({ share: 0.5, key: 'b' }, { share: 0.5, key: 'a' }), 1)
})
