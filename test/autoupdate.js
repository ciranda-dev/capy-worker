const test = require('brittle')
const A = require('../workers/lib/autoupdate')

const READY = {
  state: 'ready',
  next: '1.0.10',
  staged: true,
  place: { kind: 'app', writable: true },
  held: null,
  error: null
}

// A machine on a clock the test moves, a look every `step` ms
function rig(opts = {}) {
  let at = 0
  const m = new A.AutoUpdate({ now: () => at, platform: 'darwin', ...opts })
  const run = (ms, step = 1000) => {
    const said = []
    for (let gone = 0; gone < ms; gone += step) {
      at += step
      const action = m.tick()
      if (action) said.push(action)
    }
    return said
  }
  const jump = (ms) => (at += ms)
  return { m, run, jump }
}

test('readiness: only a downloaded, checked update in a place that takes it', (t) => {
  const wall = 10 * 60 * 60 * 1000
  t.is(A.readiness(READY, { platform: 'darwin', wall }), null)
  t.is(A.readiness(READY, { platform: 'linux', wall }), null)
  t.is(A.readiness(READY, { platform: 'win32', wall }), 'windows')
  t.is(A.readiness(null, { platform: 'darwin' }), 'not-ready')
  t.is(A.readiness({ ...READY, state: 'updating' }, { platform: 'darwin' }), 'not-ready')
  t.is(A.readiness({ ...READY, place: null }, { platform: 'darwin' }), 'dev')
  t.is(A.readiness({ ...READY, place: { kind: 'dev' } }, { platform: 'darwin' }), 'dev')
  t.is(
    A.readiness({ ...READY, place: { kind: 'app', writable: false } }, { platform: 'darwin' }),
    'place'
  )
  t.is(A.readiness({ ...READY, held: { reason: 'x' } }, { platform: 'darwin' }), 'held')
  t.is(A.readiness({ ...READY, staged: null }, { platform: 'darwin' }), 'staged')
  t.is(A.readiness({ ...READY, staged: false }, { platform: 'darwin' }), 'staged')
  const failed = { ...READY, error: { during: 'apply', at: wall - 1000 } }
  t.is(A.readiness(failed, { platform: 'darwin', wall }), 'failed')
  t.is(A.readiness(failed, { platform: 'darwin', wall: wall + A.FAILED_WAIT }), null)
  t.is(A.readiness({ ...READY, error: { during: 'apply' } }, { platform: 'darwin', wall }), null)
  t.is(
    A.readiness({ ...READY, error: { during: 'check', at: wall } }, { platform: 'darwin', wall }),
    null
  )
  t.is(A.readiness(READY), null, 'defaults')
})

test('chainDue: a launch after an update applies the newest at once, only when it is ready', (t) => {
  const chained = { ...READY, chain: { state: 'ready', version: '1.0.10' } }
  t.ok(A.chainDue(chained, { platform: 'darwin' }), 'no two hours, no countdown')
  t.ok(A.chainDue(chained, { platform: 'linux', wall: 1 }))
  t.absent(A.chainDue(chained, { platform: 'win32' }), 'never on Windows')
  t.absent(
    A.chainDue(READY, { platform: 'darwin' }),
    'an update that is no chain waits its two hours'
  )
  for (const state of ['checking', 'downloading', 'off']) {
    t.absent(A.chainDue({ ...READY, chain: { state } }, { platform: 'darwin' }), state)
  }
  t.absent(A.chainDue({ ...chained, staged: null }, { platform: 'darwin' }), 'files not checked')
  t.absent(A.chainDue({ ...chained, held: { reason: 'x' } }, { platform: 'darwin' }), 'held')
  t.absent(A.chainDue({ ...chained, state: 'applying' }, { platform: 'darwin' }), 'under way')
  const failed = { ...chained, error: { during: 'apply', at: 1000 } }
  t.absent(A.chainDue(failed, { platform: 'darwin', wall: 2000 }), 'an apply that just failed')
  t.absent(A.chainDue(null), 'nothing said')
  t.ok(A.chainDue(chained), 'defaults')
})

