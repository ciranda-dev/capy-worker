const test = require('brittle')
const b4a = require('b4a')
const {
  DAY,
  isTimeZone,
  offsetAt,
  zonedTime,
  localDateOf,
  localTimeOf,
  isOccurrenceOf,
  instanceOf,
  occurrences,
  nextOccurrence,
  transitionsOf,
  rruleOf,
  icsOf,
  fold
} = require('../workers/lib/schedule')

const HOUR = 3600000
const iso = (t) => new Date(t).toISOString()

// A meeting as rules.meetingOf gives one, changed by `fields`
function meeting(fields = {}) {
  return {
    title: 'Standup',
    description: '',
    date: '2026-10-19', // a Monday
    time: '09:30',
    tz: 'America/Sao_Paulo',
    minutes: 15,
    repeat: { freq: 'none', days: [], until: null },
    agenda: [],
    template: 'standup',
    cancelled: false,
    ...fields
  }
}

const repeating = (freq, more = {}) => ({ freq, days: [], until: null, ...more })

// The dates of the occurrences in [from, to), both dates at midnight UTC
function datesOf(m, from, to, changes = {}) {
  const list = occurrences(m, changes, { from: Date.parse(from), to: Date.parse(to) })
  return list.map((item) => item.occurrence)
}

test('should know the time zones the runtime knows, and nothing else', (t) => {
  t.ok(isTimeZone('America/Sao_Paulo'))
  t.ok(isTimeZone('Asia/Kolkata'))
  t.ok(isTimeZone('UTC'))
  t.absent(isTimeZone('Mars/Olympus_Mons'), 'unknown')
  t.absent(isTimeZone(''), 'empty')
  t.absent(isTimeZone('x'.repeat(65)), 'too long')
  t.absent(isTimeZone(42), 'not a string')
})

test("should tell a zone's offset, summer time included", (t) => {
  t.is(offsetAt(Date.UTC(2026, 0, 15, 12), 'America/New_York'), -5 * HOUR, 'winter')
  t.is(offsetAt(Date.UTC(2026, 6, 15, 12), 'America/New_York'), -4 * HOUR, 'summer')
  t.is(offsetAt(Date.UTC(2026, 6, 15, 12, 0, 0, 500), 'Asia/Kolkata'), 5.5 * HOUR, 'half hours')
  t.is(offsetAt(Date.UTC(2026, 6, 15), 'America/Sao_Paulo'), -3 * HOUR, 'no summer time')
})

test('should turn a local date and time into the instant', (t) => {
  t.is(iso(zonedTime('2026-10-19', '09:30', 'America/Sao_Paulo')), '2026-10-19T12:30:00.000Z')
  t.is(iso(zonedTime('2026-10-19', '09:30', 'Asia/Tokyo')), '2026-10-19T00:30:00.000Z')
  t.is(iso(zonedTime('2026-12-31', '23:00', 'Asia/Kolkata')), '2026-12-31T17:30:00.000Z')
})

test('should move a time the clocks skip on by the gap, and take the first of a repeated one', (t) => {
  // New York springs forward at 2:00 on 2026-03-08: 2:30 never happens, 3:30 EDT is next
  t.is(iso(zonedTime('2026-03-08', '02:30', 'America/New_York')), '2026-03-08T07:30:00.000Z')
  t.is(iso(zonedTime('2026-03-08', '03:30', 'America/New_York')), '2026-03-08T07:30:00.000Z')
  t.is(iso(zonedTime('2026-03-08', '01:30', 'America/New_York')), '2026-03-08T06:30:00.000Z')
  // and falls back at 2:00 on 2026-11-01: 1:30 happens twice, in EDT first
  t.is(iso(zonedTime('2026-11-01', '01:30', 'America/New_York')), '2026-11-01T05:30:00.000Z')
  // Berlin, east of UTC: 2:30 on 2026-10-25 twice, CEST first; 2:30 on 2026-03-29 never
  t.is(iso(zonedTime('2026-10-25', '02:30', 'Europe/Berlin')), '2026-10-25T00:30:00.000Z')
  t.is(iso(zonedTime('2026-03-29', '02:30', 'Europe/Berlin')), '2026-03-29T01:30:00.000Z')
})

