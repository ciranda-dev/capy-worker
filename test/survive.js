const test = require('brittle')
const { survive, entryOf, QUIET, BURST } = require('../workers/lib/survive')

// The worker's last net: an error nobody caught is logged and reported, never fatal once
// the worker booted, and the same one again is counted instead of flooding the window's log

function harness({ booted = true, report, log, exit } = {}) {
  const listeners = {}
  const reports = []
  const logs = []
  const exits = []
  let at = 1000
  const guard = survive({
    on: (event, fn) => (listeners[event] = fn),
    report: report || ((entry) => reports.push(entry)),
    log: log || ((line) => logs.push(line)),
    exit: exit || ((code) => exits.push(code)),
    booted: typeof booted === 'function' ? booted : () => booted,
    now: () => at
  })
  return {
    listeners,
    reports,
    logs,
    exits,
    guard,
    tick: (ms) => (at += ms)
  }
}

test('should listen to both of Bare’s events, and keep the worker running', (t) => {
  const h = harness()
  t.is(typeof h.listeners.uncaughtException, 'function')
  t.is(typeof h.listeners.unhandledRejection, 'function')
  h.listeners.unhandledRejection(new TypeError('Stream is locked'))
  h.listeners.uncaughtException(new Error('boom'))
  t.alike(h.exits, [], 'nothing ends the worker')
  t.is(h.reports.length, 2)
  t.is(h.reports[0].kind, 'unhandledRejection')
  t.is(h.reports[0].message, 'Stream is locked')
  t.ok(h.reports[0].stack.includes('TypeError'), 'with its stack')
  t.is(h.reports[0].count, 1)
  t.is(h.reports[1].kind, 'uncaughtException')
  t.ok(h.logs[0].startsWith('unhandledRejection: TypeError: Stream is locked'), 'and to stderr')
})

test('should count the same error again instead of sending it', (t) => {
  const h = harness()
  const again = () => {
    const err = new Error('loop')
    err.stack = 'Error: loop\n    at spin (a.js:1:1)'
    h.guard.onException(err)
  }
  for (let i = 0; i < 500; i++) again()
  t.is(h.reports.length, 1, 'one report for 500 of them')
  h.tick(QUIET)
  again()
  t.is(h.reports.length, 2)
  t.is(h.reports[1].count, 500, 'the next one says how many came')
  h.guard.onException(new Error('another'))
  t.is(h.reports.length, 3, 'another error is reported at once')
})

test('should send at most a burst a minute, and say the rest later', (t) => {
  const h = harness()
  // the same error is the same message from the same place
  const error = (message) => Object.assign(new Error(message), { stack: 'Error: ' + message })
  for (let i = 0; i < BURST + 5; i++) h.guard.onRejection(error('e' + i))
  t.is(h.reports.length, BURST, 'the burst')
  h.guard.onRejection(error('e0')) // still within its quiet time
  h.guard.onRejection(error('e' + BURST)) // held back again
  h.tick(QUIET)
  h.guard.onRejection(error('e' + BURST))
  const last = h.reports[h.reports.length - 1]
  t.is(last.message, 'e' + BURST)
  t.is(last.count, 3, 'with the times it was held back')
  for (let i = 0; i < 120; i++) {
    h.tick(QUIET)
    h.guard.onRejection(new Error('many ' + i))
  }
  t.ok(h.reports.length > BURST + 100, 'it forgets the oldest errors it counted')
})

test('should end a worker that had not booted, as Bare would', (t) => {
  let booted = false
  const h = harness({ booted: () => booted })
  h.guard.onException(new Error('at boot'))
  t.alike(h.exits, [1], 'exit code 1: the window shows its failure screen')
  t.is(h.reports.length, 0)
  t.ok(h.logs.some((line) => line.includes('had not booted')))
  booted = true
  h.guard.onException(new Error('later'))
  t.alike(h.exits, [1], 'once booted it goes on')
})

test('should never throw, whatever was thrown and whatever fails', (t) => {
  const failing = harness({
    report: () => {
      throw new Error('pipe gone')
    },
    log: () => {
      throw new Error('stderr gone')
    }
  })
  t.execution(() => failing.guard.onException(new Error('x')))
  t.execution(() => failing.guard.onRejection(undefined))
  const unbooted = harness({
    booted: () => false,
    exit: () => {
      throw new Error('cannot')
    }
  })
  t.execution(() => unbooted.guard.onException(new Error('x')))
  const broken = harness({
    booted: () => {
      throw new Error('broken')
    }
  })
  t.execution(() => broken.guard.onException(new Error('x')), 'a check that throws')

  const h = harness()
  h.guard.onRejection('a string')
  h.guard.onRejection(null)
  h.guard.onRejection({ message: 'an object', stack: 7 })
  const hostile = {
    get message() {
      throw new Error('no')
    }
  }
  h.guard.onRejection(hostile)
  t.alike(
    h.reports.map((r) => r.message),
    ['a string', 'null', 'an object', 'an error that could not be read']
  )
  t.absent('stack' in h.reports[2], 'a stack that is not text is left out')
})

test('should cut what it keeps of an error', (t) => {
  const err = new Error('x'.repeat(5000))
  err.stack = 'y'.repeat(5000)
  const entry = entryOf('uncaughtException', err)
  t.is(entry.message.length, 600)
  t.is(entry.stack.length, 2000)
  t.is(entryOf('unhandledRejection', '').message, 'unhandledRejection', 'never empty')
})

test('should take the defaults', (t) => {
  const listeners = {}
  const reports = []
  survive({ on: (e, fn) => (listeners[e] = fn), report: (r) => reports.push(r), exit: () => {} })
  listeners.uncaughtException(new Error('x'))
  t.is(reports.length, 1)
  t.ok(reports[0].at > 0, 'stamped with the time')
})
