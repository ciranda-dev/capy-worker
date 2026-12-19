// A modified app can flood its own core and Autobase downloads every writer's core
const { FUTURE } = require('./checks')

const BLOCKS_PER_HOUR = 2_000_000
const BYTES_PER_HOUR = 4 * 1024 * 1024 * 1024
const BLOCK_FLOOR = 200_000
const BYTE_FLOOR = 512 * 1024 * 1024
const MIN_MS = 5 * 1000
const KEEP_BLOCKS = 100_000

function floods(sample, limits = {}) {
  const {
    blocksPerHour = BLOCKS_PER_HOUR,
    bytesPerHour = BYTES_PER_HOUR,
    blockFloor = BLOCK_FLOOR,
    byteFloor = BYTE_FLOOR,
    minMs = MIN_MS
  } = limits
  const { blocks = 0, bytes = 0, ms = 0 } = sample
  if (ms < minMs) return false
  if (blocks < blockFloor && bytes < byteFloor) return false
  const hours = ms / (60 * 60 * 1000)
  return blocks / hours > blocksPerHour || bytes / hours > bytesPerHour
}

const DAY_US = 24 * 60 * 60 * 1000 * 1000
const MAX_CLAIM = 4_000_000_000_000
const PACE = {
  blocksPerDay: 2_000_000,
  bytesPerDay: 8 * 1024 * 1024 * 1024,
  toleranceMs: 12 * 60 * 60 * 1000
}

function pace(state, { at = null, bytes = 0, from = 0 }, limits = PACE) {
  let clock = state.clock
  if (from !== null && Number.isSafeInteger(at) && at >= 0) {
    const us = Math.min(at, MAX_CLAIM) * 1000
    if (us >= from) clock = Math.max(clock, us)
  }
  return {
    clock,
    blocks: Math.max(state.blocks, clock) + Math.ceil(DAY_US / limits.blocksPerDay),
    bytes: Math.max(state.bytes, clock) + Math.ceil((bytes * DAY_US) / limits.bytesPerDay)
  }
}

function capped(at, max) {
  if (at === null || max === 0) return at
  return Math.min(at, max / 1000 + FUTURE)
}

function paced(paces, now, from, limits = PACE) {
  const ceiling = (now + FUTURE) * 1000
  const state = from !== null && from > ceiling ? paces.free : paces.anchored
  const clock = Math.min(state.clock, ceiling)
  const tolerance = limits.toleranceMs * 1000
  return state.blocks - clock > tolerance || state.bytes - clock > tolerance
}

module.exports = {
  floods,
  pace,
  capped,
  paced,
  PACE,
  MAX_CLAIM,
  BLOCKS_PER_HOUR,
  BYTES_PER_HOUR,
  BLOCK_FLOOR,
  BYTE_FLOOR,
  MIN_MS,
  KEEP_BLOCKS
}
