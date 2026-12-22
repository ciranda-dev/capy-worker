const c = require('compact-encoding')
const { Budget } = require('./budget')

const INBOUND = [
  [32, 4000, 64 * 1024],
  [40, 1000, 0],
  [80, 1000, 256 * 1024],
  [8, 2000, 0],
  [40, 1000, 0],
  [40, 1000, 0],
  [200, 2000, 512 * 1024],
  [32, 2000, 32 * 1024],
  [8, 2000, 8 * 1024],
  [96, 10000, 8 * 1024 * 1024],
  [32, 2000, 128 * 1024],
  [32, 2000, 128 * 1024],
  [48, 5000, 48 * 1024],
  [32, 5000, 16 * 1024 * 1024],
  [32, 2000, 128 * 1024],
  [32, 2000, 128 * 1024],
  [24, 10000, 24 * 1024],
  [16, 10000, 256 * 1024],
  [16, 10000, 256 * 1024],
  [16, 10000, 16 * 1024]
]
// headroom over what apps send: fixed windows at 60 frames per 2 s dropped camera frames
const MEDIA_IN = {
  audio: { count: 100, window: 1000 },
  fragments: { count: 12000, window: 1000 },
  partials: { count: 240, window: 1000 },
  frames: { count: 80, bytes: 4 * 1024 * 1024, window: 2000 }
}
const BACKLOG = 4 * 1024 * 1024
const PER_IDENTITY = 8
const POOL = 8
const POOL_CHANNELS = 2 * POOL
const POOLED = '*'
const ANONYMOUS = 4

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

// Protomux rethrows decode errors as bugs, so a bad message decodes to undefined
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
