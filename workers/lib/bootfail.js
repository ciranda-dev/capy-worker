// Why the worker couldn't start, for the window's "Capy couldn't start" card and the
// log on disk (electron/log.js). The boot's own error is often only the echo of another one: when
// the main Corestore fails to open, it closes itself, and the session that asks it for the
// identity's namespace then throws "Corestore is closed". The store's error (`storeErr`, the one
// main.js keeps from store.ready()) says why:
// - 'locked': another process holds the store, in practice a Capy worker left running by a Capy
//   that went away without it (fd-lock's "File descriptor could not be locked", RocksDB's lock);
// - 'moved': the store's CORESTORE file says the folder isn't where it was made (copied, restored
//   from a backup, synced): hypercore-storage refuses to open a copy, which would fork its writers
//   (device-file's "Invalid device file, …");
// - 'failed': anything else.
// message: the error's own words, one line, redacted as a report is (redact.js: no words, keys,
// invites, paths, names or addresses), at most MAX characters. Pure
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
