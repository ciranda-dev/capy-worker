const EVERY = 1000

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
    } catch {}
  }

  if (pipe) {
    pipe.on('end', () => end('pipe-end'))
    pipe.on('close', () => end('pipe-close'))
    pipe.on('error', () => end('pipe-error'))
  }

  if (Number.isInteger(parent) && parent > 0) {
    timer = timers.setInterval(() => look(), every)
    timer.unref()
  }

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

// signal 0 only checks: ESRCH means gone, EPERM means alive (someone else's)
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
