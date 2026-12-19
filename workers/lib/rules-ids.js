// A clip's id is a message id ('<15-digit time>-<8 hex>')
const CLIP_ID = /^\d{15}-[0-9a-f]{8}$/

// Calls (4): a call's id has the shape of a message id, made by whoever started it
const CALL_ID = CLIP_ID
const MAX_CALL_MS = 6 * 60 * 60 * 1000 // a segment's times: ms since the call began, 6 h at most

function isCallId(callId) {
  return typeof callId === 'string' && CALL_ID.test(callId)
}

// The canvas of a call: a board's elements, live or kept. An element is
// { id, data, at, deleted }: id a short name, data what it is and where (an object, as JSON),
// at when it last changed on its editor's clock, deleted for one that was removed
const ELEMENT_ID = /^[A-Za-z0-9_-]{1,40}$/

const KEY = /^[0-9a-f]{64}$/

function isElementId(id) {
  return typeof id === 'string' && ELEMENT_ID.test(id)
}

function isMs(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_CALL_MS
}

function isUint32(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff
}

module.exports = {
  KEY,
  ELEMENT_ID,
  isElementId,
  isMs,
  MAX_CALL_MS,
  isUint32,
  CLIP_ID,
  CALL_ID,
  isCallId
}
