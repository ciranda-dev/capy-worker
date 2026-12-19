const limits = require('./limits')
const { KEY, isCallId, isElementId, isMs } = require('./rules-ids')

const { TEXT, COUNT, BYTES } = limits

// Scheduled meetings. A meeting: { title, description, date (its first, YYYY-MM-DD),
// time (HH:MM), tz (an IANA zone), minutes (its length), repeat: { freq, days (0 Sunday to
// 6, for weekly ones), until (a date or null) }, agenda, template, cancelled }, its date and
// time in its own zone; workers/lib/schedule.js works out when it happens
const MAX_TITLE = TEXT.meetingTitle.max
const MAX_DESCRIPTION = TEXT.meetingDescription.max
const MIN_LENGTH = 5 // minutes a meeting lasts
const MAX_LENGTH = 12 * 60
const FREQS = ['none', 'daily', 'weekdays', 'weekly', 'biweekly', 'monthly']
const TEMPLATES = ['meeting', 'standup', 'one-on-one', 'interview']
const ANSWERS = ['yes', 'maybe', 'no'] // Going, Maybe, Can't
// An agenda: up to MAX_AGENDA items { id, title, minutes, owner (an identity key or null),
// notes }; in a call each also says whether it's done and how long it ran (spent, ms)
const MAX_AGENDA = COUNT.agendaItems
const MAX_ITEM_TITLE = TEXT.agendaTitle.max
const MAX_ITEM_MINUTES = 240
const MAX_ITEM_NOTES = TEXT.agendaNotes.max
const MAX_RANGE = 400 * 86400000 // ms of meetings asked for at once
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/

// An IANA zone name by its shape alone: apply must not depend on the time zones a runtime
// knows, which differ between versions (schedule.isTimeZone asks Intl, for what the view sends)
const ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/
const MAX_RECORD = BYTES.meeting // characters of a meeting, a change or a call's agenda, as JSON
const FIRST_YEAR = 1970
const LAST_YEAR = 2199

function isDate(date) {
  const match = typeof date === 'string' && DATE.exec(date)
  if (!match) return false
  const [, y, m, d] = match.map(Number)
  if (y < FIRST_YEAR || y > LAST_YEAR) return false
  const day = new Date(Date.UTC(y, m - 1, d))
  return day.getUTCMonth() === m - 1 && day.getUTCDate() === d
}

function isZoneName(tz) {
  return typeof tz === 'string' && tz.length <= 64 && ZONE.test(tz)
}

// What a peer wrote, no bigger than a record of its kind can be
function sized(data, name) {
  if (JSON.stringify(data ?? null).length > MAX_RECORD) {
    throw new Error(`${name} must be up to ${MAX_RECORD} characters as JSON`)
  }
  return data
}

function isTime(time) {
  return typeof time === 'string' && TIME.test(time)
}

function isMeetingId(meetingId) {
  return isCallId(meetingId) // the same shape: '<15-digit time>-<8 hex>'
}

function isAnswer(answer) {
  return ANSWERS.includes(answer)
}

function textOf(value, name, max, required) {
  if (typeof value !== 'string') throw new Error(`${name} must be text`)
  const text = value.trim()
  if (text.length > max || (required && text.length === 0)) {
    throw new Error(`${name} must be ${required ? 1 : 0} to ${max} characters`)
  }
  return text
}

