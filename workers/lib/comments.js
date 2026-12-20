// the room's log orders comments, by moment then by place in the log: no device's clock decides
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { isCallId } = require('./rules')
const { isMessageId, isMs } = require('./checks')
const { TEXT, COUNT, fits } = require('./limits')

const COMMENT_ID = /^[0-9a-f]{32}$/
const PER_CALL = COUNT.commentsPerCall
const PER_PERSON = COUNT.commentsPerPersonPerCall

function isCommentId(id) {
  return typeof id === 'string' && COMMENT_ID.test(id)
}

function newCommentId() {
  return b4a.toString(crypto.randomBytes(16), 'hex')
}

function isAnchor(anchor) {
  return (
    anchor !== null &&
    typeof anchor === 'object' &&
    isCallId(anchor.callId) &&
    isMs(anchor.momentMs)
  )
}

function anchorOf(fields) {
  if (!fields || typeof fields !== 'object') throw new Error('a comment must be an object')
  const { callId, momentMs } = fields
  if (!isCallId(callId)) throw new Error('callId must be a call id')
  if (!isMs(momentMs)) throw new Error('momentMs must be a time in the call')
  return { callId, momentMs }
}

function commentOf(fields) {
  const anchor = anchorOf(fields)
  const text = typeof fields.text === 'string' ? fields.text.trim() : null
  if (!isText(text)) {
    throw new Error(`text must be 1 to ${TEXT.callComment.max} characters`)
  }
  return { ...anchor, text }
}

function isText(text) {
  return fits(text, TEXT.callComment) && text === text.trim()
}

function isCommentRecord(record) {
  if (!isCallId(record.callId) || !isCommentId(record.id) || !isMs(record.momentMs)) {
    return false
  }
  if (typeof record.deleted !== 'boolean') return false
  if (record.deleted) return record.text === '' && record.voice === ''
  if (record.voice === '') return isText(record.text)
  return isMessageId(record.voice) && record.text === ''
}

function recordingOf(recording) {
  if (!isRecording(recording)) return null
  return { callId: recording.callId, offsetMs: recording.offsetMs }
}

function isRecording(recording) {
  return (
    recording !== null &&
    typeof recording === 'object' &&
    isCallId(recording.callId) &&
    isMs(recording.offsetMs)
  )
}

function byPlace(a, b) {
  return a.momentMs - b.momentMs || a.seq - b.seq
}

function commentsView(records, { me, moderates }) {
  return [...records].sort(byPlace).map((record) => {
    const by = b4a.toString(record.key, 'hex')
    const mine = by === me
    return {
      id: record.id,
      seq: record.seq,
      momentMs: record.momentMs,
      text: record.text,
      voice: record.voice,
      by,
      mine,
      mayDelete: mine || moderates
    }
  })
}

module.exports = {
  PER_CALL,
  PER_PERSON,
  isCommentId,
  newCommentId,
  isAnchor,
  anchorOf,
  commentOf,
  isCommentRecord,
  recordingOf,
  isRecording,
  commentsView
}
