const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { isCallId } = require('./rules')

const VERDICTS = 16 // in one message
const MAX_VERDICTS = 256 // admits kept here, and denials
const DENY_FOR = 60000 // ms before a denied person's next ask shows
const ASK_KEPT = 30000 // ms someone whose ask went keeps their place in line
const CALL_OVER = 3000 // ms a call is empty here before what it held of its asks goes
const NEW_CALL = 'new' // what an ask says while no call goes on: it starts one
const DENY_IDS = 9 // a person's devices (PER_IDENTITY), and their waiting in the call
const WAITING = 'capy/call-waiting'

// The same on every device, so a denial of someone waiting with no seat ends it everywhere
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
