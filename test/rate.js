const test = require('brittle')
const { Rate, LONGEST } = require('../workers/lib/rate')

// bytes at a steady 1000 a second, one sample every 100 ms
function steady(rate, from, to, perSecond = 1000, start = 0) {
  for (let at = from; at <= to; at += 100) {
    rate.add(start + ((at - from) * perSecond) / 1000, at)
  }
}

test('should know nothing until there is a second of samples', (t) => {
  const rate = new Rate()
  t.is(rate.speed(0), null, 'no samples')
  t.is(rate.left(100, 0), null)
  rate.add(0, 0)
  rate.add(500, 500)
  t.is(rate.speed(500), null, 'half a second is not enough')
  rate.add(500, 600) // the same bytes: nothing new
  t.is(rate.samples.length, 2)
  rate.add(1000, 1000)
  t.is(rate.speed(1000), 1000, 'a second of samples: bytes over time')
})

test('should say the speed over the window, and fall to nothing when blocks stop', (t) => {
  const rate = new Rate()
  steady(rate, 0, 5000)
  t.is(rate.speed(5000), 1000, 'the last 3 s only')
  t.ok(rate.samples.length < 40, 'old samples go')
  t.is(rate.speed(7000), 333, 'blocks stop: it falls')
  t.is(rate.speed(9000), null, 'and goes: nothing came in the window')
})

test('should say the time left only at a steady speed', (t) => {
  const rate = new Rate()
  steady(rate, 0, 1500)
  t.is(rate.left(5000, 1500), null, 'not 2 s of samples yet')
  steady(rate, 0, 2500)
  t.is(rate.speed(2500), 1000)
  t.is(rate.left(5000, 2500), 5, 'steady for 2.5 s: seconds left, rounded up')
  t.is(rate.left(0, 2500), null, 'nothing left')

  const quick = new Rate()
  quick.add(0, 0)
  quick.add(1000, 1000)
  quick.add(2000, 1999)
  t.is(quick.left(5000, 1999), null, 'two samples cannot tell if it is steady')

  const bursty = new Rate()
  // 100 bytes a second, then 3000 a second: not steady
  steady(bursty, 0, 1500, 100)
  for (let at = 1600; at <= 3000; at += 100) bursty.add(150 + ((at - 1500) * 3000) / 1000, at)
  t.ok(bursty.speed(3000) > 0)
  t.is(bursty.left(5000, 3000), null, 'the halves go at different speeds')

  const slowing = new Rate()
  for (let at = 0; at <= 1500; at += 100) slowing.add(at * 3, at)
  for (let at = 1600; at <= 3000; at += 100) slowing.add(4500 + (at - 1500) * 0.3, at)
  t.is(slowing.left(5000, 3000), null, 'and slower')

  const stalled = new Rate()
  stalled.add(0, 0)
  stalled.add(1000, 100)
  for (let at = 200; at <= 3000; at += 100) stalled.add(1000, at)
  stalled.add(1000, 3000)
  t.is(stalled.left(5000, 3000), null, 'no bytes in the window')

  const slow = new Rate()
  steady(slow, 0, 3000, 1)
  t.ok(slow.speed(3000) >= 0)
  t.is(slow.left(LONGEST * 10, 3000), null, 'more than a day is not said')
})

test('should start again after reset', (t) => {
  const rate = new Rate()
  steady(rate, 0, 2000)
  rate.reset()
  t.is(rate.speed(2000), null)
  t.is(rate.samples.length, 0)
})

test('should read the speed and the time left of a transfer together', (t) => {
  const rate = new Rate()
  t.alike(rate.read(0, 10000, 0), { speed: null, left: null })
  t.is(rate.steady(0), false, 'one sample is not steady')
  for (let at = 100; at <= 2500; at += 100) rate.read(at, 10000, at)
  const read = rate.read(2600, 10000, 2600)
  t.is(read.speed, 1000)
  t.is(read.left, 8)
  const idle = new Rate()
  t.is(idle.steady(1000), false, 'no samples')
})
