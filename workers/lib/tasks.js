// Tasks: what someone has to do after a call. A person adds one (typed, marked in a call,
// or one the AI found in the call's talk and they added with a click: found.js), and anyone in
// the room edits, assigns, checks off or removes them; each change is a signed record (room.js),
// the newest winning. The minutes' action items are the AI's words and no task by themselves
// (since 1.0.12). Everything here is pure: the account and the tests call it with the room's
// data and a clock.

const { TEXT } = require('./limits') // every limit's number, in one place

const TITLE_MAX = TEXT.taskTitle.max
const OWNER_MAX = TEXT.taskOwner.max
const DUE_MAX = TEXT.taskDue.max
// No time a task names is past the year 3000: a record from further ahead would win every
// edit after it, so the room doesn't take it
const MAX_AT = Date.UTC(3000, 0, 1)
// A line of text: no newlines or other control characters, which would also make two
// records sign the same string
const CONTROL = /[\u0000-\u001f\u007f]/
// '<15-digit ms>-<8 hex>' like a message id, or that of the call it came from + '.<8 hex>'
const TASK_ID = /^\d{15}-[0-9a-f]{8}(\.[0-9a-f]{8})?$/
const CALL_ID = /^\d{15}-[0-9a-f]{8}$/
// A scheduled meeting, or one occurrence of it: '<id>' or '<id>@YYYY-MM-DD'
const MEETING_ID = /^\d{15}-[0-9a-f]{8}(@\d{4}-\d{2}-\d{2})?$/

function isTaskId(id) {
  return typeof id === 'string' && TASK_ID.test(id)
}

function isMeetingId(id) {
  return typeof id === 'string' && MEETING_ID.test(id)
}

// A task change from the view, checked: { id, title, owner, due, dueAt, done, deleted, callId,
// meetingId, momentMs? }. Missing optional fields get their empty value; momentMs is
// there only for a task marked in a call
function taskOf(fields) {
  if (!fields || typeof fields !== 'object') throw new Error('a task must be an object')
  const { id, title, owner = '', due = '', dueAt = 0, done = false, deleted = false } = fields
  const { callId = '', meetingId = '' } = fields
  const momentMs = fields.momentMs ?? null
  if (!isTaskId(id)) throw new Error('id must be a task id')
  if (typeof title !== 'string' || !oneLine(title) || oneLine(title).length > TITLE_MAX) {
    throw new Error(`title must be 1 to ${TITLE_MAX} characters`)
  }
  if (typeof owner !== 'string' || oneLine(owner).length > OWNER_MAX) {
    throw new Error(`owner must be up to ${OWNER_MAX} characters`)
  }
  if (typeof due !== 'string' || oneLine(due).length > DUE_MAX) {
    throw new Error(`due must be up to ${DUE_MAX} characters`)
  }
  if (!isTime(dueAt)) throw new Error('dueAt must be a time or 0')
  if (typeof done !== 'boolean' || typeof deleted !== 'boolean') {
    throw new Error('done and deleted must be true or false')
  }
  if (callId !== '' && !(typeof callId === 'string' && CALL_ID.test(callId))) {
    throw new Error('callId must be a call id or empty')
  }
  if (meetingId !== '' && !isMeetingId(meetingId)) {
    throw new Error('meetingId must be a meeting id or empty')
  }
  // Marked in a call, at ms into it (the call's own clock), so it names its call
  if (momentMs !== null && !(isTaskMoment(momentMs) && callId !== '')) {
    throw new Error('momentMs must be a time in the call it names')
  }
  const task = {
    id,
    title: oneLine(title),
    owner: oneLine(owner),
    due: oneLine(due),
    dueAt,
    done,
    deleted,
    callId,
    meetingId
  }
  if (momentMs !== null) task.momentMs = momentMs
  return task
}

// Whether a task record from the room's log is one this app could have written: apply takes
// nothing else, whoever signed it (a peer may run a modified app)
function isTaskRecord(record) {
  return (
    isTaskId(record.id) &&
    isLine(record.title, 1, TITLE_MAX) &&
    isLine(record.owner, 0, OWNER_MAX) &&
    isLine(record.due, 0, DUE_MAX) &&
    isTime(record.dueAt) &&
    isTime(record.at) &&
    (record.callId === '' || CALL_ID.test(record.callId)) &&
    (record.meetingId === '' || MEETING_ID.test(record.meetingId)) &&
    isMarked(record)
  )
}

