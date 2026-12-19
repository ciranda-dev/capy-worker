const { redact } = require('./redact')

const MAX = 300

function bootFailure(err, storeErr = null) {
  const cause = storeErr || err
  const text = messageOf(cause)
  return { reason: reasonOf(cause, text), message: redact(text).replace(/\s+/g, ' ').slice(0, MAX) }
}

function reasonOf(err, text) {
  if (err?.code === 'DEVICE_FILE' || /invalid device file/i.test(text)) return 'moved'
  if (err?.code === 'ELOCKED' || /could not be locked|\block\b|resource busy/i.test(text)) {
    return 'locked'
  }
  return 'failed'
}

function messageOf(err) {
  if (typeof err?.message === 'string' && err.message) return err.message
  if (typeof err === 'string' && err) return err
  return 'unknown error'
}

module.exports = { bootFailure, MAX }
