const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const Room = require('./room')

const MAX_CALL_MS = 6 * 60 * 60 * 1000
const KEEPS_NOTHING = 'A secure room keeps no files, recordings or notes'
const TAKEN_OUT = 'You were taken out of this call. You can join the next one'
const REMOVED = Room.REMOVED

function callStates(presence) {
  return [...presence.call.values(), ...presence.mine]
}

function currentCall(people) {
  let current = null
  for (const { callId, start } of people.values()) {
    if (callId === null) continue
    if (current === null || callId < current.callId) current = { callId, start }
    else if (callId === current.callId) current.start = Math.min(current.start, start)
  }
  return current
}

function huddleOf(states, callId) {
  return states.every((state) => state.callId !== callId || state.huddle === true)
}

function newCallId(now) {
  return String(now).padStart(15, '0') + '-' + b4a.toString(crypto.randomBytes(4), 'hex')
}

function startOf(callId) {
  return Number(callId.slice(0, 15))
}

module.exports = {
  TAKEN_OUT,
  REMOVED,
  MAX_CALL_MS,
  KEEPS_NOTHING,
  callStates,
  currentCall,
  huddleOf,
  newCallId,
  startOf
}
