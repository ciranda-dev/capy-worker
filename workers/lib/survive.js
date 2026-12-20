const { performance } = require('perf_hooks')

const QUIET = 60 * 1000
const BURST = 10
const MINUTE = 60 * 1000
const MAX_MESSAGE = 600
const MAX_STACK = 2000

function survive({
  on,
  report,
  log = () => {},
  exit,
  booted = () => true,
  now = Date.now,
  mono = () => performance.now(),
  quiet = QUIET,
  burst = BURST
}) {
  const seen = new Map()
  let window = { at: -Infinity, sent: 0 }

  function handle(kind, err) {
    try {
      const entry = entryOf(kind, err)
      safe(() => log(`${kind}: ${entry.stack || entry.message}`))
      if (!booted()) {
        safe(() => log('the worker had not booted: it stops'))
        safe(() => exit(1))
        return
      }
      const at = mono()
      const key = entry.message + '\n' + (entry.stack || '').split('\n').slice(0, 3).join('\n')
      const known = seen.get(key)
      if (known && at - known.at < quiet) {
        known.count++
        return
      }
      if (at - window.at >= MINUTE) window = { at, sent: 0 }
      if (window.sent >= burst) {
        if (known) known.count++
        else seen.set(key, { at: -Infinity, count: 1 })
        return
      }
      window.sent++
      const count = (known?.count || 0) + 1
      seen.set(key, { at, count: 0 })
      if (seen.size > 100) seen.delete(seen.keys().next().value)
      safe(() => report({ ...entry, count, at: now() }))
    } catch {} // never throw from here: Bare would abort
  }

  const onException = (err) => handle('uncaughtException', err)
  const onRejection = (reason) => handle('unhandledRejection', reason)
  on('uncaughtException', onException)
  on('unhandledRejection', onRejection)
  return { onException, onRejection }
}

function entryOf(kind, err) {
  let message = ''
  let stack = ''
  try {
    if (err instanceof Error || (err && typeof err === 'object' && 'message' in err)) {
      message = String(err.message)
      stack = typeof err.stack === 'string' ? err.stack : ''
    } else {
      message = String(err)
    }
  } catch {
    message = 'an error that could not be read'
  }
  const entry = { kind, message: message.slice(0, MAX_MESSAGE) || kind }
  if (stack) entry.stack = stack.slice(0, MAX_STACK)
  return entry
}

function safe(fn) {
  try {
    fn()
  } catch {}
}

module.exports = { survive, entryOf, QUIET, BURST }
