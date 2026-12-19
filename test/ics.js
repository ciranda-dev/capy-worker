const test = require('brittle')
const ics = require('../workers/lib/ics')

const { BUSY, MAYBE, FREE } = ics
const HERE = 'Asia/Dubai'

function calendar(...events) {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events.flat(), 'END:VCALENDAR'].join('\r\n')
}

function vevent(...lines) {
  return ['BEGIN:VEVENT', ...lines, 'END:VEVENT']
}

function levelAt(parsed, iso, minutes = 30) {
  const start = Date.parse(iso)
  return ics.levelOf([parsed], start, start + minutes * 60000)
}

const WINDOWS_ZONE = [
  'BEGIN:VTIMEZONE',
  'TZID:Eastern Standard Time',
  'BEGIN:STANDARD',
  'DTSTART:16011104T020000',
  'RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=11',
  'TZOFFSETFROM:-0400',
  'TZOFFSETTO:-0500',
  'END:STANDARD',
  'BEGIN:DAYLIGHT',
  'DTSTART:16010311T020000',
  'RRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=3',
  'TZOFFSETFROM:-0500',
  'TZOFFSETTO:-0400',
  'END:DAYLIGHT',
  'END:VTIMEZONE'
]

test('a file that is not a calendar, or has nothing to use, is refused', (t) => {
  t.exception(() => ics.parse('hello', HERE), /isn’t a calendar Capy can read/)
  t.exception(() => ics.parse(calendar(), HERE), /no events Capy can use/)
  t.exception(
    () => ics.parse(calendar(vevent('DTSTART:2026XX01T100000Z', 'DURATION:PT1H')), HERE),
    /no events/,
    'a start it cannot read'
  )
  const many = []
  for (let i = 0; i <= ics.MAX_EVENTS; i++) {
    many.push(vevent('DTSTART:20270101T100000Z', 'DURATION:PT1H'))
  }
  t.exception(() => ics.parse(calendar(...many), HERE), /too many events/)
})

