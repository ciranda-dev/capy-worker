// The end of a meeting and the start of the next one, with no AI. Everything
// here is read from what the room holds, never made up: the agenda's items that nobody got to,
// the recap card a call leaves in the room when it ends, and "Last time", the previous
// occurrence of a recurring meeting. Pure: the account hands over the room's records.
const MAX_PEOPLE = 64 // people one recap names
const MAX_LENGTH = 7 * 24 * 60 * 60 * 1000 // ms: a call lasts a week at most (rules MAX_CALL)
const MAX_PLANNED = 12 * 60 // minutes: a meeting's longest length
const KEY = /^[0-9a-f]{64}$/
const MIN_WORTH = 30000 // a call shorter than this, alone, leaves no recap
// -1, 0 or 1, with no branch of its own: the order of two ids, places or dates
const cmp = (a, b) => (a > b) - (a < b)

const SHOWN = 8 // lines of the notes "Last time" shows
const TASKS_SHOWN = 20
const DECISIONS_SHOWN = 30
const CHECKS_SHOWN = 30
const NOTE_LINE = 200 // characters of one note line shown

// What a recap record says (the facts only the device that wrote it knew at the end of the
// call): { lengthMs, plannedMin (0 when nothing was planned), people: [identity key as hex] }.
// What the call decided, the tasks, the checkboxes and what was left undiscussed are read from
// the room when the card is drawn, so they can't differ from what the room has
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

// Whether a call left anything worth a card: two people were in it, or it ran for a while, or
// someone marked or wrote something in it
function worthRecap({ people, lengthMs, marks = 0 }) {
  return people >= 2 || lengthMs >= MIN_WORTH || marks > 0
}

// A person's vote to move on from the agenda item that is on: which item (its id) and
// which stint of it (`since`, as the agenda's record says it), so a vote for an item that was
// left, or left and come back to, counts for nothing. Returns the vote as it is kept, or null
// when it isn't one
const ITEM = /^[A-Za-z0-9_-]{1,40}$/
function moveOnOf(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const { item, since } = value
  if (typeof item !== 'string' || !ITEM.test(item)) return null
  if (!Number.isSafeInteger(since) || since < 0) return null
  return { item, since }
}

// An agenda's items nobody got to: [{ id, title, minutes }]. A call with no agenda has none
function undiscussedOf(agenda) {
  if (!agenda || !Array.isArray(agenda.items)) return []
  return agenda.items
    .filter((item) => !item.done)
    .map(({ id, title, minutes }) => ({ id, title, minutes }))
}

// The card a call's recap is, from its record and what the room holds of that call:
//   record: { callId, key, at, data: { lengthMs, plannedMin, people } } (the first copy wins)
//   decisions: the room's decision records of the call, tasks: the room's task records,
//   notes: the call's shared-note blocks, agenda: the call's agenda state (or null),
//   title: the meeting's or the minutes' title ('' when there is none), link: { meetingId,
//   occurrence } | null
// → { callId, by, at, title, meetingId, occurrence, lengthMs, plannedMin, people, decisions:
//   [{ id, text, momentMs }], tasks: [{ id, title, owner, due, done }], checks: [{ id, text,
//   done, owner }], undiscussed: [{ id, title, minutes }] }
function recapOf({
  record,
  decisions = [],
  tasks = [],
  notes = [],
  agenda = null,
  title = '',
  link = null,
  hex
}) {
  const { callId, data } = record
  return {
    callId,
    by: hex(record.key),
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

// The agenda the call had, in order: [{ id, title, minutes, owner, done }]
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

// The checkboxes of a call's shared notes that have words in them, in the document's order
function checksOf(blocks) {
  return blocks
    .filter((block) => !block.deleted && block.kind === 'check' && block.text.trim() !== '')
    .sort((a, b) => cmp(a.pos, b.pos) || cmp(a.id, b.id))
    .map(({ id, text, done, owner }) => ({ id, text, done, owner }))
}

// "Last time" for one occurrence of a recurring meeting: what its previous held
// occurrence left in the room.
//   links: the room's call-meeting records [{ callId, meetingId, occurrence }]
//   held: Set of the call ids that left something (people, words or talking)
//   meeting / occurrence: the one that is starting
//   decisions, tasks: the room's records; notesOf(callId) → that call's note blocks;
//   minutesOf(callId) → its minutes object or null; startOf(callId) → ms
// → null when nothing came before it, else { callId, occurrence, startedAt, decisions:
//   [{ id, text, momentMs }], tasks: [{ id, title, owner, due, dueAt, callId, previous }]
//   (still open, the previous occurrence's first), notes: { summary, lines: [{ kind, text,
//   done }], open (checkboxes not ticked), total (checkboxes) } }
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

// The minutes' summary when someone's computer wrote minutes, else ''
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
  recapOf,
  checksOf,
  lastTimeOf
}
