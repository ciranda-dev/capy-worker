// A worker the app started stops once the app is gone, however it went: it quit,
// crashed or was killed (a SIGKILL of Electron's main, Task Manager). Left running, the AI
// worker kept its models in memory (2 GB) for an hour with no parent, as the room worker had kept
// the store locked before 1.0.11.
//
// Two signs, whichever comes first, and gone(why) hears the first one only:
//   - its end of the pipe to main ('pipe-end', 'pipe-close', 'pipe-error'): the app was reading
//     when it went, and the pipe ends; or the worker was writing to it then, and the write fails
//     (EPIPE), the pipe closes and never ends. The AI worker heard only the end, so one that was
//     sending a transcript or a minutes' progress as the app died went on by itself
//   - its parent ('parent'): the app's process is no longer its parent (an orphan goes to launchd,
//     init or a subreaper, so its ppid changes on macOS and Linux) or no longer there (Windows
//     keeps the ppid of a process that is gone), looked at every `every` ms on a timer that keeps
//     nothing alive. A parent that is pid 1 from the start (an app run as a container's first
//     process) is watched the same way: only a change says it went. A look that fails says
//     nothing, so a doubt never stops the worker
//
// Pure: the pipe, the pids and the timers come in (Bare's os.ppid(), and aliveOf(os.kill): signal
// 0 to a process that isn't there answers ESRCH)
const EVERY = 1000 // ms between two looks at the parent

function watchParent({ pipe, ppid, alive, gone, every = EVERY, timers = globalThis }) {
  let over = false
  let timer = null
  const parent = attempt(ppid)

  function end(why) {
    if (over) return
    over = true
    stop()
    try {
      gone(why)
    } catch {} // the worker stops anyway
  }

  if (pipe) {
    pipe.on('end', () => end('pipe-end'))
    pipe.on('close', () => end('pipe-close'))
    pipe.on('error', () => end('pipe-error'))
  }

  if (Number.isInteger(parent) && parent > 0) {
    timer = timers.setInterval(() => look(), every)
    timer.unref() // Bare's timers and Node's have it
  }

  // never after end(), which stops the timer
  function look() {
    const now = attempt(ppid)
    const moved = Number.isInteger(now) && now !== parent
    if (moved || attempt(() => alive(parent)) === false) end('parent')
  }

  function stop() {
    if (timer !== null) timers.clearInterval(timer)
    timer = null
  }

  return {
    parent,
    stop,
    get gone() {
      return over
    }
  }
}

// Whether a process is there: signal 0 checks without sending anything. ESRCH says it isn't;
// EPERM says it is (someone else's), and any other answer is taken as there
function aliveOf(kill) {
  return (pid) => {
    try {
      kill(pid, 0)
      return true
    } catch (err) {
      return err?.code !== 'ESRCH'
    }
  }
}

function attempt(fn) {
  try {
    return fn()
  } catch {
    return null
  }
}

module.exports = { watchParent, aliveOf, EVERY }
