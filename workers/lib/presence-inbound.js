const c = require('compact-encoding')
const { Budget } = require('./budget')

// What one connection may send, by message index, checked before decoding so a flood costs a
// length check, not a JSON.parse: [count, window in ms, bytes]
const INBOUND = [
  [32, 4000, 64 * 1024], // 0 hello
  [40, 1000, 0], // 1 typing
  [80, 1000, 256 * 1024], // 2 voice state
  [8, 2000, 0], // 3 end of the call
  [40, 1000, 0], // 4 keyframe, camera
  [40, 1000, 0], // 5 keyframe, screen
  [200, 2000, 512 * 1024], // 6 live canvas
  [32, 2000, 32 * 1024], // 7 call event
  [8, 2000, 8 * 1024], // 8 erase
  [96, 10000, 8 * 1024 * 1024], // 9 message keys
  [32, 2000, 128 * 1024], // 10 round
  [32, 2000, 128 * 1024], // 11 deck
  [48, 5000, 48 * 1024], // 12 deck page wanted
  [32, 5000, 16 * 1024 * 1024], // 13 deck page
  [32, 2000, 128 * 1024], // 14 breakout
  [32, 2000, 128 * 1024], // 15 poll
  [24, 10000, 24 * 1024], // 16 the test before a call
  [16, 10000, 256 * 1024], // 17 removals from a call
  [16, 10000, 256 * 1024] // 18 Ask to join verdicts
]
// Over what an app sends, with room for fixed windows: at 60 frames in 2 s a 30 fps camera
// lost a frame in each window that caught a 61st, and each stopped the picture until a keyframe
const MEDIA_IN = {
  audio: { count: 100, window: 1000 },
  fragments: { count: 12000, window: 1000 }, // ~11 MB/s of video datagrams, both tracks
  partials: { count: 240, window: 1000 }, // frames begun, both tracks
  frames: { count: 80, bytes: 4 * 1024 * 1024, window: 2000 } // whole frames, per track
}
// Past this many unread bytes on a connection, optional large messages aren't sent to it
const BACKLOG = 4 * 1024 * 1024
// An identity's channels share its budgets; 8 is far over the devices anyone has open at once
const PER_IDENTITY = 8
// Identities the room never admitted share one pool, so minting identities gets no more
const POOL = 8
const POOL_CHANNELS = 2 * POOL
const POOLED = '*' // the pool's key among identities' (which are hex)
const ANONYMOUS = 4 // a channel that proved nobody gets budgets this many times smaller

function scaled({ count, bytes, window }, times) {
  return { count: count * times, bytes: bytes === undefined ? undefined : bytes * times, window }
}

function inboundBudgets(divide) {
  return INBOUND.map(([count, window, bytes]) => {
    return new Budget({
      count: Math.max(1, Math.floor(count / divide)),
      window,
      bytes: bytes ? Math.floor(bytes / divide) : Infinity
    })
  })
}

// c.json with a size cap: Protomux takes a decode error for a bug (safety-catch rethrows it), so
// a bad message decodes to undefined; the length is read first so an oversized one is never a
// string. With `sized`, it decodes to { size, value }
function jsonUpTo(max, { sized = false } = {}) {
  return {
    preencode: c.json.preencode,
    encode: c.json.encode,
    bytes(state) {
      return lengthOf(state)
    },
    decode(state) {
      try {
        const bytes = lengthOf(state)
        if (bytes === null || bytes > max * 3) return undefined
        const text = c.string.decode(state)
        if (text.length > max) return undefined
        const value = JSON.parse(text)
        return sized ? { size: text.length, value } : value
      } catch {
        return undefined
      }
    }
  }
}

function lengthOf(state) {
  const start = state.start
  let bytes = null
  try {
    bytes = c.uint.decode(state)
  } catch {}
  state.start = start
  return bytes
}

const DROPPED = Symbol('dropped')

// A message this side wouldn't take now (`when`), or past its budget, is skipped unread
function budgeted(encoding, budgetOf, when) {
  return {
    preencode: encoding.preencode,
    encode: encoding.encode,
    decode(state) {
      const bytes = encoding.bytes ? encoding.bytes(state) || 0 : 0
      if (!when() || !budgetOf().take(bytes)) {
        state.start = state.end
        return DROPPED
      }
      return encoding.decode(state)
    }
  }
}

function recent(times = [], now, window) {
  return times.filter((at) => now - at < window)
}

module.exports = {
  INBOUND,
  MEDIA_IN,
  BACKLOG,
  PER_IDENTITY,
  POOL,
  POOL_CHANNELS,
  POOLED,
  ANONYMOUS,
  DROPPED,
  scaled,
  inboundBudgets,
  jsonUpTo,
  budgeted,
  recent
}