// A task marked in a call names the call and a moment in it; one that wasn't has neither
// (older records have no such field: it reads as nothing, null or 0, whichever the decoder says)
function isMarked(record) {
  const moment = record.momentMs
  if (moment === undefined || moment === null || moment === 0) return true
  return isTaskMoment(moment) && record.callId !== ''
}

// A task's moment is 1 ms or more: the record's optional field reads 0 as no value at all
// (Hyperschema skips a falsy optional), so a task never holds one
function isTaskMoment(ms) {
  return isMoment(ms) && ms > 0
}

// ms into a call, which lasts 6 hours at most (rules.MAX_CALL)
const MAX_MOMENT = 6 * 60 * 60 * 1000
function isMoment(ms) {
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= MAX_MOMENT
}

function isLine(text, min, max) {
  return text.length >= min && text.length <= max && text === text.trim() && !CONTROL.test(text)
}

function isTime(ms) {
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= MAX_AT
}

// Spaces, newlines and control characters as one space, none at the ends
function oneLine(text) {
  return text.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()
}

// FNV-1a, 32 bits as 8 hex: a stable short tag for a task's text
function tagOf(text) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

// The same task said twice reads the same: case, accents, spaces and end punctuation aside
function normalTitle(title) {
  return fold(title)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function fold(text) {
  return String(text).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
}

// Who a name in the minutes is: the member whose name it is (or whose first name it is, when
// only one has it), then the same spelled with doubled letters as one (a transcript writes
// Anna for Ana), else the name as said
function ownerFor(name, members) {
  const said = typeof name === 'string' ? oneLine(name).slice(0, OWNER_MAX).trim() : ''
  if (!said) return ''
  for (const spell of [fold, (text) => fold(text).replace(/(\p{L})\1+/gu, '$1')]) {
    const wanted = spell(said)
    const named = members.filter((member) => member.name && spell(member.name) === wanted)
    if (named.length === 1) return named[0].key
    if (named.length > 1) return said
    const first = wanted.split(/\s+/)[0]
    const firsts = members.filter(
      (member) => member.name && spell(member.name).split(/\s+/)[0] === first
    )
    if (firsts.length === 1) return firsts[0].key
    if (firsts.length > 1) return said
  }
  return said
}

// The languages whose weekday and month names a due's words are read with: the app's and those
// Settings offers for speech (renderer/js/ai.js LANGUAGES), as Unicode's CLDR spells them
const LOCALES = [
  ...['en', 'pt', 'es', 'ar'],
  ...['fr', 'de', 'it', 'nl', 'pl', 'ru', 'uk', 'tr', 'ja', 'zh', 'ko', 'hi']
]
const DAY = 86400000
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/
const NEAR = 14 // days: the furthest a day said without a date or a month can be ("Friday")
const FAR = 366 // days: the furthest any due can be
// Scripts written without spaces: a name there is found inside the words
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

// Each weekday's and month's names in those languages, folded: [{ name, weekday } | { name,
// month }]. A name of one letter (Japanese 日 is also "day") or with a digit (10月) is left out:
// digits are read as numbers. A name of two words is also its first one, as people say it
// ("sexta" for "sexta-feira")
let NAMES = null
function namesOf() {
  if (NAMES) return NAMES
  NAMES = []
  const add = (text, fields) => {
    const name = foldName(text)
    if ([...name].length < 2 || /\p{Nd}/u.test(name)) return
    if (!NO_SPACES.test(name) && [...name].length < 3) return // "Mo", "pt": too short to tell
    NAMES.push({ name, ...fields })
    const [first, ...rest] = wordsOf(name)
    if (rest.length > 0 && first.length >= 4) NAMES.push({ name: first, ...fields })
  }
  for (const locale of LOCALES) {
    for (const width of ['long', 'short']) {
      const weekday = new Intl.DateTimeFormat(locale, { weekday: width, timeZone: 'UTC' })
      const month = new Intl.DateTimeFormat(locale, { month: width, timeZone: 'UTC' })
      for (let day = 0; day < 7; day++) {
        add(weekday.format(Date.UTC(2023, 0, 1 + day)), { weekday: day }) // Jan 1 2023: a Sunday
      }
      for (let index = 0; index < 12; index++) {
        add(month.format(Date.UTC(2023, index, 15)), { month: index })
      }
    }
  }
  return NAMES
}

// Lower case, no accents or Arabic marks, one alef, no trailing dots: how names are compared
function foldName(text) {
  return String(text)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670\u0640]/g, '')
    .replace(/[.\u0970]+$/u, '')
    .trim()
}

