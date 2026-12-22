const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { isCallId } = require('./rules')
const { isMs } = require('./checks')
const { MAX_AT } = require('./tasks')
const { TEXT, COUNT, fits } = require('./limits')

const QUESTION_ID = /^[0-9a-f]{32}$/
const PER_CALL = COUNT.questionsPerCall
const PER_PERSON = COUNT.questionsPerPersonPerCall
const CHANGES = 'questions/changes'

function isQuestionId(id) {
  return typeof id === 'string' && QUESTION_ID.test(id)
}

function newQuestionId() {
  return b4a.toString(crypto.randomBytes(16), 'hex')
}

function textOf(text) {
  const line = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
  if (!isText(line)) throw new Error(`A question is 1 to ${TEXT.question.max} characters`)
  return line
}

function isText(text) {
  return fits(text, TEXT.question) && text === text.trim()
}

function isAt(at) {
  return Number.isSafeInteger(at) && at >= 0 && at <= MAX_AT
}

function isQuestionRecord(record) {
  return (
    isCallId(record.callId) &&
    isQuestionId(record.id) &&
    isMs(record.momentMs) &&
    isText(record.text) &&
    typeof record.anon === 'boolean'
  )
}

function isMarkRecord(record) {
  const { answered, answeredMs, hidden, pinned } = record
  return (
    isCallId(record.callId) &&
    isQuestionId(record.id) &&
    [answered, hidden, pinned].every((flag) => typeof flag === 'boolean') &&
    isMs(answeredMs) &&
    (answered || answeredMs === 0) &&
    isAt(record.at)
  )
}

function isVoteRecord(record) {
  return (
    isCallId(record.callId) &&
    isQuestionId(record.id) &&
    typeof record.up === 'boolean' &&
    isAt(record.at)
  )
}

function relayOf(value) {
  if (!value || typeof value !== 'object') return null
  const { callId, id, text, momentMs } = value
  if (!isCallId(callId) || !isQuestionId(id) || !isMs(momentMs) || !isText(text)) return null
  return { callId, id, text, momentMs }
}

const UNMARKED = { answered: false, answeredMs: 0, hidden: false, pinned: false }

// its author may only hide their own question, never show it again
function withdraws(was, mark) {
  return (
    !was.hidden &&
    mark.hidden &&
    mark.answered === was.answered &&
    mark.answeredMs === was.answeredMs &&
    mark.pinned === was.pinned
  )
}

function rank(question) {
  if (question.hidden) return 3
  if (question.pinned) return 0
  return question.answered ? 2 : 1
}

function questionsView(questions, marks, votes, { me, moderates, asked, blocked }) {
  const markOf = new Map(marks.map((mark) => [mark.id, mark]))
  const counts = new Map()
  const mine = new Set()
  for (const vote of votes) {
    if (!vote.up) continue
    counts.set(vote.id, (counts.get(vote.id) || 0) + 1)
    if (b4a.toString(vote.key, 'hex') === me) mine.add(vote.id)
  }
  const out = []
  for (const record of questions) {
    const by = record.anon ? '' : b4a.toString(record.key, 'hex')
    if (blocked.has(by)) continue
    const { answered, answeredMs, hidden, pinned } = markOf.get(record.id) || UNMARKED
    const own = record.anon ? asked.has(record.id) : by === me
    if (hidden && !moderates && !own) continue
    out.push({
      id: record.id,
      seq: record.seq || 0,
      text: record.text,
      momentMs: record.momentMs,
      anon: record.anon,
      by,
      mine: own,
      votes: counts.get(record.id) || 0,
      voted: mine.has(record.id),
      answered,
      answeredMs: answeredMs || null,
      hidden,
      pinned
    })
  }
  return out.sort((a, b) => rank(a) - rank(b) || b.votes - a.votes || a.seq - b.seq)
}

module.exports = {
  PER_CALL,
  PER_PERSON,
  CHANGES,
  UNMARKED,
  withdraws,
  isQuestionId,
  newQuestionId,
  textOf,
  isQuestionRecord,
  isMarkRecord,
  isVoteRecord,
  relayOf,
  questionsView
}