test('should tell the local date and time of an instant', (t) => {
  const t0 = Date.UTC(2026, 9, 20, 1, 5) // 22:05 the day before in São Paulo
  t.is(localDateOf(t0, 'America/Sao_Paulo'), '2026-10-19')
  t.is(localTimeOf(t0, 'America/Sao_Paulo'), '22:05')
  t.is(localDateOf(t0, 'Asia/Tokyo'), '2026-10-20')
  t.is(localTimeOf(Date.UTC(2026, 9, 20, 15), 'Asia/Tokyo'), '00:00', 'midnight is 00, not 24')
})

test('should hold a meeting that does not repeat once', (t) => {
  const m = meeting()
  t.alike(datesOf(m, '2026-10-01', '2026-12-01'), ['2026-10-19'])
  t.alike(datesOf(m, '2026-10-20', '2026-12-01'), [], 'over')
  t.ok(isOccurrenceOf(m, '2026-10-19'))
  t.absent(isOccurrenceOf(m, '2026-10-20'))
  t.absent(isOccurrenceOf(m, 'tomorrow'), 'not a date')
  t.absent(isOccurrenceOf(m, 20261019))
})

test('should repeat daily, from the first date on, until its last day', (t) => {
  const m = meeting({ repeat: repeating('daily', { until: '2026-10-22' }) })
  t.alike(datesOf(m, '2026-10-10', '2026-11-01'), [
    '2026-10-19',
    '2026-10-20',
    '2026-10-21',
    '2026-10-22'
  ])
  t.absent(isOccurrenceOf(m, '2026-10-18'), 'not before the first')
  t.absent(isOccurrenceOf(m, '2026-10-23'), 'not after the last')
})

test('should repeat on weekdays only', (t) => {
  const m = meeting({ repeat: repeating('weekdays') })
  t.alike(datesOf(m, '2026-10-19', '2026-10-27'), [
    '2026-10-19',
    '2026-10-20',
    '2026-10-21',
    '2026-10-22',
    '2026-10-23',
    '2026-10-26'
  ])
  // Begun on a Saturday: that first date counts, as DTSTART does in iCalendar
  const weekend = meeting({ date: '2026-10-24', repeat: repeating('weekdays') })
  t.alike(datesOf(weekend, '2026-10-24', '2026-10-28'), ['2026-10-24', '2026-10-26', '2026-10-27'])
})

test('should repeat weekly on the days it names, or its first weekday', (t) => {
  const named = meeting({ repeat: repeating('weekly', { days: [2, 4] }) }) // Tue, Thu
  t.alike(datesOf(named, '2026-10-19', '2026-11-01'), [
    '2026-10-19', // its first date, a Monday
    '2026-10-20',
    '2026-10-22',
    '2026-10-27',
    '2026-10-29'
  ])
  const plain = meeting({ repeat: repeating('weekly') })
  t.alike(datesOf(plain, '2026-10-19', '2026-11-10'), [
    '2026-10-19',
    '2026-10-26',
    '2026-11-02',
    '2026-11-09'
  ])
})

test('should repeat every two weeks, counting weeks from Monday', (t) => {
  const m = meeting({ date: '2026-10-21', repeat: repeating('biweekly', { days: [1, 3] }) })
  t.alike(datesOf(m, '2026-10-19', '2026-11-20'), [
    '2026-10-21', // Wednesday of its first week
    '2026-11-02',
    '2026-11-04',
    '2026-11-16',
    '2026-11-18'
  ])
  const sunday = meeting({ date: '2026-10-25', repeat: repeating('biweekly') }) // a Sunday
  t.alike(datesOf(sunday, '2026-10-19', '2026-11-30'), ['2026-10-25', '2026-11-08', '2026-11-22'])
})

