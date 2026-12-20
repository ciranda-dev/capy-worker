const test = require('brittle')
const { performance } = require('perf_hooks')
const S = require('../workers/lib/stall')

const WALL = 1_800_000_000_000

function clockAndTimers() {
  const clock = { now: 1000, wall: WALL }
  const pending = new Set()
  const timers = {
    setTimeout: (fn, ms) => {
      const timer = { fn, at: clock.now + ms }
      pending.add(timer)
      return timer
    },
    clearTimeout: (timer) => pending.delete(timer)
  }
  const advance = async (ms, step = 10000) => {
    const end = clock.now + ms
    while (clock.now < end) {
      clock.now = Math.min(end, clock.now + step)
      for (const timer of [...pending]) {
        if (timer.at <= clock.now) {
          pending.delete(timer)
          await timer.fn()
        }
      }
    }
  }
  return { clock, timers, pending, advance }
}

function rig(t, opts = {}) {
  const { clock, timers, pending, advance } = clockAndTimers()
  const state = { got: 0, disk: 0, peers: 2, bytes: 0, online: true, fail: null }
  const steps = []
  const reports = []
  const changes = []
  const dog = new S.Watchdog({
    sample: () => {
      if (state.fail) return Promise.reject(state.fail)
      return Promise.resolve({
        got: state.got,
        disk: state.disk,
        peers: state.peers,
        bytes: state.bytes
      })
    },
    recover: async (step) => {
      steps.push(step)
      if (opts.recover) await opts.recover(step, state)
    },
    online: () => state.online,
    now: () => clock.now + clock.wall,
    mono: () => clock.now,
    timers,
    onchange: (s) => changes.push(s),
    onreport: (r) => reports.push(r),
    ...opts.dog
  })
  t.teardown(() => dog.close())
  return { dog, clock, timers, pending, advance, state, steps, reports, changes }
}

test('a download that moves is never stalled', async (t) => {
  const r = rig(t)
  r.dog.arm()
  r.dog.arm()
  t.is(r.pending.size, 1)
  for (let i = 0; i < 30; i++) {
    r.state.got += 1000
    await r.advance(10000)
  }
  t.alike(r.steps, [])
  t.is(r.dog.status().stalled, false)
  t.is(r.dog.status().last, null)
})

test('stalled after STALL_MS: the steps in order, each with its time, and the one that worked', async (t) => {
  const r = rig(t)
  r.state.got = 500
  r.state.bytes = 9100
  r.dog.arm()
  await r.advance(S.STALL_MS - 10000)
  t.alike(r.steps, [], 'not before STALL_MS')
  await r.advance(10000)
  t.alike(r.steps, ['peers'])
  t.is(r.dog.status().stalled, true)
  t.is(r.dog.status().step, 'peers')
  await r.advance(S.STEP_MS - 10000)
  t.alike(r.steps, ['peers'], 'each step gets STEP_MS')
  await r.advance(10000)
  t.alike(r.steps, ['peers', 'updater'])
  t.is(r.dog.status().step, 'updater')
  r.state.got += 1
  r.state.bytes = 9200
  await r.advance(10000)
  t.is(r.dog.status().stalled, false)
  t.is(r.reports.length, 1)
  const report = r.reports[0]
  t.is(report.worked, 'updater')
  t.alike(report.steps, ['peers', 'updater'])
  t.is(report.peers, 2)
  t.is(report.bytes, 9200)
  t.is(report.rounds, 0)
  t.ok(report.seconds >= (S.STALL_MS + S.STEP_MS) / 1000)
  t.is(r.dog.status().last.worked, 'updater')
  t.ok(r.changes.some((s) => s.step === 'peers'))
})

test('bytes on disk count as moving (a mirror copying from blocks already here)', async (t) => {
  const r = rig(t)
  r.dog.arm()
  for (let i = 0; i < 20; i++) {
    r.state.disk += 4096
    await r.advance(10000)
  }
  t.alike(r.steps, [])
  r.state.disk = 0
  await r.advance(10000)
  r.state.disk = 10
  await r.advance(10000)
  t.alike(r.steps, [])
})