function minutesIn(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be ${min} to ${max} minutes`)
  }
  return value
}

function agendaItemOf({ id, title, minutes = 0, owner = null, notes = '' } = {}) {
  if (!isElementId(id)) throw new Error('an agenda item needs an id')
  return {
    id,
    title: textOf(title, 'an agenda item', MAX_ITEM_TITLE, true),
    minutes: minutesIn(minutes, "an agenda item's length", 0, MAX_ITEM_MINUTES),
    owner: ownerOf(owner),
    notes: textOf(notes, "an agenda item's notes", MAX_ITEM_NOTES, false)
  }
}

function ownerOf(owner) {
  if (owner === null) return null
  if (typeof owner !== 'string' || !KEY.test(owner)) {
    throw new Error('owner must be an identity key')
  }
  return owner
}

function agendaOf(agenda) {
  if (!Array.isArray(agenda) || agenda.length > MAX_AGENDA) {
    throw new Error(`agenda must be up to ${MAX_AGENDA} items`)
  }
  const items = agenda.map(agendaItemOf)
  if (new Set(items.map((item) => item.id)).size !== items.length) {
    throw new Error('agenda items need different ids')
  }
  return items
}

function repeatOf({ freq = 'none', days = [], until = null } = {}, date) {
  if (!FREQS.includes(freq)) throw new Error(`repeat must be one of ${FREQS.join(', ')}`)
  if (!Array.isArray(days) || !days.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)) {
    throw new Error('days must be weekdays, 0 (Sunday) to 6')
  }
  if (until !== null && (!isDate(until) || until < date)) {
    throw new Error('until must be a date from the first one on')
  }
  const weekly = freq === 'weekly' || freq === 'biweekly'
  return {
    freq,
    days: weekly ? [...new Set(days)].sort((a, b) => a - b) : [],
    until: freq === 'none' ? null : until
  }
}

// A meeting from the view, or from a record in the room, as the rest of the app reads one
function meetingOf(data) {
  const {
    title,
    description = '',
    date,
    time,
    tz,
    minutes,
    repeat,
    agenda = [],
    template = 'meeting',
    cancelled = false
  } = sized(data, 'a meeting') || {}
  if (!isDate(date)) throw new Error('date must be YYYY-MM-DD')
  if (!isTime(time)) throw new Error('time must be HH:MM')
  if (!isZoneName(tz)) throw new Error('tz must be a time zone')
  if (!TEMPLATES.includes(template)) {
    throw new Error(`template must be one of ${TEMPLATES.join(', ')}`)
  }
  if (typeof cancelled !== 'boolean') throw new Error('cancelled must be true or false')
  return {
    title: textOf(title, 'title', MAX_TITLE, true),
    description: textOf(description, 'description', MAX_DESCRIPTION, false),
    date,
    time,
    tz,
    minutes: minutesIn(minutes, 'a meeting', MIN_LENGTH, MAX_LENGTH),
    repeat: repeatOf(repeat, date),
    agenda: agendaOf(agenda),
    template,
    cancelled
  }
}

// What changed for one occurrence alone: any of { cancelled, date, time, minutes, title,
// description, agenda }, at least one
function occurrenceChangeOf(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('a change must be an object')
  }
  sized(data, 'a change')
  const change = {}
  if (data.cancelled !== undefined) {
    if (typeof data.cancelled !== 'boolean') throw new Error('cancelled must be true or false')
    change.cancelled = data.cancelled
  }
  if (data.date !== undefined) {
    if (!isDate(data.date)) throw new Error('date must be YYYY-MM-DD')
    change.date = data.date
  }
  if (data.time !== undefined) {
    if (!isTime(data.time)) throw new Error('time must be HH:MM')
    change.time = data.time
  }
  if (data.minutes !== undefined) {
    change.minutes = minutesIn(data.minutes, 'a meeting', MIN_LENGTH, MAX_LENGTH)
  }
  if (data.title !== undefined) change.title = textOf(data.title, 'title', MAX_TITLE, true)
  if (data.description !== undefined) {
    change.description = textOf(data.description, 'description', MAX_DESCRIPTION, false)
  }
  if (data.agenda !== undefined) change.agenda = agendaOf(data.agenda)
  if (Object.keys(change).length === 0) throw new Error('a change must change something')
  return change
}

// Which occurrence of which meeting: { meetingId, occurrence (the date it was scheduled on) }
function meetingRefOf({ meetingId, occurrence } = {}) {
  if (!isMeetingId(meetingId)) throw new Error('meetingId must be a meeting id')
  if (!isDate(occurrence)) throw new Error('occurrence must be YYYY-MM-DD')
  return { meetingId, occurrence }
}

// A daily check-in: what someone did, will do and is stuck on, for one occurrence of a
// meeting. Each answer is a few lines of text (a blocker a line: each can become a task), up to
// MAX_CHECKIN characters and MAX_CHECKIN_LINES lines, none with a control character other than
// the line break, none with space at its ends. The newest change of each person wins
const MAX_CHECKIN = TEXT.checkin.max
const MAX_CHECKIN_LINES = TEXT.checkin.lines
const MAX_CHECKINS = COUNT.checkinsPerMeeting // occurrences of one meeting a person can have a check-in for
const CHECKIN_FIELDS = ['yesterday', 'today', 'blockers']
const CHECKIN_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f]/

function isCheckinText(text) {
  return (
    typeof text === 'string' &&
    text.length <= MAX_CHECKIN &&
    text === text.trim() &&
    !CHECKIN_CONTROL.test(text) &&
    text.split('\n').length <= MAX_CHECKIN_LINES
  )
}

// What the view sends is tidied (line breaks, space around each line, no blank line); what `apply` reads must
// already be (isCheckinText)
function checkinOf({ meetingId, occurrence, ...answers } = {}) {
  meetingRefOf({ meetingId, occurrence })
  const checkin = { meetingId, occurrence }
  for (const field of CHECKIN_FIELDS) {
    const value = answers[field] ?? ''
    if (typeof value !== 'string') throw new Error(`${field} must be text`)
    const text = value
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/[\t ]+/g, ' ').trim())
      .filter((line) => line !== '') // a line is a point: no blank ones
      .join('\n')
      .trim()
    if (!isCheckinText(text)) {
      throw new Error(
        `${field} must be up to ${MAX_CHECKIN} characters and ${MAX_CHECKIN_LINES} lines`
      )
    }
    checkin[field] = text
  }
  return checkin
}

// A call's agenda as it goes: its items, each done or not and how long it ran so far,
// which one is on (-1 before the first) and since when (ms, the clock of who moved it)
function callAgendaOf(data) {
  const { items, current = -1, since = 0 } = sized(data, "a call's agenda") || {}
  const agenda = agendaOf(items)
  const state = agenda.map((item, i) => {
    const { done = false, spent = 0 } = items[i]
    if (typeof done !== 'boolean') throw new Error('done must be true or false')
    if (!isMs(spent)) throw new Error('spent must be a time in the call')
    return { ...item, done, spent }
  })
  if (!Number.isInteger(current) || current < -1 || current >= state.length) {
    throw new Error('current must be an item of the agenda, or -1')
  }
  if (!Number.isSafeInteger(since) || since < 0) throw new Error('since must be a time')
  return { items: state, current, since }
}

// A span of time the view asks meetings for: { from, to }, instants, up to MAX_RANGE apart
function rangeOf({ from, to } = {}) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from) {
    throw new Error('from and to must be times, to after from')
  }
  if (to - from > MAX_RANGE) throw new Error('a range must be up to 400 days')
  return { from, to }
}

module.exports = {
  MAX_TITLE,
  MAX_DESCRIPTION,
  MIN_LENGTH,
  MAX_LENGTH,
  FREQS,
  TEMPLATES,
  ANSWERS,
  MAX_AGENDA,
  MAX_ITEM_TITLE,
  MAX_ITEM_MINUTES,
  MAX_ITEM_NOTES,
  MAX_RANGE,
  DATE,
  TIME,
  ZONE,
  MAX_RECORD,
  FIRST_YEAR,
  LAST_YEAR,
  isDate,
  isZoneName,
  sized,
  isTime,
  isMeetingId,
  isAnswer,
  textOf,
  minutesIn,
  agendaItemOf,
  ownerOf,
  agendaOf,
  repeatOf,
  meetingOf,
  occurrenceChangeOf,
  meetingRefOf,
  MAX_CHECKIN,
  MAX_CHECKIN_LINES,
  MAX_CHECKINS,
  CHECKIN_FIELDS,
  CHECKIN_CONTROL,
  isCheckinText,
  checkinOf,
  callAgendaOf,
  rangeOf
}