test('unsafe and away', (t) => {
  t.is(A.unsafe(), null)
  t.is(A.unsafe({}), null)
  t.is(A.unsafe({ quitting: true, call: true }), 'quitting')
  t.is(A.unsafe({ applying: true }), 'applying')
  t.is(A.unsafe({ call: true }), 'call')
  t.is(A.unsafe({ ringing: true }), 'ringing')
  t.is(A.unsafe({ secure: true }), 'secure')
  t.is(A.unsafe({ transfer: true }), 'transfer')
  t.is(A.unsafe({ recording: true }), 'recording')
  t.is(A.away(), false)
  t.is(A.away({ idle: 179 }), false)
  t.is(A.away({ idle: 180 }), true)
  t.is(A.away({ idle: 'x', hidden: true }), true)
  t.is(A.away({ idle: 5 }, 5), true)
})

test('two hours ready, a safe moment, a 60 s countdown, then the apply', (t) => {
  const { m, run } = rig()
  t.is(m.view().phase, 'off')
  t.is(m.view().why, 'not-ready')
  t.is(m.tick(), null, 'off: nothing to do')
  m.status(READY)
  t.is(m.view().phase, 'waiting')
  t.is(m.view().version, '1.0.10')
  t.is(m.view().dueIn, A.READY_FOR)
  m.see({ idle: 600 })
  t.alike(run(A.READY_FOR - 1000), [], 'nothing before two hours')
  t.is(m.view().dueIn, 1000)
  t.alike(run(1000), ['countdown'], 'idle: the countdown starts')
  t.is(m.view().phase, 'countdown')
  t.is(m.view().left, A.COUNTDOWN)
  t.is(m.view().dueIn, null)
  m.see({ idle: 0 }) // the person comes back: it keeps counting
  t.alike(run(A.COUNTDOWN - 1000), [])
  t.is(m.view().left, 1000)
  t.alike(run(1000), ['apply'])
  t.is(m.view().phase, 'applying')
  t.is(m.tick(), null, 'applying: nothing more')
  // The worker installs: its status is no longer ready, and an 'applying' one keeps the phase
  m.status({ ...READY, state: 'applying' })
  t.is(m.view().phase, 'applying')
  m.status({ ...READY, state: 'installed' })
  t.is(m.view().phase, 'off')
})

test('sleep never counts: a late look, a suspend, a clock that goes back', (t) => {
  const { m, run, jump } = rig()
  m.status(READY)
  m.see({ hidden: true })
  run(60 * 1000)
  t.is(m.readyFor, 60 * 1000)
  jump(A.MAX_STEP + 1) // asleep
  m.tick()
  t.is(m.readyFor, 60 * 1000, 'a gap longer than MAX_STEP is sleep')
  m.suspend()
  run(10 * 1000)
  t.is(m.readyFor, 60 * 1000, 'suspended: nothing counts')
  m.resume()
  run(1000)
  t.is(m.readyFor, 61 * 1000)
  jump(-5000)
  m.tick()
  t.is(m.readyFor, 61 * 1000, 'a clock that went back counts nothing')
})

test('never during a call or a ring; a call in the countdown cancels it without a Not now', (t) => {
  const { m, run } = rig({ readyFor: 10 * 1000 })
  m.status(READY)
  m.see({ idle: 1000, call: true })
  t.alike(run(60 * 1000), [], 'in a call: it waits')
  t.is(m.view().phase, 'due')
  t.is(m.view().waitingFor, 'call')
  t.is(m.view().dueIn, 0)
  m.see({ call: false, ringing: true })
  t.alike(run(5000), [], 'a ring: it waits')
  m.see({ ringing: false })
  t.alike(run(1000), ['countdown'])
  run(10 * 1000)
  m.see({ call: true })
  t.alike(run(1000), ['cancel'], 'a call starts: the countdown stops')
  t.is(m.view().phase, 'due')
  t.is(m.view().postponed, 0, 'not a postponement')
  t.ok(m.view().canPostpone)
  m.see({ call: false })
  t.alike(run(1000), ['countdown'], 'the next safe moment counts again, from 60 s')
  t.is(m.view().left, A.COUNTDOWN)
})

