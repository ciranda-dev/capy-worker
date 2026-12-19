const CLIP_ID = /^\d{15}-[0-9a-f]{8}$/

const CALL_ID = CLIP_ID
const MAX_CALL_MS = 6 * 60 * 60 * 1000

function isCallId(callId) {
  return typeof callId === 'string' && CALL_ID.test(callId)
}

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