test('should repeat monthly on its date, skipping months without it', (t) => {
  const m = meeting({ date: '2026-01-31', repeat: repeating('monthly') })
  t.alike(datesOf(m, '2026-01-01', '2026-08-01'), [
    '2026-01-31',
    '2026-03-31',
    '2026-05-31',
    '2026-07-31'
  ])
  const leap = meeting({ date: '2028-02-29', repeat: repeating('monthly') })
  t.alike(datesOf(leap, '2028-02-01', '2028-05-01'), ['2028-02-29', '2028-03-29', '2028-04-29'])
})

test('should hold an unknown repeat on its first date only', (t) => {
  const m = meeting({ repeat: repeating('yearly') })
  t.alike(datesOf(m, '2026-10-01', '2026-12-01'), ['2026-10-19'])
})

test('should keep the local time across a change of the clocks', (t) => {
  const m = meeting({
    date: '2026-03-06',
    tz: 'America/New_York',
    repeat: repeating('daily')
  })
  const list = occurrences(m, {}, { from: Date.UTC(2026, 2, 6), to: Date.UTC(2026, 2, 10) })
  t.alike(
    list.map((item) => iso(item.start)),
    [
      '2026-03-06T14:30:00.000Z',
      '2026-03-07T14:30:00.000Z',
      '2026-03-08T13:30:00.000Z', // 9:30 EDT
      '2026-03-09T13:30:00.000Z'
    ]
  )
  t.is(list[0].end - list[0].start, 15 * 60000, 'as long as the meeting')
})

test('should give an occurrence its own changes', (t) => {
  const m = meeting({ repeat: repeating('daily'), agenda: [{ id: 'a', title: 'News' }] })
  const plain = instanceOf(m, '2026-10-20', null)
  t.alike(
    {
      title: plain.title,
      time: plain.time,
      minutes: plain.minutes,
      cancelled: plain.cancelled,
      changed: plain.changed
    },
    { title: 'Standup', time: '09:30', minutes: 15, cancelled: false, changed: false }
  )
  const moved = instanceOf(m, '2026-10-20', {
    date: '2026-10-21',
    time: '14:00',
    minutes: 30,
    title: 'Standup (moved)',
    description: 'After lunch',
    agenda: [],
    cancelled: true
  })
  t.is(moved.occurrence, '2026-10-20', 'still named by the date it was scheduled on')
  t.is(iso(moved.start), '2026-10-21T17:00:00.000Z')
  t.is(moved.end - moved.start, 30 * 60000)
  t.is(moved.title, 'Standup (moved)')
  t.is(moved.description, 'After lunch')
  t.alike(moved.agenda, [])
  t.ok(moved.cancelled)
  t.ok(moved.changed)
  t.ok(instanceOf({ ...m, cancelled: true }, '2026-10-20', null).cancelled, 'a cancelled series')
})

test('should list moved occurrences where they went, and flag cancelled ones', (t) => {
  const m = meeting({ repeat: repeating('weekdays') })
  const changes = {
    '2026-10-20': { cancelled: true },
    '2026-10-21': { date: '2026-11-03', time: '10:00' }, // out of this week
    '2026-10-12': { date: '2026-10-22', time: '08:00' }, // not an occurrence: ignored
    '2026-10-26': { date: '2026-10-22', time: '16:00' }, // into this week from the next
    '2026-10-27': { title: 'Retro' } // no date: stays where it is
  }
  const week = occurrences(m, changes, {
    from: Date.parse('2026-10-19'),
    to: Date.parse('2026-10-24')
  })
  t.alike(
    week.map((item) => [item.occurrence, item.date, item.time, item.cancelled]),
    [
      ['2026-10-19', '2026-10-19', '09:30', false],
      ['2026-10-20', '2026-10-20', '09:30', true],
      ['2026-10-22', '2026-10-22', '09:30', false],
      ['2026-10-26', '2026-10-22', '16:00', false],
      ['2026-10-23', '2026-10-23', '09:30', false]
    ]
  )
})

test('should list an occurrence that is still on, and stop at 500', (t) => {
  const m = meeting({ repeat: repeating('daily') })
  const during = Date.parse('2026-10-20T12:40:00Z') // ten minutes into it
  t.alike(
    occurrences(m, {}, { from: during, to: during + 1 }).map((item) => item.occurrence),
    ['2026-10-20']
  )
  const all = occurrences(m, {}, { from: Date.parse('2026-10-19'), to: Date.parse('2028-10-19') })
  t.is(all.length, 500)
})