test('a safe moment needs the person away: idle 3 min or the window out of sight', (t) => {
  const { m, run } = rig({ readyFor: 1000 })
  m.status(READY)
  m.see({ idle: 60, hidden: false })
  t.alike(run(5000), [])
  m.see({ hidden: true })
  t.alike(run(1000), ['countdown'])
  for (const busy of ['secure', 'transfer', 'recording', 'quitting', 'applying']) {
    const r = rig({ readyFor: 1000 })
    r.m.status(READY)
    r.m.see({ idle: 1000, [busy]: true })
    t.alike(r.run(5000), [], busy + ': it waits')
    r.m.see({ [busy]: false })
    t.alike(r.run(1000), ['countdown'])
    r.m.see({ [busy]: true })
    t.alike(r.run(1000), ['cancel'], busy + ' cancels a countdown')
  }
})

test('Not now: the next safe moment an hour on, three times, then no more', (t) => {
  const { m, run } = rig({ readyFor: 1000 })
  t.is(m.postpone(), false, 'no countdown: nothing to put off')
  m.status(READY)
  m.see({ idle: 1000 })
  for (let i = 1; i <= A.POSTPONES; i++) {
    t.alike(run(1000), ['countdown'])
    t.ok(m.view().canPostpone)
    t.is(m.view().postponesLeft, A.POSTPONES - i + 1)
    t.is(m.view().total, A.COUNTDOWN)
    t.is(m.postpone(), true)
    t.is(m.view().postponed, i)
    t.is(m.view().phase, 'due')
    t.is(m.view().dueIn, A.POSTPONE)
    t.alike(run(A.POSTPONE - 1000), [], 'not within the hour')
  }
  t.alike(run(1000), ['countdown'])
  t.is(m.view().canPostpone, false)
  t.is(m.postpone(), false, 'none left')
  t.is(m.view().postponesLeft, 0)
  t.is(m.view().phase, 'countdown')
  t.alike(run(A.COUNTDOWN), ['apply'])
})

test('Restart now pressed, a failed apply, and the update ready again', (t) => {
  const { m, run } = rig({ readyFor: 1000 })
  m.status(READY)
  m.see({ idle: 1000 })
  run(1000)
  m.applying()
  t.is(m.view().phase, 'applying')
  t.is(m.view().left, null)
  m.failed()
  t.is(m.view().phase, 'off')
  t.is(m.view().why, 'failed')
  // The worker says failed, then ready again with a recent apply error: still off
  const wall = Date.now()
  m.status({ ...READY, state: 'failed' }, wall)
  t.is(m.view().why, 'not-ready')
  m.status({ ...READY, error: { during: 'apply', at: wall } }, wall)
  t.is(m.view().why, 'failed')
  m.status({ ...READY, error: { during: 'apply', at: wall } }, wall)
  t.is(m.view().why, 'failed', 'the same answer twice changes nothing')
  m.status(READY, wall + A.FAILED_WAIT)
  t.is(m.view().phase, 'waiting', 'counts again from zero')
  t.is(m.readyFor, 0)
})

test('another version counts from zero; a status without a version keeps the one known', (t) => {
  const { m, run } = rig({ readyFor: 10 * 1000 })
  m.status(READY)
  run(5000)
  m.status(READY)
  t.is(m.readyFor, 5000, 'the same update keeps its count')
  m.status({ ...READY, next: '1.0.11' })
  t.is(m.readyFor, 0)
  t.is(m.view().version, '1.0.11')
  t.is(m.view().phase, 'waiting')
  m.status({ ...READY, next: null })
  t.is(m.view().version, '1.0.11')
  const fresh = rig()
  fresh.m.status({ ...READY, next: null })
  t.is(fresh.m.view().version, null)
  fresh.m.status(READY)
  t.is(fresh.m.view().version, '1.0.10')
})

test('Windows never restarts by itself', (t) => {
  const { m, run } = rig({ platform: 'win32', readyFor: 1000 })
  m.status(READY)
  m.see({ idle: 1000 })
  t.alike(run(10 * 1000), [])
  t.is(m.view().phase, 'off')
  t.is(m.view().why, 'windows')
})

test('the defaults', (t) => {
  const m = new A.AutoUpdate({ now: () => 0 })
  t.is(m.opts.readyFor, 2 * 60 * 60 * 1000)
  t.is(m.opts.idleFor, 180)
  t.is(m.opts.countdown, 60 * 1000)
  t.is(m.opts.postpone, 60 * 60 * 1000)
  t.is(m.opts.postpones, 3)
})
