const test = require('brittle')
const { EventEmitter } = require('events')
const { watchParent, aliveOf, EVERY } = require('../workers/lib/orphan')

// A worker stops once the app that started it is gone, whether its pipe says so (it
// ends, or closes after a failed write and never ends) or its parent is no longer the app

// Timers the test turns by hand: tick() runs the interval once
function clock() {
  const timers = {
    every: null,
    unrefs: 0,
    cleared: 0,
    run: null,
    setInterval(fn, every) {
      timers.run = fn
      timers.every = every
      return { unref: () => timers.unrefs++ }
    },
    clearInterval() {
      timers.cleared++
      timers.run = null
    },
    tick() {
      timers.run?.()
    }
  }
  return timers
}

function watch({ ppid = () => 500, alive = () => true, pipe = new EventEmitter(), gone } = {}) {
  const timers = clock()
  const heard = []
  const watcher = watchParent({
    pipe,
    ppid,
    alive,
    gone: gone || ((why) => heard.push(why)),
    timers
  })
  return { watcher, timers, heard, pipe }
}

test('should stop when the pipe ends, and only once', (t) => {
  const { watcher, timers, heard, pipe } = watch()
  t.is(watcher.parent, 500)
  t.is(timers.every, EVERY, 'the parent is looked at every second')
  t.is(timers.unrefs, 1, 'on a timer that keeps nothing alive')
  t.absent(watcher.gone)
  pipe.emit('end')
  pipe.emit('close')
  pipe.emit('error', new Error('EPIPE'))
  t.alike(heard, ['pipe-end'], 'the first sign only')
  t.ok(watcher.gone)
  t.is(timers.cleared, 1, 'and the parent is no longer looked at')
})

test('should stop when the pipe closes without ending, as after a write the app never read', (t) => {
  const { heard, pipe } = watch()
  pipe.emit('close')
  t.alike(heard, ['pipe-close'])
  const failed = watch()
  failed.pipe.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }))
  t.alike(failed.heard, ['pipe-error'], 'an error is a sign too, never thrown')
})

test('should stop when the parent is no longer the app', (t) => {
  // macOS and Linux: the orphan goes to launchd, init or a subreaper
  let ppid = 500
  const posix = watch({ ppid: () => ppid })
  posix.timers.tick()
  t.alike(posix.heard, [], 'the app still there')
  ppid = 1
  posix.timers.tick()
  t.alike(posix.heard, ['parent'])
  posix.timers.tick()
  t.alike(posix.heard, ['parent'], 'once')

  // Windows: the ppid stays, the process is gone
  let there = true
  const windows = watch({ alive: () => there })
  windows.timers.tick()
  t.alike(windows.heard, [])
  there = false
  windows.timers.tick()
  t.alike(windows.heard, ['parent'])
})

test('should take a look that fails as no answer, so a doubt never stops the worker', (t) => {
  let calls = 0
  const flaky = watch({
    ppid: () => {
      if (++calls > 1) throw new Error('no answer')
      return 500
    },
    alive: () => {
      throw new Error('no answer')
    }
  })
  flaky.timers.tick()
  flaky.timers.tick()
  t.alike(flaky.heard, [], 'still running')
  t.absent(flaky.watcher.gone)
})

test('should watch only the pipe when the parent cannot be told', (t) => {
  for (const ppid of [
    () => {
      throw new Error('no ppid here')
    },
    () => 0,
    () => 'x'
  ]) {
    const { timers, heard, pipe } = watch({ ppid })
    t.is(timers.run, null, 'no timer')
    pipe.emit('end')
    t.alike(heard, ['pipe-end'])
  }
  // A parent that is pid 1 from the start is watched: only a change says it went
  let ppid = 1
  const first = watch({ ppid: () => ppid })
  first.timers.tick()
  t.alike(first.heard, [])
  ppid = 7
  first.timers.tick()
  t.alike(first.heard, ['parent'])
})

test('should go on when gone() throws, and stop() ends the looks', (t) => {
  const pipe = new EventEmitter()
  const timers = clock()
  const watcher = watchParent({
    ppid: () => 500,
    alive: () => true,
    gone: () => {
      throw new Error('boom')
    },
    pipe,
    timers
  })
  pipe.emit('end')
  t.ok(watcher.gone, 'the worker stops anyway')
  const quiet = watch()
  quiet.watcher.stop()
  quiet.watcher.stop()
  t.is(quiet.timers.cleared, 1)
  quiet.timers.tick()
  t.alike(quiet.heard, [])
  const alone = watchParent({ ppid: () => 500, alive: () => true, gone: () => {}, timers })
  t.absent(alone.gone, 'with no pipe, the parent alone')
  alone.stop()
})

test('should say whether a process is there from signal 0', (t) => {
  const sent = []
  t.ok(aliveOf((pid, signal) => sent.push([pid, signal]))(42))
  t.alike(sent, [[42, 0]], 'signal 0 sends nothing')
  const answer = (err) => () => {
    throw err
  }
  t.absent(aliveOf(answer(Object.assign(new Error('no such process'), { code: 'ESRCH' })))(42))
  t.ok(aliveOf(answer(Object.assign(new Error('not permitted'), { code: 'EPERM' })))(1), 'EPERM')
  t.ok(aliveOf(answer(null))(42), 'a doubt is taken as there')
})

test('should look at the parent on the real timers', async (t) => {
  let ppid = 500
  // the watcher's own timer keeps nothing alive: this one keeps the test waiting for it
  const keep = setTimeout(() => {}, 5000)
  const done = new Promise((resolve) => {
    watchParent({ ppid: () => ppid, alive: () => true, gone: resolve, every: 5 })
  })
  ppid = 1
  t.is(await done, 'parent')
  clearTimeout(keep)
})
