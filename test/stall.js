const test = require('brittle')
const S = require('../workers/lib/stall')

// An update's download that stops starts again by itself: the watchdog with a fake clock
// and stand-ins for what it samples and the steps it runs

function clockAndTimers() {
  const clock = { now: 1000 }
  const pending = new Set()
  const timers = {
    setTimeout: (fn, ms) => {
      const timer = { fn, at: clock.now + ms }
      pending.add(timer)
      return timer
    },
    clearTimeout: (timer) => pending.delete(timer)
  }
  // Moves the clock a tick at a time, running what is due (a computer awake all along)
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
    now: () => clock.now,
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
  r.dog.arm() // twice changes nothing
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
  // Bytes come: it worked, one report with numbers only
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
  // The folder emptied by a new updater, then growing again, is moving too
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
  t.ok(status.retryAt > r.clock.now && status.retryAt <= r.clock.now + S.ROUND_BACKOFF[0])
  await r.advance(S.ROUND_BACKOFF[0] - 10000)
  t.alike(r.steps, ['peers', 'updater', 'restart'], 'waits the backoff')
  await r.advance(10000)
  t.alike(r.steps, ['peers', 'updater', 'restart', 'peers'])
  await r.advance(3 * S.STEP_MS)
  t.is(r.dog.status().round, 2)
  t.is(r.dog.status().retryAt - r.clock.now <= S.ROUND_BACKOFF[1], true)
  t.ok(r.dog.status().retryAt - r.clock.now > S.ROUND_BACKOFF[0])
  t.is(r.reports.length, 1, 'one report per stall')
  // The later rounds wait at most the last backoff
  r.dog.stall.round = 9
  r.dog.stall.retryAt = null
  r.dog.stall.step = 'restart'
  r.dog.stall.stepAt = r.clock.now - S.STEP_MS
  await r.advance(10000)
  t.ok(r.dog.status().retryAt - r.clock.now <= S.ROUND_BACKOFF[3])
  t.ok(r.dog.status().retryAt - r.clock.now > S.ROUND_BACKOFF[2])
  // Then it lands: the stall ends as worked by the last step tried
  r.dog.disarm({ done: true })
  t.is(r.dog.status().stalled, false)
  t.is(r.dog.status().last.worked, 'restart')
  t.is(r.reports.length, 1)
})

test('asleep or offline: the wait starts again', async (t) => {
  const r = rig(t)
  r.dog.arm()
  await r.advance(S.STALL_MS - 20000)
  // The computer sleeps an hour: the timer comes late, which doesn't count as quiet
  r.clock.now += 60 * 60 * 1000
  await r.advance(10000)
  t.alike(r.steps, [])
  await r.advance(S.STALL_MS - 20000)
  t.alike(r.steps, [], 'counted from the wake')
  // Offline: nothing counts until it's back
  r.state.online = false
  await r.advance(10 * 60 * 1000)
  t.alike(r.steps, [])
  r.state.online = true
  await r.advance(S.STALL_MS - 10000)
  t.alike(r.steps, [])
  await r.advance(10000)
  t.alike(r.steps, ['peers'])
  // A sleep during a step gives the step its whole time again
  r.clock.now += 60 * 60 * 1000
  await r.advance(10000)
  await r.advance(S.STEP_MS - 20000)
  t.alike(r.steps, ['peers'])
  await r.advance(20000)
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
  // The look that starts the step doesn't wait for it here
  r.clock.now += 10000
  const due = [...r.pending]
  r.pending.clear()
  const looking = due[0].fn()
  await new Promise((resolve) => setImmediate(resolve))
  t.ok(r.dog.busy)
  await r.dog.look() // busy: only schedules the next look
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
  r.dog.disarm() // nothing under way
  await r.dog.look() // not armed: nothing
  r.dog.close()
  r.dog.arm() // closed: stays off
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
  // A step that left no name (cleared) still ends as the last one tried
  r.dog.stall.step = null
  r.dog.disarm({ done: true })
  t.is(r.reports[0].worked, 'peers')
  t.is(r.dog.status().last.worked, 'peers')
  // Nothing tried at all
  const s = rig(t)
  s.dog.armed = true
  s.dog.stall = { since: 0, step: null, tried: [], round: 0, peers: 1, bytes: 2, reported: false }
  s.dog._ended(undefined, undefined)
  t.is(s.reports[0].worked, null)
  t.is(s.reports[0].peers, 1)
  t.is(s.dog.status().last.worked, null)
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
  await dog.look() // a null sample counts as quiet
  dog.close()
  t.is(dog._timer, null)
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
