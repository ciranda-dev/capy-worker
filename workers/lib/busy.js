// What this device is writing into its stores right now, worker-wide: a file read off
// disk or sent in pieces into a room's Hyperblobs (files.js Uploads, a big file's "Adding" too),
// files added to a room's Files (drives.js put), a video or voice message whose pieces are still
// being written (room-media.js clips). The update that restarts by itself waits while any is under
// way (workers/main.js says the count to main as { type: 'uploads' }, electron/autoupdate.js reads
// it). One tally for the process: each hold() returns its own release, which counts once.

const held = new Map() // token -> kind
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

// Holds while `promise` runs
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

// The kinds under way, each once, sorted
function kinds() {
  return [...new Set(held.values())].sort()
}

// fn({ count, kinds }) at each change; returns a function that stops it
function watch(fn) {
  watchers.add(fn)
  return () => watchers.delete(fn)
}

function tell() {
  const now = { count: count(), kinds: kinds() }
  for (const fn of watchers) fn(now)
}

module.exports = { hold, during, count, kinds, watch }
