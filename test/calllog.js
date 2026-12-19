const test = require('brittle')
const { CallLog, LagMeter, isLine, EVERY, KEEP, KEEP_AFTER } = require('../workers/lib/calllog')

// Workers/lib/calllog.js: a call's diagnostics on this device, a line a second, and
// how late the worker's event loop runs

function clock(start = 1000) {
  const now = { ms: start }
  return { now, fn: () => now.ms }
}

function fakeTimers() {
  const timers = { set: 0, cleared: 0, beat: null }
  timers.setInterval = (fn, ms) => {
    timers.set++
    timers.beat = fn
    timers.every = ms
    return 7
  }
  timers.clearInterval = (id) => {
    if (id === 7) timers.cleared++
  }
  return timers
}

test('LagMeter: the most the loop was late since the last read', (t) => {
  const { now, fn } = clock()
  const timers = fakeTimers()
  const meter = new LagMeter({ now: fn, timers })
  t.is(meter.read(), null, 'nothing before it runs')
  t.absent(meter.running)

  meter.start()
  meter.start() // once
  t.is(timers.set, 1)
  t.is(timers.every, EVERY)
  t.ok(meter.running)

  now.ms += EVERY
  timers.beat() // on time
  now.ms += EVERY + 120
  timers.beat() // 120 ms late
  now.ms += EVERY + 30
  timers.beat()
  t.is(meter.read(), 120, 'the worst beat of the second')
  t.is(meter.read(), 0, 'and it starts over')

  now.ms += EVERY + 400 // stuck now, the beat not fired yet
  t.is(meter.read(), 400, 'a loop stuck at this moment is late already')

  meter.stop()
  meter.stop()
  t.is(timers.cleared, 1)
  t.is(meter.read(), null)
})

test('LagMeter: runs on the real timers by default', async (t) => {
  const meter = new LagMeter()
  meter.start()
  await new Promise((resolve) => setTimeout(resolve, EVERY * 3))
  const lag = meter.read()
  t.ok(Number.isInteger(lag) && lag >= 0, 'a number of ms')
  meter.stop()
})

test('CallLog: a line a second with what was measured, and the AI at work', (t) => {
  const { now, fn } = clock()
  const log = new CallLog({ now: fn })
  t.is(log.add({}), null, 'nothing before a call')
  t.is(log.summary(), null)

  log.start()
  t.is(log.summary(), null, 'nothing before its first line')
  t.is(log.add(), '0 - - links=0', 'nobody in it yet')

  now.ms += 1000
  log.setBusy({ asr: true, nmt: true, llm: 'yes' })
  const poor = {
    level: 'poor',
    rtt: 420.4,
    lost: 9.04,
    jitter: 31,
    relayed: true,
    video: { camera: { lost: 3.25 }, screen: { lost: null } }
  }
  const good = { level: 'good', rtt: 600, lost: 0, jitter: 2, relayed: false, video: null }
  t.is(
    log.add({ readings: [good, null, poor], sentBytes: 1000, lag: 12.6 }),
    '1 relay poor rtt=420 lost=9 video=3.3 jitter=31 lag=13 links=2 asr nmt',
    'the worst link: the level first'
  )

  now.ms += 1000
  log.setBusy() // nothing at work
  const line = log.add({ readings: [good], sentBytes: 101000, lag: null })
  t.is(
    line,
    '2 direct good rtt=600 lost=0 jitter=2 send=800 links=1',
    'the send rate since the last'
  )

  now.ms += 1000
  t.is(
    log.add({ readings: [{ level: null, rtt: null, lost: null, jitter: 0 }], sentBytes: 50 }),
    '3 direct - jitter=0 links=1',
    'a counter that went back gives no rate, and unknown measures are left out'
  )

  const same = { level: 'fair', rtt: 100, relayed: false }
  const longer = { level: 'fair', rtt: 300, relayed: true }
  now.ms += 1000
  t.ok(
    log.add({ readings: [same, longer, same] }).startsWith('4 relay fair rtt=300'),
    'a tie: the longer trip'
  )

  now.ms += 1000
  const unknown = { level: null, rtt: null }
  const tracks = {
    level: 'good',
    rtt: null,
    video: { camera: { lost: 1 }, screen: { lost: 2.5 }, x: null }
  }
  t.is(
    log.add({ readings: [unknown, tracks] }),
    '5 direct good video=2.5 links=2',
    'a level over none, and the worst of the tracks'
  )

  for (const entry of log.summary().lines) t.ok(isLine(entry), 'a report takes it: ' + entry)
  t.alike(log.summary().ongoing, true)
})