test('all three steps fail: one report, a wait that grows, then the steps again', async (t) => {
  const r = rig(t)
  r.dog.arm()
  await r.advance(S.STALL_MS + 3 * S.STEP_MS)
  t.alike(r.steps, ['peers', 'updater', 'restart'])
  t.is(r.reports.length, 1)
  t.is(r.reports[0].worked, null)
  t.is(r.reports[0].rounds, 1)
  const status = r.dog.status()
  t.is(status.round, 1)
  t.is(status.step, null)
  const wall = r.clock.now + WALL
  t.ok(status.retryAt > wall && status.retryAt <= wall + S.ROUND_BACKOFF[0])
  await r.advance(S.ROUND_BACKOFF[0] - 10000)
  t.alike(r.steps, ['peers', 'updater', 'restart'], 'waits the backoff')
  await r.advance(10000)
  t.alike(r.steps, ['peers', 'updater', 'restart', 'peers'])
  await r.advance(3 * S.STEP_MS)
  t.is(r.dog.status().round, 2)
  t.is(r.dog.status().retryAt - r.clock.now - WALL <= S.ROUND_BACKOFF[1], true)
  t.ok(r.dog.status().retryAt - r.clock.now - WALL > S.ROUND_BACKOFF[0])
  t.is(r.reports.length, 1, 'one report per stall')
  r.dog.stall.round = 9
  r.dog.stall.retryAt = null
  r.dog.stall.step = 'restart'
  r.dog.stall.stepAt = r.clock.now - S.STEP_MS
  await r.advance(10000)
  t.ok(r.dog.status().retryAt - r.clock.now - WALL <= S.ROUND_BACKOFF[3])
  t.ok(r.dog.status().retryAt - r.clock.now - WALL > S.ROUND_BACKOFF[2])
  r.dog.disarm({ done: true })
  t.is(r.dog.status().stalled, false)
  t.is(r.dog.status().last.worked, 'restart')
  t.is(r.reports.length, 1)
})

test('asleep or offline: the wait starts again', async (t) => {
  const r = rig(t)
  r.dog.arm()
  await r.advance(S.STALL_MS - 20000)
  r.clock.now += 60 * 60 * 1000
  await r.advance(10000)
  t.alike(r.steps, [])
  await r.advance(S.STALL_MS - 20000)
  t.alike(r.steps, [], 'counted from the wake')
  r.state.online = false
  await r.advance(10 * 60 * 1000)
  t.alike(r.steps, [])
  r.state.online = true
  await r.advance(S.STALL_MS - 10000)
  t.alike(r.steps, [])
  await r.advance(10000)
  t.alike(r.steps, ['peers'])
  r.clock.now += 60 * 60 * 1000
  await r.advance(10000)
  await r.advance(S.STEP_MS - 20000)
  t.alike(r.steps, ['peers'])
  await r.advance(20000)
  t.alike(r.steps, ['peers', 'updater'])
})

test('the computer woke: the wait and the step start again from the wake', async (t) => {
  const r = rig(t)
  r.dog.woke()
  t.is(r.dog.quietSince, 0, 'nothing to do while disarmed')
  r.dog.arm()
  await r.advance(S.STALL_MS - 20000)
  r.clock.wall += 60 * 60 * 1000
  r.dog.woke()
  const wake = r.clock.now + r.clock.wall
  await r.advance(20000)
  t.alike(r.steps, [], 'the quiet before the sleep is not counted')
  await r.advance(S.STALL_MS - 20000)
  t.alike(r.steps, ['peers'])
  t.is(r.dog.status().since, wake, 'shown from the wake')
  await r.advance(S.STEP_MS - 10000)
  r.dog.woke()
  await r.advance(10000)
  t.alike(r.steps, ['peers'], 'the step gets its whole time after the wake')
  await r.advance(S.STEP_MS - 10000)
  t.alike(r.steps, ['peers', 'updater'])
})

test('a sample that fails counts as quiet; a step that throws lets the next one come', async (t) => {
  const r = rig(t, {
    recover: (step) => (step === 'peers' ? Promise.reject(new Error('no swarm')) : null)
  })
  r.state.fail = new Error('disk')
  r.dog.arm()
  await r.advance(S.STALL_MS)
  t.alike(r.steps, ['peers'])
  r.state.fail = null
  await r.advance(S.STEP_MS)
  t.alike(r.steps, ['peers', 'updater'])
})