test('should find the next occurrence that is on', (t) => {
  const m = meeting({ repeat: repeating('weekdays') })
  const now = Date.parse('2026-10-19T13:00:00Z') // after Monday's
  const changes = { '2026-10-20': { cancelled: true } }
  t.is(nextOccurrence(m, changes, now).occurrence, '2026-10-21', 'skips the cancelled one')
  t.is(nextOccurrence({ ...m, cancelled: true }, {}, now), null, 'none for a cancelled series')
  t.is(nextOccurrence(meeting(), {}, now), null, 'none once a single one is over')
  const far = meeting({ date: '2027-06-01' })
  t.is(nextOccurrence(far, {}, now, { days: 30 }), null, 'none too far off')
  t.is(nextOccurrence(far, {}, now).occurrence, '2027-06-01')
})

test("should find when a zone's clocks change, to the minute", (t) => {
  const changes = transitionsOf('America/New_York', Date.UTC(2026, 0, 1), Date.UTC(2027, 0, 1))
  t.alike(
    changes.map((c) => [iso(c.at), c.from / HOUR, c.to / HOUR]),
    [
      ['2026-03-08T07:00:00.000Z', -5, -4],
      ['2026-11-01T06:00:00.000Z', -4, -5]
    ]
  )
  t.alike(transitionsOf('America/Sao_Paulo', Date.UTC(2026, 0, 1), Date.UTC(2027, 0, 1)), [])
})