test('CallLog: what the window said of its camera and screen that second, once (1.0.18)', (t) => {
  const { now, fn } = clock()
  const log = new CallLog({ now: fn })
  log.setFrames({ camera: { read: 1, encoded: 1, dropped: 0, ms: 1000 } })
  log.start()
  t.is(log.add(), '0 - - links=0', 'a call that starts forgets what came before it')

  now.ms += 1000
  log.setBusy({ llm: true })
  log.setFrames({
    camera: { read: 24, encoded: 22, dropped: 2, ms: 1000 },
    screen: { read: 20, encoded: 4, dropped: 16, ms: 2000 }, // a window that stalled: per second
    hidden: true,
    minimized: true
  })
  t.is(
    log.add(),
    '1 - - links=0 cam=24/22/2 scr=10/2/8 hidden minimized llm',
    'frames a second read, encoded and dropped, then the page and its window'
  )
  now.ms += 1000
  t.is(log.add(), '2 - - links=0 llm', 'a second the window said nothing has none of it')

  now.ms += 1000
  log.setFrames({ screen: { read: 999999, encoded: 0, dropped: 0, ms: 1 }, hidden: 'yes' })
  t.is(log.add(), '3 - - links=0 scr=99999/0/0 llm', 'capped, and a word only for true')
  now.ms += 1000
  for (const track of [
    { read: 1, encoded: 1, dropped: 0 }, // no span
    { read: 1, encoded: 1, dropped: 0, ms: 0 },
    { read: 1, encoded: 1, dropped: 0, ms: 60001 },
    { read: 1.5, encoded: 1, dropped: 0, ms: 1000 },
    { read: 1, encoded: -1, dropped: 0, ms: 1000 },
    { read: 1, encoded: 1, ms: 1000 },
    'camera'
  ]) {
    log.setFrames({ camera: track })
    t.is(log.add().includes('cam='), false, 'a count that is no count: ' + JSON.stringify(track))
    now.ms += 1000
  }
  // The background effect's ms a frame (p50/p95), its level and the frames it dropped
  log.setFrames({ backdrop: { p50: 6.4, p95: 11.6, level: 1, dropped: 3 } })
  t.ok(log.add().endsWith('links=0 bg=6/12/1/3 llm'), 'the effect as the window measured it')
  now.ms += 1000
  for (const effect of [
    'fast',
    { p50: null, p95: 3, level: 0, dropped: 0 },
    { p50: 3, p95: -1, level: 0, dropped: 0 },
    { p50: 3, p95: 100000, level: 0, dropped: 0 },
    { p50: 3, p95: 4, level: 1.5, dropped: 0 },
    { p50: 3, p95: 4, level: 10, dropped: 0 },
    { p50: 3, p95: 4, level: 0, dropped: -2 }
  ]) {
    log.setFrames({ backdrop: effect })
    t.is(log.add().includes('bg='), false, 'numbers that are no numbers: ' + JSON.stringify(effect))
    now.ms += 1000
  }
  log.setFrames({ backdrop: { p50: 1, p95: 2, level: 3, dropped: 1e9 } })
  t.ok(log.add().includes('bg=1/2/3/99999'), 'dropped frames capped')
  now.ms += 1000
  log.setFrames()
  t.ok(log.add().endsWith('links=0 llm'), 'nothing said: no field')
  for (const entry of log.summary().lines) t.ok(isLine(entry), 'a report takes it: ' + entry)
})

