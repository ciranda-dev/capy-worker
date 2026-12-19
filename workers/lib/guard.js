// Whether one writer of a room is sending far more than apply would ever accept: a
// member running a modified app can append blocks to its own core as fast as it likes, and
// Autobase downloads every writer's core (it must linearize them), so without a guard that
// member could fill the others' disks. apply's own per-writer caps (rules.MAX_CALL_* and the
// message/reaction/etc. checks) bound what *counts*, not what is *stored*: a skipped block is
// still downloaded and kept. This guard is a local refusal: this device watches how fast each
// writer's core grows and, far above any honest rate, stops reading and downloading that core
// here (room.js refuses the writer through refuse.js, stops its core and clears the overflow) and
// shows the person so the owner or an admin can remove them. It never touches another device.
//
// The thresholds are a wide margin over the busiest honest use. apply accepts, per person per
// call, 20,000 transcript utterances and 1,000,000 characters (rules.js); add messages,
// reactions, receipts, canvas and notes and a very busy member still writes well under 100,000
// blocks and a few hundred MB in an hour. The guard allows an order of magnitude more before it
// acts, and only after a floor (so a legitimate burst — a big paste of files' records, a backlog
// syncing after days offline — is never mistaken for a flood): a writer must be past the block
// floor or the byte floor, AND over a per-hour rate of blocks or bytes, to be judged flooding.
//
// Pure and deterministic given its inputs (no clock of its own: room.js passes the elapsed ms, a
// local measurement, never a signed time). It decides only what THIS device stops reading.
//
// that growth is only what this device watches being appended, from once it has
// taken in all it knew of the writer (room.js): a history it found already written (a device that
// just joined, or was offline a long time) is never growth here, since it all arrives at once. What
// judges a history is the pace (below), which reads nothing but the room's log.
const { FUTURE } = require('./checks')

const BLOCKS_PER_HOUR = 2_000_000 // ~20x a very busy member
const BYTES_PER_HOUR = 4 * 1024 * 1024 * 1024 // 4 GB/hour
const BLOCK_FLOOR = 200_000 // never judged below this many blocks since first seen
const BYTE_FLOOR = 512 * 1024 * 1024 // nor below this many bytes
const MIN_MS = 5 * 1000 // nor before a little time has passed (a rate needs elapsed time)
const KEEP_BLOCKS = 100_000 // blocks kept when the overflow is cleared (what honest use fits in)

// sample: { blocks, bytes, ms } since the writer was first seen here. Returns whether it floods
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

// The pace a person writes at, by the times their own records carry, the same on every
// device. apply steps it (room.js) for every block of the room's log it takes in, in the log's
// order, into the view's counters: every device that applied the same blocks holds the same pace
// and reaches the same verdict, whenever it joined and however fast the blocks came to it.
//
// The blocks of all of one person's writers (an identity's devices together; a writer that
// says nobody, alone) spend from a budget that refills only as their own signed times move on: a
// generic cell rate algorithm over that clock, one for blocks and one for bytes. A burst of half a
// day at the full pace goes at once (a long call, a big paste, a backlog written offline), then
// PACE.blocksPerDay and PACE.bytesPerDay; a person past that is a flood.
//
// What a modified app gets from its times:
// - a block with no time, or one apply can't read, spends and refills nothing;
// - a time earlier than the person's newest moves nothing (their clock never goes back);
// - a time before the room began moves nothing either: the beginning is the first time anyone
//   signed in the room, and for that first person the first time someone else did (their clock
//   stands still until then, so a room made with a backdated history brings it to nobody);
// - a time moves a clock no further than FUTURE (checks.js, the rule that keeps a message dated
//   far ahead from sitting last) past the newest clock the room had (capped), so one record signed
//   far ahead buys an hour at most; and a clock ahead of this device's by more than FUTURE counts
//   as now + FUTURE when judged, so writing on credit from times to come (an hour more with each
//   record) shows within a few records.
// So times buy no more than the pace of someone honest who had written since the room began, and
// no time, or times ahead, buy less. The one beginning a liar sets, the room's first time, is
// judged too: dated ahead of now + FUTURE it holds nobody back (paced). What no data tells apart
// is a whole history dated back to the room's beginning from someone's first block and an honest
// one as long: the growth this device watches (floods, above) is what still catches that one
// while it's written. All the state is integers of µs (the counters collection keeps unsigned
// integers), a claim held under MAX_CLAIM so it stays exact.
const DAY_US = 24 * 60 * 60 * 1000 * 1000
const MAX_CLAIM = 4_000_000_000_000 // ms, in 2096: a later time is that one
const PACE = {
  blocksPerDay: 2_000_000, // ~20x the busiest honest day of one person, on all their devices
  bytesPerDay: 8 * 1024 * 1024 * 1024,
  toleranceMs: 12 * 60 * 60 * 1000 // the burst: 1,000,000 blocks or 4 GB at once
}

// What one more block of a person's makes of their pace. state: { clock, blocks, bytes } (µs: the
// newest time they signed, and the times their blocks and their bytes are paid for up to); at:
// the time the block's record carries (ms), or null; from: the time (µs) below which a time moves
// nothing, or null for none that does (the room's first person, while nobody else signed one)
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

// A time (ms, or null) as a pace takes it: no later than FUTURE past `max`, the newest clock the
// room had (µs; 0 while it had none, and then the time stands)
function capped(at, max) {
  if (at === null || max === 0) return at
  return Math.min(at, max / 1000 + FUTURE)
}

// Whether a person's pace is a flood, judged at `now` (this device's clock, ms): more paid for
// ahead of their clock (no later than now + FUTURE) than the burst allows. paces: { anchored, free },
// the pace kept from the room's beginning `from` (µs, as pace took it) and the one kept from no
// beginning at all. A beginning dated ahead of now + FUTURE is someone's time signed far ahead, so
// it holds nobody back: the free pace judges then, and nothing anyone signs makes an honest
// person's pace look faster than their own times say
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
