const MAX_PEOPLE = 64
const MAX_LENGTH = 7 * 24 * 60 * 60 * 1000
const MAX_PLANNED = 12 * 60
const KEY = /^[0-9a-f]{64}$/
const MIN_WORTH = 30000
const cmp = (a, b) => (a > b) - (a < b)

const SHOWN = 8
const TASKS_SHOWN = 20
const DECISIONS_SHOWN = 30
const CHECKS_SHOWN = 30
const NOTE_LINE = 200

function recapDataOf(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('a recap must be an object')
  }
  const { lengthMs, plannedMin, people } = data
  if (!Number.isSafeInteger(lengthMs) || lengthMs < 0 || lengthMs > MAX_LENGTH) {
    throw new Error('lengthMs must be a time in the call')
  }
  if (!Number.isInteger(plannedMin) || plannedMin < 0 || plannedMin > MAX_PLANNED) {
    throw new Error('plannedMin must be minutes')
  }
  if (!Array.isArray(people) || people.length > MAX_PEOPLE) {
    throw new Error(`people must be up to ${MAX_PEOPLE} identity keys`)
  }
  if (!people.every((key) => typeof key === 'string' && KEY.test(key))) {
    throw new Error('people must be identity keys')
  }
  if (new Set(people).size !== people.length) throw new Error('people must be different')
  return { lengthMs, plannedMin, people: [...people] }
}

function worthRecap({ people, lengthMs, marks = 0 }) {
  return people >= 2 || lengthMs >= MIN_WORTH || marks > 0
}

const ITEM = /^[A-Za-z0-9_-]{1,40}$/
function moveOnOf(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const { item, since } = value
  if (typeof item !== 'string' || !ITEM.test(item)) return null
  if (!Number.isSafeInteger(since) || since < 0) return null
  return { item, since }
}

function undiscussedOf(agenda) {
  if (!agenda || !Array.isArray(agenda.items)) return []
  return agenda.items
    .filter((item) => !item.done)
    .map(({ id, title, minutes }) => ({ id, title, minutes }))
}

function hostOf({ link, meetings = [], attendance = [] }) {
  const organizer = link && meetings.find((item) => item.id === link.meetingId)?.organizer
  if (organizer && attendance.some((item) => item.key === organizer)) return organizer
  const first = [...attendance].sort((a, b) => a.joinedMs - b.joinedMs || cmp(a.key, b.key))[0]
  return first ? first.key : null
}

function recapOf({
  record,
  decisions = [],
  tasks = [],
  notes = [],
  agenda = null,
  title = '',
  link = null,
  host = null,
  hex
}) {
  const { callId, data } = record
  return {
    callId,
    by: hex(record.key),
    host,
    at: record.at,
    title,
    meetingId: link ? link.meetingId : null,
    occurrence: link ? link.occurrence : null,
    lengthMs: data.lengthMs,
    plannedMin: data.plannedMin,
    people: data.people,
    decisions: decisions
      .filter((item) => item.callId === callId && !item.deleted && item.text !== '')
      .sort((a, b) => a.momentMs - b.momentMs || cmp(a.id, b.id))
      .slice(0, DECISIONS_SHOWN)
      .map(({ id, text, momentMs }) => ({ id, text, momentMs })),
    tasks: tasks
      .filter((item) => item.callId === callId && !item.deleted)
      .sort((a, b) => cmp(a.id, b.id))
      .slice(0, TASKS_SHOWN)
      .map(({ id, title: name, owner, due, done }) => ({ id, title: name, owner, due, done })),
    checks: checksOf(notes).slice(0, CHECKS_SHOWN),
    agenda: itemsOf(agenda),
    undiscussed: undiscussedOf(agenda)
  }
}

function itemsOf(agenda) {
  if (!agenda || !Array.isArray(agenda.items)) return []
  return agenda.items.map(({ id, title, minutes, owner, done }) => ({
    id,
    title,
    minutes,
    owner,
    done
  }))
}

function checksOf(blocks) {
  return blocks
    .filter((block) => !block.deleted && block.kind === 'check' && block.text.trim() !== '')
    .sort((a, b) => cmp(a.pos, b.pos) || cmp(a.id, b.id))
    .map(({ id, text, done, owner }) => ({ id, text, done, owner }))
}

function lastTimeOf({
  links,
  held,
  meetingId,
  occurrence,
  decisions,
  tasks,
  notesOf,
  minutesOf,
  startOf
}) {
  const earlier = links
    .filter(
      (link) =>
        link.meetingId === meetingId && link.occurrence < occurrence && held.has(link.callId)
    )
    .sort((a, b) => cmp(b.occurrence, a.occurrence) || cmp(b.callId, a.callId))
  if (earlier.length === 0) return null
  const last = earlier[0]
  const callIds = new Set(earlier.map((link) => link.callId))
  const refs = new Set(earlier.map((link) => link.meetingId + '@' + link.occurrence))
  const previous = new Set(
    earlier.filter((link) => link.occurrence === last.occurrence).map((link) => link.callId)
  )
  const blocks = notesOf(last.callId).filter((block) => !block.deleted && block.text.trim() !== '')
  const checks = blocks.filter((block) => block.kind === 'check')
  const minutes = minutesOf(last.callId)
  return {
    callId: last.callId,
    occurrence: last.occurrence,
    startedAt: startOf(last.callId),
    decisions: decisions
      .filter((item) => previous.has(item.callId) && !item.deleted && item.text !== '')
      .sort((a, b) => a.momentMs - b.momentMs || cmp(a.id, b.id))
      .slice(0, DECISIONS_SHOWN)
      .map(({ id, text, momentMs }) => ({ id, text, momentMs })),
    tasks: tasks
      .filter(
        (item) =>
          !item.done && !item.deleted && (callIds.has(item.callId) || refs.has(item.meetingId))
      )
      .map((item) => ({ ...item, previous: previous.has(item.callId) }))
      .sort((a, b) => Number(b.previous) - Number(a.previous) || cmp(a.id, b.id))
      .slice(0, TASKS_SHOWN)
      .map(({ id, title, owner, due, dueAt, callId, previous: was }) => ({
        id,
        title,
        owner,
        due,
        dueAt,
        callId,
        previous: was
      })),
    notes: {
      summary: summaryOf(minutes),
      lines: blocks
        .sort((a, b) => cmp(a.pos, b.pos) || cmp(a.id, b.id))
        .slice(0, SHOWN)
        .map(({ kind, text, done }) => ({ kind, text: text.slice(0, NOTE_LINE), done })),
      open: checks.filter((block) => !block.done).length,
      total: checks.length
    }
  }
}

function summaryOf(minutes) {
  return minutes && typeof minutes.summary === 'string' ? minutes.summary.slice(0, 600) : ''
}

module.exports = {
  MAX_PEOPLE,
  MIN_WORTH,
  recapDataOf,
  moveOnOf,
  worthRecap,
  undiscussedOf,
  hostOf,
  recapOf,
  checksOf,
  lastTimeOf
}
