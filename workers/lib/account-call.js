const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const Room = require('./room')

const MAX_CALL_MS = 6 * 60 * 60 * 1000 // as in rules-ids.js
const KEEPS_NOTHING = 'A secure room keeps no files, recordings or notes'
// What joining a call you were taken out of answers, while it goes on (the view says it)
const TAKEN_OUT = 'You were taken out of this call. You can join the next one'
const REMOVED = Room.REMOVED

// The call states of everyone in a room's call, your other devices' too
function callStates(presence) {
  return [...presence.call.values(), ...presence.mine]
}

// The call the people in it share: the smallest id among them (apps before 4 send none), with
// the earliest moment any of them saw it begin, on this device's clock. Null when nobody with
// an id is in it
function currentCall(people) {
  let current = null
  for (const { callId, start } of people.values()) {
    if (callId === null) continue
    if (current === null || callId < current.callId) current = { callId, start }
    else if (callId === current.callId) current.start = Math.min(current.start, start)
  }
  return current
}

// '<15-digit time>-<8 hex>', the shape of a message id: sorts by when the call began
function newCallId(now) {
  return String(now).padStart(15, '0') + '-' + b4a.toString(crypto.randomBytes(4), 'hex')
}

// When a call began, from its id (the clock of whoever started it)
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
  newCallId,
  startOf
}
