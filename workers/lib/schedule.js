// Scheduled meetings: when a meeting happens, worked out the same way on every device
// from what the room keeps — its first date and time in its own time zone, its length and how
// it repeats, plus the changes to single occurrences — and the .ics a calendar app imports.
// An occurrence is named by the date it was scheduled on (YYYY-MM-DD, in the meeting's zone),
// and keeps that name when it's moved. Pure: no clock but the `now` passed in; time zones come
// from Intl, which Bare and Node both carry in full.

const b4a = require('b4a')
const { isZoneName } = require('./rules')

const DAY = 86400000
const MAX_OCCURRENCES = 500 // in one answer: a daily meeting over a year and then some
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

const MAX_FORMATTERS = 64 // zones kept ready; rooms name a few, a peer could name many
const formatters = new Map() // time zone -> Intl.DateTimeFormat

function formatterOf(tz) {
  let format = formatters.get(tz)
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
    if (formatters.size >= MAX_FORMATTERS) formatters.clear()
    formatters.set(tz, format)
  }
  return format
}

// The wall clock in a zone at instant t: { y, m, d, h, mi, s }
function wallOf(t, tz) {
  const parts = {}
  for (const { type, value } of formatterOf(tz).formatToParts(new Date(t))) parts[type] = value
  return {
    y: Number(parts.year),
    m: Number(parts.month),
    d: Number(parts.day),
    h: Number(parts.hour) % 24,
    mi: Number(parts.minute),
    s: Number(parts.second)
  }
}

// How far ahead of UTC the zone is at instant t, in ms
function offsetAt(t, tz) {
  const whole = t - (((t % 1000) + 1000) % 1000)
  const w = wallOf(whole, tz)
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s) - whole
}

// Whether a string is a time zone this runtime knows
function isTimeZone(tz) {
  if (!isZoneName(tz)) return false
  try {
    formatterOf(tz)
    return true
  } catch {
    return false
  }
}

// A local date and time in a zone → the instant. A time that doesn't exist (the hour skipped
// when the clocks go forward) moves on by the gap, as calendars do; one that happens twice (the
// hour repeated when they go back) is the first of the two
function zonedTime(date, time, tz) {
  const [y, m, d] = date.split('-').map(Number)
  const [h, mi] = time.split(':').map(Number)
  const wall = Date.UTC(y, m - 1, d, h, mi)
  // The zone's offsets a day either side: the clocks never change twice in a day
  const candidates = [wall - offsetAt(wall - DAY, tz), wall - offsetAt(wall + DAY, tz)]
  const valid = candidates.filter((t) => t + offsetAt(t, tz) === wall)
  return valid.length > 0 ? Math.min(...valid) : Math.max(...candidates)
}

// The local date (YYYY-MM-DD) and time (HH:MM) of an instant in a zone
function localDateOf(t, tz) {
  const w = wallOf(t, tz)
  return w.y + '-' + pad(w.m) + '-' + pad(w.d)
}

function localTimeOf(t, tz) {
  const w = wallOf(t, tz)
  return pad(w.h) + ':' + pad(w.mi)
}

function pad(n) {
  return String(n).padStart(2, '0')
}

// Calendar dates as day numbers (days since 1970-01-01), zone-free
function dayOf(date) {
  const [y, m, d] = date.split('-').map(Number)
  return Date.UTC(y, m - 1, d) / DAY
}

function dateOf(day) {
  const t = new Date(day * DAY)
  return t.getUTCFullYear() + '-' + pad(t.getUTCMonth() + 1) + '-' + pad(t.getUTCDate())
}

function weekdayOf(day) {
  return (((day + 4) % 7) + 7) % 7 // 1970-01-01 was a Thursday
}

// The weekdays a weekly meeting happens on: the ones it names, else its first date's
function daysOf(meeting) {
  const days = meeting.repeat.days
  return Array.isArray(days) && days.length > 0 ? days : [weekdayOf(dayOf(meeting.date))]
}