// The words of a due as names are matched against them: letters (with their marks) and digits
function wordsOf(text) {
  return foldName(text)
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean)
}

// The numbers in some words, in any script's digits (٢٣ is 23)
function numbersOf(text) {
  const out = []
  for (const run of String(text).match(/\p{Nd}+/gu) || []) {
    let value = 0
    for (const char of run) value = value * 10 + digitOf(char)
    out.push(value)
  }
  return out
}

// A decimal digit's value: Unicode puts each script's ten digits in a row, 0 first
function digitOf(char) {
  let first = char.codePointAt(0)
  while (/\p{Nd}/u.test(String.fromCodePoint(first - 1))) first--
  return (char.codePointAt(0) - first) % 10
}

// The day a due "as said" names, as the model read it: `day` (YYYY-MM-DD) is kept only when it is
// a real day from the call's day (`from`, YYYY-MM-DD) to a year after it, and the words that were
// said can name it. A weekday or month the words name, in any language above, must be that day's
// (a word that is both, as "mar", may be either), and a weekday alone names one in the next two
// weeks; otherwise every number in the words must be that day's date, month or year, with its
// date among them; words with no number and no name ("tomorrow", "amanhã", "غدًا") name a day in
// the next two weeks. '' when the words don't hold it: then nobody but a person picks the day
function dueDayOf(said, day, from) {
  const date = dateOfIso(day)
  const start = dateOfIso(from)
  if (date === null || start === null || typeof said !== 'string' || said.trim() === '') return ''
  const ahead = Math.round((date - start) / DAY)
  if (ahead < 0 || ahead > FAR) return ''
  const value = new Date(date)
  const words = wordsOf(said)
  const folded = words.join(' ')
  const spaced = ' ' + folded + ' '
  const options = new Map() // a name's words -> what it may be
  for (const entry of namesOf()) {
    const named = NO_SPACES.test(entry.name)
      ? folded.includes(entry.name)
      : spaced.includes(' ' + wordsOf(entry.name).join(' ') + ' ')
    if (!named) continue
    if (!options.has(entry.name)) options.set(entry.name, [])
    options.get(entry.name).push(entry)
  }
  const fits = (entry) =>
    entry.weekday === undefined
      ? entry.month === value.getUTCMonth()
      : entry.weekday === value.getUTCDay()
  for (const list of options.values()) if (!list.some(fits)) return ''
  const weekdays = [...options.values()].some((list) => list.every((e) => e.month === undefined))
  const months = [...options.values()].some((list) => list.some((e) => e.month !== undefined))
  if (weekdays && !months) return ahead <= NEAR ? day : ''
  const numbers = numbersOf(said)
  if (numbers.length === 0) return months || ahead <= NEAR ? day : ''
  const year = value.getUTCFullYear()
  const parts = [value.getUTCDate(), value.getUTCMonth() + 1, year, year % 100]
  if (!numbers.includes(value.getUTCDate())) return ''
  return numbers.every((number) => parts.includes(number)) ? day : ''
}

// 'YYYY-MM-DD' → that day at 00:00 UTC, in ms, or null when it is no real day
function dateOfIso(text) {
  const match = typeof text === 'string' ? ISO_DAY.exec(text) : null
  if (!match) return null
  const [year, month, date] = [+match[1], +match[2] - 1, +match[3]]
  const value = Date.UTC(year, month, date)
  const back = new Date(value)
  if (back.getUTCMonth() !== month || back.getUTCDate() !== date) return null // February 30
  return value
}

// The day a time is on this computer's clock, as YYYY-MM-DD
function isoDayOf(ms) {
  const date = new Date(ms)
  const pad = (number) => String(number).padStart(2, '0')
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

// When a due day (YYYY-MM-DD) ends on this computer's clock, in ms; 0 for anything else: a due in
// words gets a day only from a person, or from the model's reading of it that dueDayOf checked
function dueAtOf(day) {
  const value = dateOfIso(day)
  if (value === null) return 0
  const date = new Date(value)
  return endOfDay(new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
}

function endOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999).getTime()
}

// Open ones first, the soonest due first (no date last), then the oldest first; done ones
// after, the most recently done first
function sortTasks(tasks) {
  return [...tasks].sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1
    if (a.done) return b.at - a.at
    const due = (task) => task.dueAt || Number.MAX_SAFE_INTEGER
    return due(a) - due(b) || a.at - b.at
  })
}

module.exports = {
  MAX_AT,
  MAX_MOMENT,
  isMoment,
  isLine,
  isTime,
  oneLine,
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
  sortTasks
}
