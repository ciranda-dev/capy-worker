// A worker that never dies of an error nobody caught (a link preview's rejection, out of
// reach of any catch, aborted the main worker and with it every room, call and transfer).
//
// Bare aborts the process on an uncaught exception or an unhandled rejection unless a listener
// is on Bare's 'uncaughtException' and 'unhandledRejection' events, and a listener that throws
// aborts it all the same (docs.pears.com/bare/reference/bare/runtime/#uncaughtexception-err).
// survive() puts both listeners on, and they never throw: each error is written to stderr and
// sent to the window's error log (the strip that offers a report), and the worker goes on.
//
// The same error again (its name, message and first lines of stack) is counted, not sent: once,
// then at most every `quiet` ms with how many times it came, so an error in a loop can't flood
// the pipe or the log; and at most `burst` reports a minute of any kind.
//
// Before the worker has booted (it said 'booted', or whatever `booted` answers) an error still
// ends it with exit code 1, as Bare would: a worker that failed halfway through its start has
// rooms, stores or a swarm half open, and the window shows its failure screen ("Capy couldn't
// start") instead of a backend that answers some messages and not others. Main doesn't start a
// worker again that never booted (electron/workers.js), so that can't loop.
//
// Pure: the events, the report, the log and the exit come in (`on`, `report`, `log`, `exit`).
const QUIET = 60 * 1000 // ms between two reports of the same error
const BURST = 10 // reports a minute, every error together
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
  quiet = QUIET,
  burst = BURST
}) {
  const seen = new Map() // key -> { at, count } (count: times since the last report)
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
      const at = now()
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
      safe(() => report({ ...entry, count, at }))
    } catch {} // never throw from here: Bare would abort
  }

  const onException = (err) => handle('uncaughtException', err)
  const onRejection = (reason) => handle('unhandledRejection', reason)
  on('uncaughtException', onException)
  on('unhandledRejection', onRejection)
  return { onException, onRejection }
}

// What the window's log keeps of an error: its message and stack, cut, whatever was thrown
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