// Whether the series has an occurrence on a local day number. The first date always is one,
// as in iCalendar, where DTSTART counts whatever the rule says
function happensOn(meeting, day) {
  const start = dayOf(meeting.date)
  if (day < start || day > lastDayOf(meeting)) return false
  if (day === start) return true
  const weekday = weekdayOf(day)
  switch (meeting.repeat.freq) {
    case 'daily':
      return true
    case 'weekdays':
      return weekday >= 1 && weekday <= 5
    case 'weekly':
      return daysOf(meeting).includes(weekday)
    case 'biweekly': {
      // Weeks start on Monday (iCalendar's default WKST), counted from the first date's week
      const monday = (d) => d - ((weekdayOf(d) + 6) % 7)
      const weeks = (monday(day) - monday(start)) / 7
      return weeks % 2 === 0 && daysOf(meeting).includes(weekday)
    }
    case 'monthly':
      return new Date(day * DAY).getUTCDate() === new Date(start * DAY).getUTCDate()
    default:
      return false // 'none': only its first date
  }
}

// The series' last possible day: its first for a single meeting, else the day it repeats until
function lastDayOf(meeting) {
  if (meeting.repeat.freq === 'none') return dayOf(meeting.date)
  return meeting.repeat.until ? dayOf(meeting.repeat.until) : Infinity
}

// Whether `occurrence` (a YYYY-MM-DD) is one of the series' dates
function isOccurrenceOf(meeting, occurrence) {
  return typeof occurrence === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(occurrence)
    ? happensOn(meeting, dayOf(occurrence))
    : false
}

// One occurrence as it happens: its own date and time if it was moved, its own title,
// length and agenda if those were changed for it alone
function instanceOf(meeting, occurrence, change) {
  const date = change?.date ?? occurrence
  const time = change?.time ?? meeting.time
  const minutes = change?.minutes ?? meeting.minutes
  const start = zonedTime(date, time, meeting.tz)
  return {
    occurrence,
    start,
    end: start + minutes * 60000,
    date,
    time,
    minutes,
    title: change?.title ?? meeting.title,
    description: change?.description ?? meeting.description,
    agenda: change?.agenda ?? meeting.agenda,
    cancelled: !!(meeting.cancelled || change?.cancelled),
    changed: change !== null
  }
}

// The occurrences that overlap [from, to) (instants), by start: moved ones where they went,
// cancelled ones flagged `cancelled`. changes: { [occurrence]: what changed for it alone }
function occurrences(meeting, changes, { from, to }) {
  const list = []
  const seen = new Set()
  // Local days that could hold one: the meeting's length before `from`, a day either side
  const first = dayOf(localDateOf(from - meeting.minutes * 60000, meeting.tz)) - 1
  const last = Math.min(dayOf(localDateOf(to, meeting.tz)) + 1, lastDayOf(meeting))
  for (let day = Math.max(first, dayOf(meeting.date)); day <= last; day++) {
    if (list.length >= MAX_OCCURRENCES) break
    if (!happensOn(meeting, day)) continue
    const occurrence = dateOf(day)
    seen.add(occurrence)
    list.push(instanceOf(meeting, occurrence, changes[occurrence] ?? null))
  }
  // Moved in from a day outside the window
  for (const [occurrence, change] of Object.entries(changes)) {
    if (seen.has(occurrence) || !change?.date || !isOccurrenceOf(meeting, occurrence)) continue
    list.push(instanceOf(meeting, occurrence, change))
  }
  return list.filter((item) => item.end > from && item.start < to).sort((a, b) => a.start - b.start)
}

// The next occurrence that isn't over and isn't cancelled, looking up to `days` ahead; null
// when there's none (cancelled, ended, or too far off)
function nextOccurrence(meeting, changes, now, { days = 400 } = {}) {
  if (meeting.cancelled) return null
  const items = occurrences(meeting, changes, { from: now, to: now + days * DAY })
  return items.find((item) => !item.cancelled) ?? null
}

// ---- .ics (RFC 5545)

// A text value: backslashes, commas, semicolons and line breaks escaped, other control
// characters dropped, so text from a peer never starts a line of its own
function icsText(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(CONTROL, '')
}

const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/g

// A content line folded at 75 octets, the next pieces starting with a space
function fold(line) {
  const bytes = b4a.byteLength(line)
  if (bytes <= 75) return line
  const out = []
  let piece = ''
  let size = 0
  for (const char of line) {
    const n = b4a.byteLength(char)
    if (size + n > (out.length === 0 ? 75 : 74)) {
      out.push(piece)
      piece = ''
      size = 0
    }
    piece += char
    size += n
  }
  out.push(piece)
  return out.join('\r\n ')
}

