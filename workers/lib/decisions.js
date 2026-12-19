const b4a = require('b4a')
const { isLine, isMoment, isTime, oneLine, isTaskId } = require('./tasks')
const { titleOf } = require('./series')
const { isCallId } = require('./rules')

const { TEXT, COUNT } = require('./limits')

const TEXT_MAX = TEXT.decision.max
const PER_CALL = COUNT.decisionsPerCall
const SHOWN = 2000

function isDecisionId(id) {
  return isTaskId(id) && !id.includes('.')
}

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

function mayReplace(current, next) {
  if (current === null) return true
  return (
    b4a.equals(current.key, next.key) &&
    current.momentMs === next.momentMs &&
    !current.deleted &&
    next.at >= current.at
  )
}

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