test('CallLog: keeps the last lines, and the last call a while after it ended', (t) => {
  const { now, fn } = clock()
  const log = new CallLog({ now: fn, keep: 3, keepAfter: 5000 })
  log.start()
  for (let i = 0; i < 5; i++) {
    log.add()
    now.ms += 1000
  }
  t.alike(
    log.summary().lines.map((line) => line.split(' ')[0]),
    ['2', '3', '4'],
    'the newest ones'
  )

  log.end()
  log.end() // once
  t.is(log.add(), null, 'nothing after it ended')
  t.is(log.summary().ongoing, false)
  now.ms += 5000
  t.ok(log.summary(), 'still there')
  now.ms += 1
  t.is(log.summary(), null, 'and gone after a while')

  log.start()
  t.is(log.summary(), null, 'a new call starts empty')
  log.end()

  t.is(KEEP, 15 * 60)
  t.is(KEEP_AFTER, 10 * 60 * 1000)
  t.ok(new CallLog().now === Date.now, 'the real clock by default')
})

test('isLine: only the words and numbers the log writes', (t) => {
  t.ok(isLine('12 direct good rtt=80 lost=0.5 links=1'))
  t.ok(isLine('0 - -'))
  t.ok(isLine('5 relay poor send=900 lag=300 asr llm nmt'))
  t.absent(isLine('5 relay poor name=Ana'), 'no other measure')
  t.absent(isLine('5 relay poor rtt=80 ana'), 'no other word')
  t.ok(isLine('7 direct good links=1 cam=24/24/0 scr=10/9/1 hidden minimized asr'))
  t.ok(isLine('7 direct good links=1 minimized'))
  t.absent(isLine('7 direct good links=1 cam=24/24'), 'all three counts')
  t.absent(isLine('7 direct good links=1 cam=a/b/c'))
  t.absent(isLine('7 direct good links=1 minimized hidden'), 'in their order')
  t.absent(isLine('7 direct good links=1 mic=1/1/1'), 'no other track')
  t.absent(isLine('x relay poor'))
  t.absent(isLine('5 somewhere poor'))
  t.absent(isLine(5))
  t.absent(isLine('5 direct good' + ' links=1'.repeat(30)), 'not too long')
  // (7B): a catch-up's first token
  t.ok(isLine('9 direct good links=1 hidden catchup=424/primed llm'))
  t.ok(isLine('9 direct good links=1 catchup=2318/cold'))
  t.absent(isLine('9 direct good links=1 catchup=424/warm'), 'primed or cold')
  t.absent(isLine('9 direct good links=1 llm catchup=424/cold'), 'in its place')
  t.absent(isLine('9 direct good links=1 catchup=1234567/cold'), 'a number of its size')
})

test('CallLog: when a catch-up wrote its first token, once (1.0.21)', (t) => {
  const { now, fn } = clock()
  const log = new CallLog({ now: fn })
  log.setAi({ catchUp: { ttftMs: 5, primed: true } })
  log.start()
  t.is(log.add(), '0 - - links=0', 'a call that starts forgets what came before it')
  log.setBusy({ llm: true })
  log.setAi({ catchUp: { ttftMs: 424, primed: true } })
  now.ms += 1000
  t.is(log.add(), '1 - - links=0 catchup=424/primed llm')
  now.ms += 1000
  t.is(log.add(), '2 - - links=0 llm', 'said once')
  log.setAi({ catchUp: { ttftMs: 2318, primed: 'yes' } })
  now.ms += 1000
  t.is(log.add(), '3 - - links=0 catchup=2318/cold llm', 'only true is primed')
  for (const bad of [{ ttftMs: -1 }, { ttftMs: 1.5 }, { ttftMs: 1e9 }, { ttftMs: '9' }, null]) {
    log.setAi({ catchUp: bad })
    now.ms += 1000
    t.absent(log.add().includes('catchup'), 'nothing said of ' + JSON.stringify(bad))
  }
  log.setAi()
  now.ms += 1000
  t.absent(log.add().includes('catchup'))
  for (const entry of log.summary().lines) t.ok(isLine(entry), 'a report takes it: ' + entry)
})