function utcStamp(t) {
  return new Date(t)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
}

function localStamp(date, time) {
  return date.replace(/-/g, '') + 'T' + time.replace(':', '') + '00'
}

function offsetText(ms) {
  const sign = ms < 0 ? '-' : '+'
  const minutes = Math.abs(ms) / 60000
  return sign + pad(Math.floor(minutes / 60)) + pad(minutes % 60)
}

// The instants the zone's offset changes in [from, to): [{ at, from, to }] (offsets in ms),
// found day by day and narrowed to the minute
function transitionsOf(tz, from, to) {
  const list = []
  let before = offsetAt(from, tz)
  for (let t = from + DAY; t <= to; t += DAY) {
    const after = offsetAt(t, tz)
    if (after === before) continue
    let low = t - DAY
    let high = t
    while (high - low > 60000) {
      const mid = low + Math.floor((high - low) / 2)
      if (offsetAt(mid, tz) === before) low = mid
      else high = mid
    }
    // The clocks change on a whole minute, the last one before `high`
    list.push({ at: high - (high % 60000), from: before, to: after })
    before = after
  }
  return list
}

// The zone as iCalendar describes one: its offsets around the meeting's years, each change
// as an observance starting at its local time before the change
function vtimezone(tz, fromYear, years) {
  const from = Date.UTC(fromYear, 0, 1)
  const to = Date.UTC(fromYear + years, 0, 1)
  const changes = transitionsOf(tz, from, to)
  const offsets = [offsetAt(from, tz), ...changes.map((c) => c.to)]
  const standard = Math.min(...offsets)
  const kind = (offset) => (offset > standard ? 'DAYLIGHT' : 'STANDARD')
  const lines = ['BEGIN:VTIMEZONE', 'TZID:' + tz]
  const first = offsetAt(from, tz)
  lines.push(
    'BEGIN:' + kind(first),
    'DTSTART:19700101T000000',
    'TZOFFSETFROM:' + offsetText(first),
    'TZOFFSETTO:' + offsetText(first),
    'END:' + kind(first)
  )
  for (const change of changes) {
    const local = change.at + change.from
    lines.push(
      'BEGIN:' + kind(change.to),
      'DTSTART:' + utcStamp(local).replace('Z', ''),
      'TZOFFSETFROM:' + offsetText(change.from),
      'TZOFFSETTO:' + offsetText(change.to),
      'END:' + kind(change.to)
    )
  }
  lines.push('END:VTIMEZONE')
  return lines
}

// The repeat rule, or null for a single meeting
function rruleOf(meeting) {
  const { freq, until } = meeting.repeat
  const days = () =>
    daysOf(meeting)
      .map((d) => WEEKDAYS[d])
      .join(',')
  let rule = null
  if (freq === 'daily') rule = 'FREQ=DAILY'
  else if (freq === 'weekdays') rule = 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'
  else if (freq === 'weekly') rule = 'FREQ=WEEKLY;BYDAY=' + days()
  else if (freq === 'biweekly') rule = 'FREQ=WEEKLY;INTERVAL=2;BYDAY=' + days()
  else if (freq === 'monthly') rule = 'FREQ=MONTHLY;BYMONTHDAY=' + Number(meeting.date.slice(8))
  if (rule && until) {
    // With a TZID start, UNTIL is in UTC: the end of that day in the meeting's zone
    rule += ';UNTIL=' + utcStamp(zonedTime(until, '23:59', meeting.tz) + 59000)
  }
  return rule
}

// What the event says: the description, then the agenda, then who organizes and who's going
function descriptionOf(item, { organizer, going, names }) {
  const parts = []
  if (item.description) parts.push(item.description)
  if (item.agenda.length > 0) {
    parts.push(
      'Agenda:\n' +
        item.agenda
          .map((entry, i) => {
            const owner = entry.owner ? names[entry.owner] || '' : ''
            const extra = [entry.minutes ? entry.minutes + ' min' : '', owner]
            const tail = extra.filter(Boolean).join(', ')
            return i + 1 + '. ' + entry.title + (tail ? ' (' + tail + ')' : '')
          })
          .join('\n')
    )
  }
  if (organizer) parts.push('Organizer: ' + organizer.name)
  if (going.length > 0) parts.push('Going: ' + going.map((p) => p.name).join(', '))
  return parts.join('\n\n')
}