test('the name, folded lines, quoted values and odd lines', (t) => {
  const text = [
    'BEGIN:VCALENDAR',
    'X-WR-CALNAME:Work\\, team \\; ',
    ' side\\nB',
    'no colon here',
    'END:VTODO',
    'begin:vevent',
    'dtstart;tzid="Europe/Lisbon":20270105T100000',
    'ATTENDEE;CN="Ana: lead";NOEQUALS:mailto:ana@example.com',
    'DTEND;TZID=Europe/Lisbon:20270105T110000',
    'BEGIN:VALARM',
    'DURATION:PT15M',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\n')
  const parsed = ics.parse(text, HERE)
  t.is(parsed.name, 'Work, team ; side B')
  t.is(parsed.events.length, 1)
  t.is(levelAt(parsed, '2027-01-05T10:30:00Z'), BUSY, 'an hour, not the alarm’s 15 minutes')
  t.is(levelAt(parsed, '2027-01-05T11:00:00Z'), FREE, 'it ends where the next begins')
  t.is(ics.parse(calendar(vevent('DTSTART:20270105T100000Z', 'DURATION:PT1H')), HERE).name, '')
})

test('times: UTC, a zone, a floating time, a prefixed zone, an unknown one', (t) => {
  const parsed = ics.parse(
    calendar(
      vevent('DTSTART:20270105T100000Z', 'DTEND:20270105T103000Z'),
      vevent('DTSTART;TZID=America/New_York:20270105T090000', 'DURATION:PT30M'),
      vevent('DTSTART:20270105T150000', 'DURATION:PT30M'),
      vevent(
        'DTSTART;TZID=/mozilla.org/20070129_1/Europe/Berlin:20270105T090000',
        'DURATION:PT30M'
      ),
      vevent('DTSTART;TZID=Nowhere Standard Time:20270106T090000', 'DURATION:PT30M'),
      vevent('DTSTART;TZID=/x/Not/Azone:20270107T090000', 'DURATION:PT30M')
    ),
    HERE
  )
  t.is(levelAt(parsed, '2027-01-05T10:00:00Z'), BUSY, 'UTC')
  t.is(levelAt(parsed, '2027-01-05T14:00:00Z'), BUSY, 'New York, winter')
  t.is(
    levelAt(parsed, '2027-01-05T11:00:00Z'),
    BUSY,
    'floating: this person’s zone, 15:00 in Dubai'
  )
  t.is(levelAt(parsed, '2027-01-05T08:00:00Z'), BUSY, 'Berlin from a prefixed id')
  t.is(levelAt(parsed, '2027-01-06T05:00:00Z'), BUSY, 'an id nobody knows: this person’s zone')
  t.is(levelAt(parsed, '2027-01-07T05:00:00Z'), BUSY)
  t.is(levelAt(parsed, '2027-01-05T12:00:00Z'), FREE)
})

test('a VTIMEZONE of its own: winter and summer, a single onset, a broken one', (t) => {
  const parsed = ics.parse(
    calendar(
      WINDOWS_ZONE,
      [
        'BEGIN:VTIMEZONE',
        'TZID:Fixed Time',
        'BEGIN:STANDARD',
        'DTSTART:19700101T000000',
        'TZOFFSETFROM:+0200',
        'TZOFFSETTO:+0300',
        'END:STANDARD',
        'BEGIN:DAYLIGHT',
        'DTSTART:19700101T000000',
        'TZOFFSETFROM:bad',
        'TZOFFSETTO:+0100',
        'END:DAYLIGHT',
        'END:VTIMEZONE'
      ],
      ['BEGIN:VTIMEZONE', 'TZID:Empty Time', 'END:VTIMEZONE'],
      ['BEGIN:VTIMEZONE', 'TZID:Europe/Paris', 'END:VTIMEZONE'],
      ['BEGIN:VTIMEZONE', 'END:VTIMEZONE'],
      vevent(
        'DTSTART;TZID=Eastern Standard Time:20270105T140000',
        'DTEND;TZID=Eastern Standard Time:20270105T150000'
      ),
      vevent('DTSTART;TZID=Eastern Standard Time:20270705T140000', 'DURATION:PT1H'),
      vevent('DTSTART;TZID=Fixed Time:19600101T120000', 'DURATION:PT1H'),
      vevent('DTSTART;TZID=Fixed Time:20270110T120000', 'DURATION:PT1H'),
      vevent('DTSTART;TZID=Empty Time:20270111T120000', 'DURATION:PT1H')
    ),
    HERE
  )
  t.alike(Object.keys(parsed.zones), ['Eastern Standard Time', 'Fixed Time'])
  t.is(levelAt(parsed, '2027-01-05T19:00:00Z'), BUSY, '14:00 in winter is 19:00 UTC')
  t.is(levelAt(parsed, '2027-07-05T18:00:00Z'), BUSY, '14:00 in summer is 18:00 UTC')
  t.is(levelAt(parsed, '2027-07-05T19:00:00Z'), FREE)
  t.is(levelAt(parsed, '1960-01-01T10:00:00Z'), BUSY, 'before its first onset: the first offset')
  t.is(levelAt(parsed, '2027-01-10T09:00:00Z'), BUSY, 'after it: +03:00')
  t.is(levelAt(parsed, '2027-01-11T08:00:00Z'), BUSY, 'a zone with nothing in it: this person’s')
})

test('lengths: an end, a duration, all day, none, or less than nothing', (t) => {
  const parsed = ics.parse(
    calendar(
      vevent('DTSTART:20270105T100000Z', 'DURATION:P1W2DT1H30M15S'),
      vevent('DTSTART;VALUE=DATE:20270201', 'DTEND;VALUE=DATE:20270203'),
      vevent('DTSTART;VALUE=DATE:20270301'),
      vevent('DTSTART;VALUE=DATE:20270401', 'DTEND:20270402T100000Z', 'DURATION:P2D'),
      vevent('DTSTART:20270501T100000Z'),
      vevent('DTSTART:20270502T100000Z', 'DURATION:-PT1H'),
      vevent('DTSTART:20270503T100000Z', 'DURATION:PT'),
      vevent('DTSTART:20270504T100000Z', 'DURATION:soon'),
      vevent('DTSTART:20270505T100000Z', 'DTEND:20270505T090000Z'),
      vevent('DTSTART:20270506T236000Z', 'DURATION:PT1H'),
      vevent('DTSTART:20271306T100000Z', 'DURATION:PT1H'),
      vevent('DTSTART:20270507T100060Z', 'DURATION:PT1H')
    ),
    HERE
  )
  t.is(parsed.events.length, 5)
  t.is(levelAt(parsed, '2027-01-14T11:00:00Z'), BUSY, 'a week, two days and an hour and a half')
  t.is(levelAt(parsed, '2027-01-14T11:31:00Z'), FREE)
  t.is(levelAt(parsed, '2027-01-31T20:00:00Z'), BUSY, 'all day in Dubai starts at 20:00 UTC')
  t.is(levelAt(parsed, '2027-02-02T19:00:00Z'), BUSY, 'two days')
  t.is(levelAt(parsed, '2027-02-02T20:00:00Z'), FREE)
  t.is(levelAt(parsed, '2027-03-01T12:00:00Z'), BUSY, 'no end: one day')
  t.is(levelAt(parsed, '2027-04-02T12:00:00Z'), BUSY, 'an end of another kind: the duration')
  t.is(levelAt(parsed, '2027-05-01T10:00:00Z'), FREE, 'no length: nothing busy')
  t.is(levelAt(parsed, '2027-05-07T10:00:00Z'), BUSY, 'a leap second is the second before')
})

test('busy, tentative, free and cancelled', (t) => {
  const parsed = ics.parse(
    calendar(
      vevent('DTSTART:20270105T100000Z', 'DURATION:PT1H', 'STATUS:TENTATIVE'),
      vevent('DTSTART:20270105T120000Z', 'DURATION:PT1H', 'TRANSP:TRANSPARENT'),
      vevent('DTSTART:20270105T140000Z', 'DURATION:PT1H', 'STATUS:CANCELLED'),
      vevent('DTSTART:20270105T160000Z', 'DURATION:PT1H', 'STATUS:CONFIRMED', 'TRANSP:OPAQUE')
    ),
    HERE
  )
  t.is(levelAt(parsed, '2027-01-05T10:00:00Z'), MAYBE)
  t.is(levelAt(parsed, '2027-01-05T12:00:00Z'), MAYBE)
  t.is(levelAt(parsed, '2027-01-05T14:00:00Z'), FREE)
  t.is(levelAt(parsed, '2027-01-05T16:00:00Z'), BUSY)
  t.is(levelAt(parsed, '2027-01-05T11:30:00Z', 300), BUSY, 'the worst one counts')
  const other = ics.parse(calendar(vevent('DTSTART:20270105T110000Z', 'DURATION:PT1H')), HERE)
  t.is(
    ics.levelOf(
      [parsed, other],
      Date.parse('2027-01-05T10:30:00Z'),
      Date.parse('2027-01-05T11:30:00Z')
    ),
    BUSY,
    'every calendar'
  )
  t.is(ics.levelOf([], 0, 1), FREE)
})

test('daily, with an interval, until a date or an instant, and from long ago', (t) => {
  const parsed = ics.parse(
    calendar(
      vevent(
        'DTSTART:20270104T100000Z',
        'DURATION:PT1H',
        'RRULE:FREQ=DAILY;INTERVAL=2;UNTIL=20270110'
      ),
      vevent(
        'DTSTART:20270201T100000Z',
        'DURATION:PT1H',
        'RRULE:FREQ=DAILY;UNTIL=20270203T100000Z'
      ),
      vevent('DTSTART:19900101T060000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY'),
      vevent(
        'DTSTART;TZID=Europe/Lisbon:20270301T120000',
        'DURATION:PT1H',
        'RRULE:FREQ=DAILY;BYDAY=MO,FR;BYMONTH=3;BYMONTHDAY=1,-1,5'
      )
    ),
    HERE
  )
  t.is(levelAt(parsed, '2027-01-06T10:00:00Z'), BUSY)
  t.is(levelAt(parsed, '2027-01-07T10:00:00Z'), FREE, 'every other day')
  t.is(levelAt(parsed, '2027-01-10T10:00:00Z'), BUSY, 'the last day it reaches')
  t.is(levelAt(parsed, '2027-01-12T10:00:00Z'), FREE, 'until it ends')
  t.is(levelAt(parsed, '2027-02-03T10:00:00Z'), BUSY, 'until that very instant')
  t.is(levelAt(parsed, '2027-02-04T10:00:00Z'), FREE)
  t.is(levelAt(parsed, '2031-06-17T06:00:00Z'), BUSY, 'every day since 1990, found at once')
  t.is(levelAt(parsed, '2027-03-01T12:00:00Z'), BUSY, 'Monday the first')
  t.is(levelAt(parsed, '2027-03-05T12:00:00Z'), BUSY, 'Friday the fifth')
  t.is(levelAt(parsed, '2027-03-08T12:00:00Z'), FREE, 'a Monday, but not a day it names')
  t.is(levelAt(parsed, '2027-03-31T11:00:00Z'), FREE, 'the last day, but a Wednesday')
  t.is(levelAt(parsed, '2027-04-05T11:00:00Z'), FREE, 'not in March')
})

test('weekly: days, a week start, a count, the days left out and moved', (t) => {
  const parsed = ics.parse(
    calendar(
      vevent(
        'UID:standup',
        'DTSTART;TZID=America/New_York:20270301T090000',
        'DTEND;TZID=America/New_York:20270301T093000',
        'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6',
        'EXDATE;TZID=America/New_York:20270303T090000',
        'EXDATE:20270308T130000Z,20270310T130000Z'
      ),
      vevent(
        'UID:standup',
        'RECURRENCE-ID;TZID=America/New_York:20270315T090000',
        'DTSTART;TZID=America/New_York:20270315T150000',
        'DURATION:PT30M',
        'RRULE:FREQ=DAILY'
      ),
      vevent('UID:standup', 'RECURRENCE-ID:bad', 'DTSTART:20270316T150000Z', 'DURATION:PT30M'),
      vevent(
        'UID:review',
        'DTSTART:20270402T100000Z',
        'DURATION:PT1H',
        'RRULE:FREQ=WEEKLY;INTERVAL=2;WKST=SU',
        'EXDATE;VALUE=DATE:20270416'
      ),
      vevent(
        'UID:review',
        'RECURRENCE-ID:20270430T100000Z',
        'STATUS:CANCELLED',
        'DTSTART:20270430T100000Z',
        'DURATION:PT1H'
      )
    ),
    HERE
  )
  t.is(levelAt(parsed, '2027-03-01T14:00:00Z'), BUSY, 'Monday, before the clocks change')
  t.is(levelAt(parsed, '2027-03-03T14:00:00Z'), FREE, 'left out')
  t.is(levelAt(parsed, '2027-03-08T13:00:00Z'), FREE, 'left out, as an instant')
  t.is(levelAt(parsed, '2027-03-10T13:00:00Z'), FREE)
  t.is(levelAt(parsed, '2027-03-15T13:00:00Z'), FREE, 'moved away from 09:00')
  t.is(levelAt(parsed, '2027-03-15T19:00:00Z'), BUSY, 'to 15:00, once')
  t.is(
    levelAt(parsed, '2027-03-16T15:00:00Z'),
    BUSY,
    'a moved one with an id it cannot read stands alone'
  )
  t.is(levelAt(parsed, '2027-03-17T19:00:00Z'), FREE, 'a moved one never repeats')
  t.is(levelAt(parsed, '2027-03-17T13:00:00Z'), BUSY, '09:00 in summer time is 13:00 UTC')
  t.is(levelAt(parsed, '2027-03-22T13:00:00Z'), FREE, 'six times, counting the ones left out')
  t.is(levelAt(parsed, '2027-04-02T10:00:00Z'), BUSY, 'every other week')
  t.is(levelAt(parsed, '2027-04-09T10:00:00Z'), FREE)
  t.is(levelAt(parsed, '2027-04-16T10:00:00Z'), FREE, 'a day left out by its date')
  t.is(levelAt(parsed, '2027-04-30T10:00:00Z'), FREE, 'a cancelled one')
  t.is(levelAt(parsed, '2027-05-14T10:00:00Z'), BUSY)
})

test('monthly and yearly: days of the month, nth weekdays, set positions', (t) => {
  const parsed = ics.parse(
    calendar(
      vevent('DTSTART:20270131T080000Z', 'DURATION:PT1H', 'RRULE:FREQ=MONTHLY'),
      vevent('DTSTART:20270101T090000Z', 'DURATION:PT1H', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=-1'),
      vevent('DTSTART:20270112T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=MONTHLY;BYDAY=2TU,-1FR'),
      vevent(
        'DTSTART:20270101T110000Z',
        'DURATION:PT1H',
        'RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1,99'
      ),
      vevent('DTSTART:20270101T120000Z', 'DURATION:PT1H', 'RRULE:FREQ=MONTHLY;BYDAY=SA;BYMONTH=6'),
      vevent('DTSTART;VALUE=DATE:20270315', 'RRULE:FREQ=YEARLY', 'TRANSP:TRANSPARENT'),
      vevent('DTSTART:20271125T130000Z', 'DURATION:PT1H', 'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=4TH'),
      vevent(
        'DTSTART:20270101T140000Z',
        'DURATION:PT1H',
        'RRULE:FREQ=YEARLY;BYMONTH=2,8;BYMONTHDAY=10'
      )
    ),
    HERE
  )
  t.is(levelAt(parsed, '2027-03-31T08:00:00Z'), BUSY, 'the 31st')
  t.is(levelAt(parsed, '2027-02-28T08:00:00Z'), FREE, 'no 31st in February: skipped')
  t.is(levelAt(parsed, '2027-02-28T09:00:00Z'), BUSY, 'the last day of each month')
  t.is(levelAt(parsed, '2027-02-09T10:00:00Z'), BUSY, 'the second Tuesday')
  t.is(levelAt(parsed, '2027-02-26T10:00:00Z'), BUSY, 'the last Friday')
  t.is(levelAt(parsed, '2027-02-19T10:00:00Z'), FREE)
  t.is(levelAt(parsed, '2027-04-30T11:00:00Z'), BUSY, 'the last weekday of April')
  t.is(levelAt(parsed, '2027-04-29T11:00:00Z'), FREE)
  t.is(levelAt(parsed, '2027-06-05T12:00:00Z'), BUSY, 'Saturdays in June')
  t.is(levelAt(parsed, '2027-07-03T12:00:00Z'), FREE)
  t.is(levelAt(parsed, '2030-03-15T06:00:00Z'), MAYBE, 'a birthday, all day, free')
  t.is(levelAt(parsed, '2030-11-28T13:00:00Z'), BUSY, 'the fourth Thursday of November')
  t.is(levelAt(parsed, '2028-08-10T14:00:00Z'), BUSY, 'the tenth of February and August')
  t.is(levelAt(parsed, '2028-03-10T14:00:00Z'), FREE)
})

test('a rule it cannot follow keeps the first time only', (t) => {
  const rules = [
    'FREQ=HOURLY',
    'INTERVAL=2',
    'FREQ=DAILY;BYHOUR=9',
    'FREQ=DAILY;INTERVAL=0',
    'FREQ=DAILY;COUNT=-1',
    'FREQ=DAILY;BYMONTH=13',
    'FREQ=DAILY;BYMONTHDAY=0',
    'FREQ=DAILY;BYSETPOS=x',
    'FREQ=DAILY;BYDAY=XX',
    'FREQ=DAILY;WKST=XX',
    'FREQ=WEEKLY;BYDAY=1MO',
    'FREQ=YEARLY;BYDAY=20MO',
    'FREQ=DAILY;UNTIL=tomorrow'
  ]
  for (const rule of rules) {
    const parsed = ics.parse(
      calendar(vevent('DTSTART:20270105T100000Z', 'DURATION:PT1H', 'RRULE:' + rule)),
      HERE
    )
    t.is(levelAt(parsed, '2027-01-05T10:00:00Z'), BUSY, rule)
    t.is(levelAt(parsed, '2027-01-07T10:00:00Z'), FREE, rule)
  }
})

test('a rule that starts after the time asked about, or ends before it', (t) => {
  const parsed = ics.parse(
    calendar(
      vevent('DTSTART:20270105T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY;COUNT=2'),
      vevent('DTSTART;VALUE=DATE:20270110', 'RRULE:FREQ=WEEKLY;UNTIL=20270117')
    ),
    HERE
  )
  t.is(levelAt(parsed, '2027-01-04T10:00:00Z'), FREE, 'before it starts')
  t.is(levelAt(parsed, '2027-01-06T10:00:00Z'), BUSY)
  t.is(levelAt(parsed, '2027-01-17T08:00:00Z'), BUSY, 'all day, every week, until a date')
  t.is(levelAt(parsed, '2027-01-24T08:00:00Z'), FREE)
})

test('a rule in a VTIMEZONE of its own, odd exceptions, a floating end, days that never come', (t) => {
  const parsed = ics.parse(
    calendar(
      WINDOWS_ZONE,
      vevent(
        'DTSTART;TZID=Eastern Standard Time:20270104T140000',
        'DURATION:PT1H',
        'RRULE:FREQ=DAILY;UNTIL=20270108T190000Z',
        'EXDATE;TZID=Eastern Standard Time:20270105T140000',
        'EXDATE:garbage'
      ),
      vevent('DTSTART:20270201T100000', 'DURATION:PT1H', 'RRULE:FREQ=DAILY;UNTIL=20270202T140000'),
      vevent(
        'DTSTART:20270101T100000Z',
        'DURATION:PT1H',
        'RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30'
      )
    ),
    HERE
  )
  t.is(levelAt(parsed, '2027-01-04T19:00:00Z'), BUSY)
  t.is(levelAt(parsed, '2027-01-05T19:00:00Z'), FREE, 'left out in its own zone')
  t.is(levelAt(parsed, '2027-01-08T19:00:00Z'), BUSY, 'until that instant')
  t.is(levelAt(parsed, '2027-01-09T19:00:00Z'), FREE)
  t.is(levelAt(parsed, '2027-02-02T06:00:00Z'), BUSY, 'floating: until 14:00 here')
  t.is(levelAt(parsed, '2027-02-03T06:00:00Z'), FREE)
  t.is(levelAt(parsed, '2027-01-01T10:00:00Z'), BUSY, 'its first time')
  t.is(levelAt(parsed, '2028-02-29T10:00:00Z'), FREE, 'and no 30 February ever')
})

test('a rule it cannot follow is counted', (t) => {
  const parsed = ics.parse(
    calendar(
      vevent('DTSTART:20270105T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=HOURLY'),
      vevent('DTSTART:20270105T120000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY'),
      vevent('DTSTART:20270105T140000Z', 'DURATION:PT1H')
    ),
    HERE
  )
  t.is(parsed.partial, 1)
  t.absent(
    parsed.events.some((event) => 'partial' in event),
    'only the count is kept'
  )
})

test('extra dates, a byte order mark, zone ids that are object keys', (t) => {
  const BOM = String.fromCharCode(0xfeff)
  const parsed = ics.parse(
    BOM +
      calendar(
        ['BEGIN:VTIMEZONE', 'TZID:__proto__', ...WINDOWS_ZONE.slice(2)],
        vevent(
          'DTSTART:20270105T100000Z',
          'DURATION:PT1H',
          'RDATE:20270108T100000Z,bad',
          'RDATE;VALUE=DATE:20270110'
        ),
        vevent(
          'DTSTART:20270201T100000Z',
          'DURATION:PT1H',
          'RRULE:FREQ=WEEKLY;COUNT=2',
          'RDATE:20270203T100000Z'
        ),
        vevent('DTSTART;TZID=constructor:20270301T100000', 'DURATION:PT1H'),
        vevent('DTSTART;TZID=__proto__:20270302T100000', 'DURATION:PT1H')
      ),
    HERE
  )
  t.is(levelAt(parsed, '2027-01-05T10:00:00Z'), BUSY, 'its own time')
  t.is(levelAt(parsed, '2027-01-08T10:00:00Z'), BUSY, 'an extra date')
  t.is(levelAt(parsed, '2027-01-10T10:00:00Z'), BUSY, 'an extra day, at its start’s time')
  t.is(levelAt(parsed, '2027-01-06T10:00:00Z'), FREE)
  t.is(levelAt(parsed, '2027-02-03T10:00:00Z'), BUSY, 'an extra date beside a rule')
  t.is(levelAt(parsed, '2027-02-08T10:00:00Z'), BUSY)
  t.is(levelAt(parsed, '2027-02-15T10:00:00Z'), FREE)
  t.is(
    levelAt(parsed, '2027-03-01T06:00:00Z'),
    BUSY,
    'an id named like an object key: this person’s zone'
  )
  t.is(levelAt(parsed, '2027-03-02T15:00:00Z'), BUSY, '__proto__ is a zone like any other')
})

test('yearly days across the year, and long counts', (t) => {
  const parsed = ics.parse(
    calendar(
      vevent('DTSTART:20300101T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=YEARLY;BYMONTHDAY=1'),
      vevent('DTSTART:20300107T120000Z', 'DURATION:PT1H', 'RRULE:FREQ=YEARLY;BYDAY=MO'),
      vevent('DTSTART:20100101T060000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY;COUNT=9000'),
      vevent(
        'DTSTART:20270101T140000Z',
        'DURATION:PT1H',
        'RRULE:FREQ=MONTHLY;BYDAY=1MO;BYMONTHDAY=8,9'
      )
    ),
    HERE
  )
  t.is(levelAt(parsed, '2030-02-01T10:00:00Z'), BUSY, 'the first of every month')
  t.is(levelAt(parsed, '2030-03-04T12:00:00Z'), BUSY, 'every Monday of the year')
  t.is(levelAt(parsed, '2030-03-05T12:00:00Z'), FREE)
  t.is(levelAt(parsed, '2030-01-05T06:00:00Z'), BUSY, 'the 7310th of 9000')
  t.is(
    levelAt(parsed, '2027-02-08T14:00:00Z'),
    FREE,
    'an nth weekday with days of the month: first only'
  )
  t.is(parsed.partial, 1)
})