test('should write the repeat rule iCalendar reads', (t) => {
  const rule = (repeat, more) => rruleOf(meeting({ repeat, ...more }))
  t.is(rule(repeating('none')), null)
  t.is(rule(repeating('yearly')), null)
  t.is(rule(repeating('daily')), 'FREQ=DAILY')
  t.is(rule(repeating('weekdays')), 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR')
  t.is(rule(repeating('weekly', { days: [1, 3, 5] })), 'FREQ=WEEKLY;BYDAY=MO,WE,FR')
  t.is(rule(repeating('weekly')), 'FREQ=WEEKLY;BYDAY=MO', "the first date's weekday")
  t.is(rule(repeating('biweekly', { days: [0] })), 'FREQ=WEEKLY;INTERVAL=2;BYDAY=SU')
  t.is(rule(repeating('monthly'), { date: '2026-10-09' }), 'FREQ=MONTHLY;BYMONTHDAY=9')
  t.is(
    rule(repeating('daily', { until: '2026-12-18' })),
    'FREQ=DAILY;UNTIL=20261219T025959Z',
    'until the end of its last day, in UTC'
  )
})

test('should fold long lines at 75 octets, never inside a character', (t) => {
  t.is(fold('short'), 'short')
  const long = 'DESCRIPTION:' + 'a'.repeat(100)
  const folded = fold(long)
  const lines = folded.split('\r\n')
  t.is(lines[0].length, 75)
  t.ok(lines[1].startsWith(' '), 'the next piece starts with a space')
  t.is(lines.map((line, i) => (i === 0 ? line : line.slice(1))).join(''), long, 'nothing lost')
  const accents = fold('SUMMARY:' + 'ã'.repeat(60)) // two octets each
  for (const line of accents.split('\r\n')) t.ok(b4a.byteLength(line) <= 75)
  t.absent(accents.includes('�'))
})

// The lines of an .ics file, unfolded
function linesOf(ics) {
  return ics.replace(/\r\n /g, '').split('\r\n')
}

test('should write a repeating meeting as one series with its exceptions', (t) => {
  const m = meeting({
    title: 'Standup, daily; quick',
    description: 'Sync\nfast',
    tz: 'America/New_York',
    repeat: repeating('weekdays', { until: '2026-12-18' }),
    agenda: [
      { id: 'a', title: 'Yesterday', minutes: 5, owner: 'aa'.repeat(32), notes: '' },
      { id: 'b', title: 'Blockers', minutes: 0, owner: null, notes: '' },
      { id: 'c', title: 'Who knows', minutes: 0, owner: 'cc'.repeat(32), notes: '' }
    ]
  })
  const changes = {
    '2026-10-21': { cancelled: true },
    '2026-10-22': { time: '11:00', title: 'Standup (late)' },
    '2026-10-24': { cancelled: true } // a Saturday: not one of its dates
  }
  const ics = icsOf(m, changes, {
    id: '001760000000000-0a1b2c3d',
    now: Date.UTC(2026, 9, 19, 12),
    room: 'Design',
    organizer: { key: 'aa'.repeat(32), name: 'Lia' },
    attendees: [
      { key: 'aa'.repeat(32), name: 'Lia', answer: 'yes' },
      { key: 'bb'.repeat(32), name: 'Victor: "V"', answer: 'maybe' },
      { key: 'dd'.repeat(32), name: 'Ana', answer: 'no' }
    ],
    names: { ['aa'.repeat(32)]: 'Lia' }
  })
  t.ok(ics.endsWith('\r\n'), 'CRLF line ends')
  const lines = linesOf(ics)
  t.is(lines[0], 'BEGIN:VCALENDAR')
  t.ok(lines.includes('TZID:America/New_York'), 'its zone, described')
  t.ok(lines.includes('DTSTART:20261101T020000'), 'with the change of the clocks')
  const events = ics.split('BEGIN:VEVENT').length - 1
  t.is(events, 2, 'the series and its one moved occurrence')
  t.ok(lines.includes('UID:001760000000000-0a1b2c3d@capy'))
  t.ok(lines.includes('DTSTAMP:20261019T120000Z'))
  t.ok(lines.includes('DTSTART;TZID=America/New_York:20261019T093000'))
  t.ok(lines.includes('DURATION:PT15M'))
  t.ok(lines.includes('RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=20261219T045959Z'))
  t.ok(lines.includes('EXDATE;TZID=America/New_York:20261021T093000'), 'the cancelled one')
  t.absent(ics.includes('20261024T093000'), 'not what is not one of its dates')
  t.ok(lines.includes('RECURRENCE-ID;TZID=America/New_York:20261022T093000'))
  t.ok(lines.includes('DTSTART;TZID=America/New_York:20261022T110000'), 'where it went')
  t.ok(lines.includes('SUMMARY:Standup (late)'))
  t.ok(lines.includes('SUMMARY:Standup\\, daily\\; quick'), 'text escaped')
  const description = lines.find((line) => line.startsWith('DESCRIPTION:'))
  t.is(
    description,
    'DESCRIPTION:Sync\\nfast\\n\\nAgenda:\\n1. Yesterday (5 min\\, Lia)\\n2. Blockers\\n3. ' +
      'Who knows\\n\\nOrganizer: Lia\\n\\nGoing: Lia'
  )
  t.ok(lines.includes('LOCATION:Capy · Design'))
  t.ok(lines.includes('ORGANIZER;CN=Lia:urn:capy:' + 'aa'.repeat(32)))
  t.ok(lines.includes('ATTENDEE;CN=Lia;PARTSTAT=ACCEPTED:urn:capy:' + 'aa'.repeat(32)))
  t.ok(
    lines.includes('ATTENDEE;CN="Victor: V";PARTSTAT=TENTATIVE:urn:capy:' + 'bb'.repeat(32)),
    'a name with a colon quoted, its quotes dropped'
  )
  t.ok(lines.includes('ATTENDEE;CN=Ana;PARTSTAT=DECLINED:urn:capy:' + 'dd'.repeat(32)))
  t.ok(lines.includes('STATUS:CONFIRMED'))
  t.is(lines.at(-2), 'END:VCALENDAR')
})

test('should write one occurrence, or a single meeting, alone', (t) => {
  const m = meeting({ repeat: repeating('daily'), tz: 'Asia/Tokyo' })
  const one = linesOf(
    icsOf(m, { '2026-10-20': { cancelled: true } }, { id: 'm1', now: 0, occurrence: '2026-10-20' })
  )
  t.ok(one.includes('UID:m1-2026-10-20@capy'))
  t.ok(one.includes('DTSTART;TZID=Asia/Tokyo:20261020T093000'))
  t.absent(one.some((line) => line.startsWith('RRULE')))
  t.ok(one.includes('STATUS:CANCELLED'))
  t.absent(one.some((line) => /^(DESCRIPTION|LOCATION|ORGANIZER|ATTENDEE)/.test(line)))
  t.ok(one.includes('BEGIN:STANDARD'), 'a zone without summer time')
  t.ok(one.includes('TZOFFSETTO:+0900'))
  const fresh = linesOf(icsOf(m, {}, { id: 'm1', now: 0, occurrence: '2026-10-21' }))
  t.ok(fresh.includes('STATUS:CONFIRMED'))

  // A single meeting moved through its one occurrence
  const single = meeting()
  const moved = linesOf(icsOf(single, { '2026-10-19': { time: '15:00' } }, { id: 'm2', now: 0 }))
  t.ok(moved.includes('DTSTART;TZID=America/Sao_Paulo:20261019T150000'))
  t.is(moved.filter((line) => line === 'BEGIN:VEVENT').length, 1)
  t.ok(linesOf(icsOf(single, {}, { id: 'm2', now: 0 })).includes('UID:m2@capy'))
})

test('should say a cancelled series is cancelled, and describe a southern summer', (t) => {
  const m = meeting({
    tz: 'Australia/Sydney',
    date: '2026-01-15',
    cancelled: true,
    repeat: repeating('monthly')
  })
  const lines = linesOf(icsOf(m, {}, { id: 'm3', now: DAY }))
  t.ok(lines.includes('STATUS:CANCELLED'))
  t.ok(lines.includes('BEGIN:DAYLIGHT'), 'January is summer in Sydney')
  t.ok(lines.includes('TZOFFSETTO:+1100'))
  t.ok(lines.includes('TZOFFSETTO:+1000'))
})

test('should never let text from a peer start a line of its own in the .ics', (t) => {
  // A title, a room and names that try to end the event early and add one of their own
  const evil = 'Hi\r\nEND:VEVENT\r\nBEGIN:VEVENT\rSUMMARY:pwned\nX\u0000\u001b\u007f'
  const m = meeting({ title: evil, description: evil, agenda: [{ id: 'a', title: evil }] })
  const ics = icsOf(
    m,
    {},
    {
      id: 'm4',
      now: 0,
      room: evil,
      organizer: { key: 'aa'.repeat(32), name: 'Lia"\r\nATTENDEE:mailto:x' },
      attendees: [{ key: 'bb'.repeat(32), name: 'a\tb;c\nd', answer: 'yes' }],
      names: {}
    }
  )
  const lines = linesOf(ics)
  t.is(lines.filter((line) => line === 'BEGIN:VEVENT').length, 1, 'still one event')
  t.is(lines.filter((line) => line === 'END:VEVENT').length, 1)
  t.absent(lines.some((line) => line.startsWith('SUMMARY:pwned')))
  t.absent(lines.some((line) => line.startsWith('ATTENDEE:mailto')))
  t.ok(lines.includes('SUMMARY:Hi\\nEND:VEVENT\\nBEGIN:VEVENT\\nSUMMARY:pwned\\nX'), 'escaped')
  t.ok(lines.includes('ORGANIZER;CN="Lia  ATTENDEE:mailto:x":urn:capy:' + 'aa'.repeat(32)))
  t.ok(lines.includes('ATTENDEE;CN="a b;c d";PARTSTAT=ACCEPTED:urn:capy:' + 'bb'.repeat(32)))
  t.absent(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(ics), 'no control characters')
  t.absent(/\r(?!\n)|(?<!\r)\n/.test(ics), 'every line ends in CRLF, and only there')
})

test('should keep a bounded number of zones ready', (t) => {
  const zones = Intl.supportedValuesOf('timeZone').slice(0, 80)
  for (const tz of zones) t.ok(isTimeZone(tz), tz)
  t.is(localDateOf(0, 'UTC'), '1970-01-01', 'still answers after the cache was emptied')
})
