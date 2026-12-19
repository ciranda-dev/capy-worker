// The ids of what the AI found in a call once a person adds it. They come from the
// call and the words, never from a clock or a random number: two people who add the same finding
// write one record (the first copy of an id is kept), and a second click changes nothing. A
// task is named as an app before 1.0.12 named the tasks it made of the minutes' action items, so
// a finding that such an app already made a task of is that task
const { tagOf, normalTitle } = require('./tasks')

// A decision's id is a time, a dash and a tag: the moment in the call (on the clock of the
// call's start) and the words
function foundDecisionId(momentMs, text, startedAt) {
  return String(startedAt + momentMs).padStart(15, '0') + '-' + tagOf(normalTitle(text))
}

function foundTaskId(callId, title) {
  return callId + '.' + tagOf(normalTitle(title))
}

// Kept for the next meeting: its own id, so "Make a task" and "Keep" of one question are two
function keptQuestionId(callId, text) {
  return callId + '.' + tagOf('kept ' + normalTitle(text))
}

module.exports = { foundDecisionId, foundTaskId, keptQuestionId }