test('a slow step: no look runs while it does, and its time starts when it is done', async (t) => {
  let release = null
  const r = rig(t, {
    recover: (step) => (step === 'peers' ? new Promise((resolve) => (release = resolve)) : null)
  })
  r.dog.arm()
  await r.advance(S.STALL_MS - 10000)
  r.clock.now += 10000
  const due = [...r.pending]
  r.pending.clear()
  const looking = due[0].fn()
  await new Promise((resolve) => setImmediate(resolve))
  t.ok(r.dog.busy)
  await r.dog.look()
  t.is(r.pending.size, 1)
  r.clock.now += 60000
  release()
  await looking
  t.is(r.dog.stall.stepAt, r.clock.now)
})

test('disarm: a held download drops the stall quietly; close stops it all', async (t) => {
  const r = rig(t)
  r.dog.arm()
  await r.advance(S.STALL_MS)
  t.is(r.dog.status().stalled, true)
  r.dog.disarm()
  t.is(r.dog.status().stalled, false)
  t.is(r.dog.status().last, null)
  t.is(r.reports.length, 0)
  t.is(r.pending.size, 0)
  r.dog.disarm()
  await r.dog.look()
  r.dog.close()
  r.dog.arm()
  t.is(r.pending.size, 0)
  await r.dog.look()
})

test('a look that ends after a disarm does nothing more', async (t) => {
  let release = null
  const r = rig(t)
  r.dog.sample = () => new Promise((resolve) => (release = resolve))
  r.dog.arm()
  const looking = r.dog.look()
  r.dog.disarm()
  release({ got: 1, disk: 0, peers: 0, bytes: 0 })
  await looking
  t.is(r.pending.size, 0)
})

test('a stall that ends before any step ran, and one with no sample at all', async (t) => {
  const r = rig(t)
  r.state.fail = new Error('no sample')
  r.dog.arm()
  await r.advance(S.STALL_MS)
  t.is(r.reports.length, 0)
  t.is(r.dog.stall.peers, 0)
  r.dog.stall.step = null
  r.dog.disarm({ done: true })
  t.is(r.reports[0].worked, 'peers')
  t.is(r.dog.status().last.worked, 'peers')
  const s = rig(t)
  s.dog.armed = true
  s.dog.stall = {
    since: 0,
    quietSince: 0,
    step: null,
    tried: [],
    round: 0,
    peers: 1,
    bytes: 2,
    reported: false
  }
  s.dog._ended(undefined, undefined)
  t.is(s.reports[0].worked, null)
  t.is(s.reports[0].peers, 1)
  t.is(s.dog.status().last.worked, null)
})

test('the wall clock set back moves nothing; set ahead, it only starts the wait again', async (t) => {
  const r = rig(t)
  r.dog.arm()
  await r.advance(S.STALL_MS - 20000)
  r.clock.wall -= 60 * 60 * 1000
  await r.advance(10000)
  t.alike(r.steps, [])
  await r.advance(10000)
  t.alike(r.steps, ['peers'], 'at STALL_MS of the monotonic clock')
  r.clock.wall += S.SLEPT_MS
  await r.advance(S.STEP_MS)
  t.alike(r.steps, ['peers', 'updater'], 'a drift up to SLEPT_MS is not a sleep')
  r.clock.wall += 2 * 60 * 60 * 1000
  await r.advance(S.STEP_MS)
  t.alike(r.steps, ['peers', 'updater'], 'a jump ahead never brings a step closer')
  await r.advance(10000)
  t.alike(r.steps, ['peers', 'updater', 'restart'])
})

test('a sleep only the wall clock saw: the wait starts again from the wake', async (t) => {
  const r = rig(t)
  r.dog.arm()
  await r.advance(S.STALL_MS - 20000)
  r.clock.wall += 60 * 60 * 1000
  await r.advance(10000)
  const wake = r.clock.now + r.clock.wall
  await r.advance(S.STALL_MS - 10000)
  t.alike(r.steps, [], 'the quiet before the sleep is not counted')
  await r.advance(10000)
  t.alike(r.steps, ['peers'])
  t.is(r.dog.status().since, wake)
})

