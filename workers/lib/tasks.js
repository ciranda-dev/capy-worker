const { TEXT } = require('./limits')

const TITLE_MAX = TEXT.taskTitle.max
const OWNER_MAX = TEXT.taskOwner.max
const DUE_MAX = TEXT.taskDue.max
// a record dated further ahead would win every later edit, so the room refuses it
const MAX_AT = Date.UTC(3000, 0, 1)
// control characters would make two records sign the same string
const CONTROL = /[\u0000-\u001f\u007f]/
const TASK_ID = /^\d{15}-[0-9a-f]{8}(\.[0-9a-f]{8})?$/
const CALL_ID = /^\d{15}-[0-9a-f]{8}$/
const MEETING_ID = /^\d{15}-[0-9a-f]{8}(@\d{4}-\d{2}-\d{2})?$/

function isTaskId(id) {
  return typeof id === 'string' && TASK_ID.test(id)
}

function isMeetingId(id) {
  return typeof id === 'string' && MEETING_ID.test(id)
}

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

function isMarked(record) {
  const moment = record.momentMs
  if (moment === undefined || moment === null || moment === 0) return true
  return isTaskMoment(moment) && record.callId !== ''
}

// Hyperschema skips a falsy optional, so a moment of 0 would read as no value
function isTaskMoment(ms) {
  return isMoment(ms) && ms > 0
}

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

function oneLine(text) {
  return text.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()
}

function tagOf(text) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function normalTitle(title) {
  return fold(title)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function fold(text) {
  return String(text).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
}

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

const LOCALES = [
  ...['en', 'pt', 'es', 'ar'],
  ...['fr', 'de', 'it', 'nl', 'pl', 'ru', 'uk', 'tr', 'ja', 'zh', 'ko', 'hi']
]
const DAY = 86400000
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/
const NEAR = 14
const FAR = 366
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

let NAMES = null
function namesOf() {
  if (NAMES) return NAMES
  NAMES = []
  const add = (text, fields) => {
    const name = foldName(text)
    if ([...name].length < 2 || /\p{Nd}/u.test(name)) return
    if (!NO_SPACES.test(name) && [...name].length < 3) return
    NAMES.push({ name, ...fields })
    const [first, ...rest] = wordsOf(name)
    if (rest.length > 0 && first.length >= 4) NAMES.push({ name: first, ...fields })
  }
  for (const locale of LOCALES) {
    for (const width of ['long', 'short']) {
      const weekday = new Intl.DateTimeFormat(locale, { weekday: width, timeZone: 'UTC' })
      const month = new Intl.DateTimeFormat(locale, { month: width, timeZone: 'UTC' })
      for (let day = 0; day < 7; day++) {
        add(weekday.format(Date.UTC(2023, 0, 1 + day)), { weekday: day })
      }
      for (let index = 0; index < 12; index++) {
        add(month.format(Date.UTC(2023, index, 15)), { month: index })
      }
    }
  }
  return NAMES
}

function foldName(text) {
  return String(text)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670\u0640]/g, '')
    .replace(/[.\u0970]+$/u, '')
    .trim()
}

function wordsOf(text) {
  return foldName(text)
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean)
}

function numbersOf(text) {
  const out = []
  for (const run of String(text).match(/\p{Nd}+/gu) || []) {
    let value = 0
    for (const char of run) value = value * 10 + digitOf(char)
    out.push(value)
  }
  return out
}

function digitOf(char) {
  let first = char.codePointAt(0)
  while (/\p{Nd}/u.test(String.fromCodePoint(first - 1))) first--
  return (char.codePointAt(0) - first) % 10
}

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
  const options = new Map()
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

function dateOfIso(text) {
  const match = typeof text === 'string' ? ISO_DAY.exec(text) : null
  if (!match) return null
  const [year, month, date] = [+match[1], +match[2] - 1, +match[3]]
  const value = Date.UTC(year, month, date)
  const back = new Date(value)
  if (back.getUTCMonth() !== month || back.getUTCDate() !== date) return null
  return value
}

function isoDayOf(ms) {
  const date = new Date(ms)
  const pad = (number) => String(number).padStart(2, '0')
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

function dueAtOf(day) {
  const value = dateOfIso(day)
  if (value === null) return 0
  const date = new Date(value)
  return endOfDay(new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
}

function endOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999).getTime()
}

function sortTasks(tasks) {
  return [...tasks].sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1
    if (a.done) return b.at - a.at
    const due = (task) => task.dueAt || Number.MAX_SAFE_INTEGER
    return due(a) - due(b) || a.at - b.at
  })
}

function assigns(current, task) {
  return task.owner !== '' && (!current || current.deleted || current.owner !== task.owner)
}

function commitmentsOf(tasks, me, people) {
  const owe = []
  const owed = []
  for (const task of tasks) {
    const from = task.assignedBy || task.by
    if (task.owner === me) owe.push({ ...task, with: from === me ? null : from })
    else if (from === me && people.includes(task.owner)) owed.push({ ...task, with: task.owner })
  }
  return { owe, owed }
}

module.exports = {
  MAX_AT,
  assigns,
  commitmentsOf,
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
