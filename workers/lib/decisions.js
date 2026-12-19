const b4a = require('b4a')
const { isLine, isMoment, isTime, oneLine, isTaskId } = require('./tasks')
const { titleOf } = require('./series')
const { isCallId, isDate } = require('./rules')

const { TEXT, COUNT } = require('./limits')

const TEXT_MAX = TEXT.decision.max
const REASON_MAX = TEXT.dissent.max
const PER_CALL = COUNT.decisionsPerCall
const SHOWN = 2000
const VERDICTS = ['', 'true', 'outdated']
const REF = /^\d{15}-[0-9a-f]{8}\/\d{15}-[0-9a-f]{8}$/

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

function reviewOf(fields) {
  if (!fields || typeof fields !== 'object') throw new Error('a review must be an object')
  const { callId, id, due = '', verdict = '', replacedBy = '' } = fields
  if (!isDecisionId(id) || !isCallId(callId)) throw new Error('Not a decision of this room')
  const review = { callId, id, due, verdict, replacedBy }
  if (!isReview(review)) throw new Error('A review is a day to ask again, or an answer')
  return review
}

function isReview({ callId, id, due, verdict, replacedBy }) {
  return (
    VERDICTS.includes(verdict) &&
    (due === '' || (verdict === '' && isDate(due))) &&
    (replacedBy === '' ||
      (verdict === 'outdated' && REF.test(replacedBy) && replacedBy !== callId + '/' + id))
  )
}

function isReviewRecord(record) {
  return isDecisionId(record.id) && isCallId(record.callId) && isReview(record) && isTime(record.at)
}

function dissentOf(fields) {
  if (!fields || typeof fields !== 'object') throw new Error('a dissent must be an object')
  const { callId, id, reason = '' } = fields
  if (!isDecisionId(id) || !isCallId(callId)) throw new Error('Not a decision of this room')
  if (typeof reason !== 'string' || oneLine(reason).length > REASON_MAX) {
    throw new Error(`reason must be up to ${REASON_MAX} characters`)
  }
  return { callId, id, reason: oneLine(reason) }
}

function isDissentRecord(record) {
  return (
    isDecisionId(record.id) &&
    isCallId(record.callId) &&
    isLine(record.reason, 0, REASON_MAX) &&
    isTime(record.at)
  )
}

function othersOf(records, reviews, { callId, id }, max) {
  const outdated = new Set(
    reviews
      .filter((review) => review.verdict === 'outdated')
      .map((review) => review.callId + '/' + review.id)
  )
  return records
    .filter(
      (record) =>
        !record.deleted &&
        record.text !== '' &&
        !(record.callId === callId && record.id === id) &&
        !outdated.has(record.callId + '/' + record.id)
    )
    .sort((a, b) => b.at - a.at)
    .slice(0, max)
}

function waitingOf(records, reviews) {
  const standing = new Map()
  for (const record of records) {
    if (!record.deleted) standing.set(record.callId + '/' + record.id, record)
  }
  return reviews
    .filter((review) => review.due !== '' && standing.has(review.callId + '/' + review.id))
    .map(({ callId, id, due }) => ({
      callId,
      id,
      due,
      text: standing.get(callId + '/' + id).text
    }))
}

function decisionsLog(
  records,
  { calls = new Map(), meetings = [], startOf, reviews = [], dissents = [] }
) {
  // a withdrawn decision is not listed, so nothing points to it
  const standing = new Set(
    records.filter((record) => !record.deleted).map((record) => record.callId + '/' + record.id)
  )
  const reviewed = new Map()
  const replaces = new Map()
  for (const { callId, id, due, verdict, replacedBy, by, at } of reviews) {
    if (due === '' && verdict === '') continue // the question taken back
    const [refCall, refId] = replacedBy.split('/')
    const ref = standing.has(replacedBy) ? { callId: refCall, id: refId } : null
    reviewed.set(callId + '/' + id, { due, verdict, replacedBy: ref, by, at })
    if (ref && standing.has(callId + '/' + id)) listIn(replaces, replacedBy).push({ callId, id })
  }
  const against = new Map()
  for (const { callId, id, reason, by, at } of dissents) {
    if (reason !== '') listIn(against, callId + '/' + id).push({ by, reason, at })
  }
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
    const ref = record.callId + '/' + record.id
    group.decisions.push({
      id: record.id,
      text: record.text,
      momentMs: record.momentMs,
      at: record.at,
      by: record.by,
      review: reviewed.get(ref) ?? null,
      dissents: (against.get(ref) ?? []).sort((a, b) => a.at - b.at),
      replaces: replaces.get(ref) ?? []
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

function listIn(map, key) {
  if (!map.has(key)) map.set(key, [])
  return map.get(key)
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
  reviewOf,
  isReviewRecord,
  dissentOf,
  isDissentRecord,
  othersOf,
  waitingOf,
  decisionsLog
}
