const { tagOf, normalTitle } = require('./tasks')

function foundDecisionId(momentMs, text, startedAt) {
  return String(startedAt + momentMs).padStart(15, '0') + '-' + tagOf(normalTitle(text))
}

function foundTaskId(callId, title) {
  return callId + '.' + tagOf(normalTitle(title))
}

function keptQuestionId(callId, text) {
  return callId + '.' + tagOf('kept ' + normalTitle(text))
}

module.exports = { foundDecisionId, foundTaskId, keptQuestionId }