test('a wake in the backoff: the whole backoff again from the wake', async (t) => {
  const r = rig(t)
  r.dog.arm()
  await r.advance(S.STALL_MS + 3 * S.STEP_MS)
  t.is(r.dog.status().round, 1)
  await r.advance(S.ROUND_BACKOFF[0] - 20000)
  r.dog.woke()
  const wake = r.clock.now + r.clock.wall
  t.is(r.dog.status().retryAt, wake + S.ROUND_BACKOFF[0])
  t.alike(r.changes.at(-1), r.dog.status(), 'the window hears the new time')
  await r.advance(S.ROUND_BACKOFF[0] - 10000)
  t.alike(r.steps, ['peers', 'updater', 'restart'], 'not by the backoff from before the sleep')
  await r.advance(10000)
  t.alike(r.steps, ['peers', 'updater', 'restart', 'peers'])

  const s = rig(t)
  s.dog.arm()
  await s.advance(S.STALL_MS + 3 * S.STEP_MS)
  s.clock.wall += 60 * 60 * 1000
  await s.advance(S.ROUND_BACKOFF[0])
  t.alike(s.steps, ['peers', 'updater', 'restart'], 'a sleep the wall clock saw pushes it too')
  await s.advance(10000)
  t.alike(s.steps, ['peers', 'updater', 'restart', 'peers'])
})

test('a wake in a stall: since, at and seconds tell the same time', async (t) => {
  const r = rig(t)
  r.dog.arm()
  await r.advance(S.STALL_MS)
  t.is(r.dog.status().stalled, true)
  r.clock.wall += 60 * 60 * 1000
  r.dog.woke()
  const wake = r.clock.now + r.clock.wall
  t.is(r.dog.status().since, wake)
  await r.advance(30000)
  r.state.got += 1
  await r.advance(10000)
  const { last } = r.dog.status()
  t.is(last.since, wake)
  t.is(last.seconds, 40)
  t.is(last.at - last.since, 40000)
  t.is(r.reports[0].seconds, 40)
  t.is(r.reports[0].at, last.at)
})

test('what is shown: stamps of the wall clock, durations of the monotonic one', async (t) => {
  const r = rig(t)
  r.dog.arm()
  const armed = r.clock.now + r.clock.wall
  await r.advance(S.STALL_MS + 3 * S.STEP_MS)
  t.is(r.reports[0].at, r.clock.now + r.clock.wall)
  r.clock.wall -= 5 * 60 * 1000
  const status = r.dog.status()
  t.is(status.since, armed, 'the time it began, as stamped then')
  t.is(status.retryAt, r.dog.stall.retryAt + r.clock.wall, 'the retry in the clock of now')
  r.clock.now += 3000
  t.is(r.dog.status().retryAt, status.retryAt, 'the same between looks')
  r.state.got += 1
  await r.advance(10000)
  const last = r.dog.status().last
  t.is(last.at, r.clock.now + r.clock.wall)
  t.is(last.since, armed)
  t.is(last.seconds, Math.round((r.clock.now - 1000) / 1000))
})

test('defaults: real timers and clock, an online computer', async (t) => {
  const dog = new S.Watchdog({
    sample: () => Promise.resolve(null),
    recover: () => Promise.resolve()
  })
  t.is(dog.online(), true)
  dog.onchange()
  dog.onreport()
  dog.arm()
  t.ok(dog._timer)
  await dog.look()
  dog.close()
  t.is(dog._timer, null)
})

test('defaults: shown times are real dates', (t) => {
  const reports = []
  const dog = new S.Watchdog({
    sample: () => Promise.resolve(null),
    recover: () => Promise.resolve(),
    onreport: (r) => reports.push(r)
  })
  t.teardown(() => dog.close())
  t.ok(Math.abs(dog.mono() - performance.now()) < 1000, 'the monotonic clock by default')
  dog.arm()
  dog.stall = {
    since: dog.quietAt,
    quietSince: dog.quietSince,
    step: 'peers',
    tried: ['peers'],
    round: 1,
    retryAt: dog.mono() + 60000,
    peers: 0,
    bytes: 0,
    reported: false
  }
  const near = (at, expected) => Math.abs(at - expected) < 5000
  t.ok(near(dog.status().since, Date.now()))
  t.ok(near(dog.status().retryAt, Date.now() + 60000))
  dog.disarm({ done: true })
  t.ok(near(dog.status().last.at, Date.now()))
  t.ok(near(dog.status().last.since, Date.now()))
  t.ok(near(reports[0].at, Date.now()))
})

test('stuckStreams: the connections asked for blocks that are still open, once each', (t) => {
  const a = { destroyed: false }
  const b = { destroyed: true }
  const c = { destroyed: false }
  const cores = [
    {
      peers: [
        { inflight: 3, stream: a },
        { inflight: 0, stream: c },
        { inflight: 1, stream: b },
        { inflight: 2, stream: null }
      ]
    },
    { peers: [{ inflight: 5, stream: a }] },
    null,
    {}
  ]
  t.alike(S.stuckStreams(cores), [a])
})
