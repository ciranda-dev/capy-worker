const test = require('brittle')
const guard = require('../workers/lib/guard')
const RoomGuard = require('../workers/lib/room-guard')

const HOUR = 60 * 60 * 1000

test('floods only above both floors and a per-hour rate', (t) => {
  t.absent(guard.floods({ blocks: 10e6, bytes: 10e9, ms: 10 }))
  t.absent(guard.floods({ blocks: 1000, bytes: 1e6, ms: HOUR }))
  t.absent(guard.floods({ blocks: guard.BLOCK_FLOOR + 1, bytes: 0, ms: 100 * HOUR }))
  t.ok(guard.floods({ blocks: guard.BLOCKS_PER_HOUR * 2, bytes: 0, ms: HOUR }))
  t.ok(guard.floods({ blocks: guard.BLOCK_FLOOR, bytes: guard.BYTES_PER_HOUR * 2, ms: HOUR }))
  t.ok(
    guard.floods(
      { blocks: 50, bytes: 50, ms: 1000 },
      { blocksPerHour: 1, byteFloor: 1e9, blockFloor: 10, minMs: 100 }
    )
  )
})

const MIN = 60 * 1000
const DAY = 24 * HOUR
const SLOW = { blocksPerDay: 24 * 60, bytesPerDay: 24 * 60 * 1000, toleranceMs: 10 * MIN }
const T = Date.UTC(2026, 9, 1)
const START = T * 1000

function run(blocks, { from = START, limits = SLOW, state } = {}) {
  let paces = state || { anchored: fresh(), free: fresh() }
  for (const { at = null, bytes = 10 } of blocks) {
    paces = {
      anchored: guard.pace(paces.anchored, { at, bytes, from }, limits),
      free: guard.pace(paces.free, { at, bytes }, limits)
    }
  }
  return paces
}

function fresh() {
  return { clock: 0, blocks: 0, bytes: 0 }
}

function times(n, at) {
  return Array.from({ length: n }, (_, i) => ({ at: at(i) }))
}

test('the pace takes a long honest history that comes all at once (D93)', (t) => {
  const history = run(times(500, (i) => T + i * 2 * MIN))
  t.absent(guard.paced(history, T + 1000 * MIN, START, SLOW), 'as soon as it is here')
  t.absent(guard.paced(history, T + 400 * DAY, START, SLOW), 'and a year on')
  t.alike(run(times(500, (i) => T + i * 2 * MIN)), history)
  const burst = run(
    times(10, () => T + 1000 * MIN),
    { state: history }
  )
  t.absent(guard.paced(burst, T + 1000 * MIN, START, SLOW))
})

test('the pace refuses a flood however its times lie (D93)', (t) => {
  const now = T + 1000 * MIN
  t.ok(guard.paced(run(times(11, () => now)), now, START, SLOW), 'eleven at once')
  t.absent(guard.paced(run(times(10, () => now)), now, START, SLOW), 'ten at once')
  t.ok(guard.paced(run(Array.from({ length: 11 }, () => ({}))), now, START, SLOW), 'no times')
  const back = run([{ at: now }, ...times(11, (i) => now - (i + 1) * HOUR)])
  t.ok(guard.paced(back, now, START, SLOW), 'backdated as it goes')
  const dated = times(50, (i) => T - DAY + i * 2 * MIN)
  t.ok(guard.paced(run(dated), now, START, SLOW), 'before the beginning')
  t.absent(guard.paced(run(dated, { from: 0 }), now, 0, SLOW), 'which only the beginning tells')
  const ahead = run(times(50, (i) => now + 2 * HOUR + i * 2 * MIN))
  t.ok(guard.paced(ahead, now, START, SLOW), 'times ahead of the clock')
  const skewed = run(times(50, (i) => now - 100 * MIN + i * 2 * MIN + 30 * MIN))
  t.absent(guard.paced(skewed, now, START, SLOW), 'half an hour ahead')
  const heavy = run([{ at: now, bytes: 11 * 1000 }])
  t.ok(guard.paced(heavy, now, START, SLOW), 'too many bytes')
})

test('the pace holds an honest person to their own times, whatever the beginning says (D93)', (t) => {
  const now = T + 1000 * MIN
  const alone = run(
    times(11, (i) => T + i * 10 * MIN),
    { from: null }
  )
  t.ok(guard.paced(alone, now, null, SLOW), 'a history nobody else was there for')
  const far = guard.MAX_CLAIM * 1000
  const honest = run(
    times(50, (i) => T + i * 2 * MIN),
    { from: far }
  )
  t.ok(guard.paced({ anchored: honest.anchored, free: honest.anchored }, now, null, SLOW))
  t.absent(guard.paced(honest, now, far, SLOW), 'judged by their own times')
})

test('a time signed far ahead moves a pace an hour at most (D93)', (t) => {
  const now = T + 1000 * MIN
  const far = Date.UTC(3000, 0, 1)
  t.is(guard.capped(null, now * 1000), null, 'no time')
  t.is(guard.capped(far, 0), far, 'nothing in the room yet: the time stands')
  t.is(guard.capped(now, now * 1000), now, 'a time within the hour')
  t.is(guard.capped(far, now * 1000), now + HOUR, 'a time far ahead: an hour on')
  const one = run([{ at: now }, { at: guard.capped(far, now * 1000) }])
  t.absent(guard.paced(one, now, START, SLOW), 'one record dated in the year 3000')
  let racing = { anchored: fresh(), free: fresh() }
  let max = now * 1000
  for (let i = 0; i < 20; i++) {
    racing = run([{ at: guard.capped(far, max) }], { state: racing })
    max = racing.anchored.clock
  }
  t.ok(guard.paced(racing, now, START, SLOW), 'twenty hours ahead in twenty records')
})

test('the pace takes only whole times, held under MAX_CLAIM (D93)', (t) => {
  const state = fresh()
  for (const at of [-5, 1.5, NaN, Infinity, '1']) {
    t.is(guard.pace(state, { at }, SLOW).clock, 0, 'not a time: ' + at)
  }
  t.is(guard.pace(state, { at: 1e15 }).clock, guard.MAX_CLAIM * 1000, 'the year 33658 is 2096')
  t.is(guard.pace(state, { at: T, from: null }).clock, 0, 'no beginning yet: nothing moves')
  const { blocksPerDay, bytesPerDay, toleranceMs } = guard.PACE
  t.is((blocksPerDay * toleranceMs) / DAY, 1_000_000)
  t.is((bytesPerDay * toleranceMs) / DAY, 4 * 1024 * 1024 * 1024)
})

test('guards no writers of a room closing or with no base yet', async (t) => {
  t.is(await new RoomGuard({ closing: Promise.resolve(), base: null })._guardWriters(), undefined)
  t.is(await new RoomGuard({ closing: null, base: null })._guardWriters(), undefined)
})
