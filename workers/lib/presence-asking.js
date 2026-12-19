const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { isCallId } = require('./rules')

const VERDICTS = 16
const MAX_VERDICTS = 256
const DENY_FOR = 60000
const ASK_KEPT = 30000
const CALL_OVER = 3000
const NEW_CALL = 'new'
const DENY_IDS = 9
const WAITING = 'capy/call-waiting'

function waitingOf(call) {
  return b4a.toString(crypto.hash(b4a.from(WAITING + '\n' + call)), 'hex').slice(0, 16)
}

function isAskId(value) {
  return typeof value === 'string' && /^[0-9a-f]{16}$/.test(value)
}

function askOf(state) {
  const call = state.asking
  if (call !== NEW_CALL && !isCallId(call)) return null
  return isAskId(state.askId) ? { call, id: state.askId } : null
}

module.exports = {
  VERDICTS,
  MAX_VERDICTS,
  DENY_FOR,
  ASK_KEPT,
  CALL_OVER,
  NEW_CALL,
  DENY_IDS,
  waitingOf,
  isAskId,
  askOf
}