// One VEVENT's lines
function eventOf(meeting, item, opts) {
  const { uid, now, room, organizer, attendees, names, rule, exdates, recurrenceId } = opts
  const lines = [
    'BEGIN:VEVENT',
    'UID:' + uid,
    'DTSTAMP:' + utcStamp(now),
    'DTSTART;TZID=' + meeting.tz + ':' + localStamp(item.date, item.time)
  ]
  if (recurrenceId) lines.push('RECURRENCE-ID;TZID=' + meeting.tz + ':' + recurrenceId)
  lines.push('DURATION:PT' + item.minutes + 'M')
  if (rule) lines.push('RRULE:' + rule)
  for (const exdate of exdates || []) lines.push('EXDATE;TZID=' + meeting.tz + ':' + exdate)
  lines.push('SUMMARY:' + icsText(item.title))
  const going = attendees.filter((person) => person.answer === 'yes')
  const description = descriptionOf(item, { organizer, going, names })
  if (description) lines.push('DESCRIPTION:' + icsText(description))
  if (room) lines.push('LOCATION:' + icsText('Capy · ' + room))
  if (organizer) {
    lines.push('ORGANIZER;CN=' + icsParam(organizer.name) + ':urn:capy:' + organizer.key)
  }
  for (const person of attendees) {
    const status = { yes: 'ACCEPTED', maybe: 'TENTATIVE', no: 'DECLINED' }[person.answer]
    lines.push(
      'ATTENDEE;CN=' + icsParam(person.name) + ';PARTSTAT=' + status + ':urn:capy:' + person.key
    )
  }
  lines.push('STATUS:' + (item.cancelled ? 'CANCELLED' : 'CONFIRMED'), 'END:VEVENT')
  return lines
}

// A parameter value: quoted when it holds what would end it, quotes and control characters
// (line breaks included) dropped
function icsParam(value) {
  const text = String(value)
    .replace(/"/g, '')
    .replace(/[\r\n\t]/g, ' ')
    .replace(CONTROL, '')
  return /[;:,]/.test(text) ? '"' + text + '"' : text
}

// The .ics of a meeting: the series with its repeat rule, its cancelled dates and its moved
// or changed occurrences; or, with `occurrence`, that one alone. organizer/attendees:
// { key, name } (attendees with their `answer`: 'yes' | 'maybe' | 'no'); names: { [key]: name }
// for the agenda's owners
function icsOf(meeting, changes, opts) {
  const {
    id,
    now,
    room = '',
    organizer = null,
    attendees = [],
    names = {},
    occurrence = null
  } = opts
  const startYear = Number((occurrence ?? meeting.date).slice(0, 4))
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Capy//Meetings//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    ...vtimezone(meeting.tz, startYear, 4)
  ]
  const common = { now, room, organizer, attendees, names }
  if (occurrence) {
    const item = instanceOf(meeting, occurrence, changes[occurrence] ?? null)
    lines.push(...eventOf(meeting, item, { ...common, uid: id + '-' + occurrence + '@capy' }))
  } else {
    const rule = rruleOf(meeting)
    // A single meeting is its one occurrence, changed or not
    const series = instanceOf(meeting, meeting.date, rule ? null : (changes[meeting.date] ?? null))
    const exdates = []
    const moved = []
    for (const [date, change] of Object.entries(changes).sort()) {
      if (!rule || !isOccurrenceOf(meeting, date)) continue
      if (change?.cancelled) exdates.push(localStamp(date, meeting.time))
      else moved.push([date, change])
    }
    const uid = id + '@capy'
    lines.push(...eventOf(meeting, series, { ...common, uid, rule, exdates }))
    for (const [date, change] of moved) {
      const item = instanceOf(meeting, date, change)
      const recurrenceId = localStamp(date, meeting.time)
      lines.push(...eventOf(meeting, item, { ...common, uid, recurrenceId }))
    }
  }
  lines.push('END:VCALENDAR')
  return lines.map(fold).join('\r\n') + '\r\n'
}

module.exports = {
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
}
