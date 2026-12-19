// Decisions: what someone in a call marks as decided, at a moment of the call's own clock
// (ms since it began) with a line they type or leave empty. A decision belongs to its meeting,
// which is its call (a scheduled meeting's occurrence is linked to the call): the room's
// Decisions log lists them meeting by meeting. Anyone in the call marks one, nobody has more
// say than another, and only its author edits or withdraws it. Each is a signed record
// (room.js) and `apply` checks it with what is here. Pure: the account and the tests call it
// with the room's data.
const b4a = require('b4a')
const { isLine, isMoment, isTime, oneLine, isTaskId } = require('./tasks')
const { titleOf } = require('./series')
const { isCallId } = require('./rules')

const { TEXT, COUNT } = require('./limits') // every limit's number, in one place

const TEXT_MAX = TEXT.decision.max
const PER_CALL = COUNT.decisionsPerCall // decisions one person has in one call, withdrawn ones included
const SHOWN = 2000 // decisions the log lists, the newest meetings first

function isDecisionId(id) {
  return isTaskId(id) && !id.includes('.')
}

// A decision from the view, checked: { id, callId, text, momentMs, deleted }. The text may be
// empty (the moment is what was marked); a withdrawn one keeps none
function decisionOf(fields) {
  if (!fields || typeof fields !== 'object') throw new Error('a decision must be an object')
  const { id, callId, text = '', momentMs, deleted = false } = fields
  if (!isDecisionId(id)) throw new Error('id must be a decision id')
  if (!isCallId(callId)) throw new Error('callId must be a call id')
  if (typeof text !== 'string' || oneLine(text).length > TEXT_MAX) {
    throw new Error(`text must be up to ${TEXT_MAX} characters`)
  }
  if (!isMoment(momentMs)) throw new Error('momentMs must be a time in the call')
  if (typeof deleted !== 'boolean') throw new Error('deleted must be true or false')
  return { id, callId, text: deleted ? '' : oneLine(text), momentMs, deleted }
}

// Whether a decision record from the room's log is one this app could have written: apply
// takes nothing else, whoever signed it (a peer may run a modified app)
function isDecisionRecord(record) {
  return (
    isDecisionId(record.id) &&
    isCallId(record.callId) &&
    isLine(record.text, 0, TEXT_MAX) &&
    isMoment(record.momentMs) &&
    typeof record.deleted === 'boolean' &&
    (!record.deleted || record.text === '') &&
    isTime(record.at)
  )
}

// What a decision record may become: `current` is the room's record under the same call and
// id, or null. Only the one who wrote it changes it (the first copy of an id is its author's),
// the moment never moves, a withdrawn one stays withdrawn, and a change must be newer
function mayReplace(current, next) {
  if (current === null) return true
  return (
    b4a.equals(current.key, next.key) &&
    current.momentMs === next.momentMs &&
    !current.deleted &&
    next.at >= current.at
  )
}

// The room's decisions as the Decisions log shows them, each meeting on its own:
//   records: the room's decisions [{ id, callId, text, momentMs, at, deleted, by }]
//   calls: Map callId -> { title, link: { meetingId, occurrence } | null } (the minutes' title
//     and which scheduled occurrence the call was)
//   meetings: the room's scheduled meetings (as series.js reads them)
// → { groups: [{ callId, startedAt, title, meetingId, occurrence, filter, decisions: [{ id,
//     text, momentMs, at, by }] }], meetings: [{ filter, title, scheduled, count, startedAt }] }
// Groups are newest first, a group's decisions in the order they were marked in the call.
// `filter` names the meeting to filter by: the scheduled meeting for its occurrences, else the
// call. Withdrawn decisions are not listed
function decisionsLog(records, { calls = new Map(), meetings = [], startOf }) {
  const groups = new Map()
  for (const record of records) {
    if (record.deleted) continue
    let group = groups.get(record.callId)
    if (!group) {
      const call = calls.get(record.callId) ?? { title: '', link: null }
      const meeting = call.link
        ? (meetings.find((item) => item.id === call.link.meetingId) ?? null)
        : null
      group = {
        callId: record.callId,
        startedAt: startOf(record.callId),
        title: titleOf(call, meetings),
        meetingId: meeting ? meeting.id : null,
        occurrence: meeting ? call.link.occurrence : null,
        filter: meeting ? meeting.id : record.callId,
        decisions: []
      }
      groups.set(record.callId, group)
    }
    group.decisions.push({
      id: record.id,
      text: record.text,
      momentMs: record.momentMs,
      at: record.at,
      by: record.by
    })
  }
  const list = [...groups.values()].sort(
    (a, b) => b.startedAt - a.startedAt || (a.callId < b.callId ? -1 : 1)
  )
  for (const group of list) {
    group.decisions.sort((a, b) => a.momentMs - b.momentMs || a.at - b.at || (a.id < b.id ? -1 : 1))
  }
  const shown = []
  let room = SHOWN
  for (const group of list) {
    if (room === 0) break
    const decisions = group.decisions.slice(0, room)
    room -= decisions.length
    shown.push({ ...group, decisions })
  }
  const filters = new Map()
  for (const group of shown) {
    const filter = filters.get(group.filter)
    if (filter) {
      filter.count += group.decisions.length
      continue
    }
    filters.set(group.filter, {
      filter: group.filter,
      title: group.title,
      scheduled: group.meetingId !== null,
      count: group.decisions.length,
      startedAt: group.startedAt
    })
  }
  return { groups: shown, meetings: [...filters.values()] }
}

// Moments of a call in order: by the time on its clock, and the same time by id, so every
// device lists them the same way
function byMoment(a, b) {
  return a.momentMs - b.momentMs || (a.id < b.id ? -1 : 1)
}

module.exports = {
  byMoment,
  TEXT_MAX,
  PER_CALL,
  SHOWN,
  isDecisionId,
  decisionOf,
  isDecisionRecord,
  mayReplace,
  decisionsLog
}
