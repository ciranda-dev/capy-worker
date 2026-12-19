const held = new Map()
const watchers = new Set()

function hold(kind = 'upload') {
  const token = {}
  held.set(token, kind)
  tell()
  let done = false
  return function release() {
    if (done) return
    done = true
    held.delete(token)
    tell()
  }
}

async function during(kind, promise) {
  const release = hold(kind)
  try {
    return await promise
  } finally {
    release()
  }
}

function count() {
  return held.size
}

function kinds() {
  return [...new Set(held.values())].sort()
}

function watch(fn) {
  watchers.add(fn)
  return () => watchers.delete(fn)
}

function tell() {
  const now = { count: count(), kinds: kinds() }
  for (const fn of watchers) fn(now)
}

module.exports = { hold, during, count, kinds, watch }
