const test = require('brittle')
const {
  Round,
  CHOICES,
  WARN_MS,
  shuffle,
  begin,
  finished,
  currentOf,
  phaseOf,
  compare,
  next,
  skip,
  pause,
  resume,
  stop,
  join,
  roundOf
} = require('../workers/lib/round')

const key = (n) => String(n).repeat(64).slice(0, 64)
const A = key(1)
const B = key(2)
const C = key(3)
const D = key(4)
const SEED = '00112233445566778899aabbccddeeff'

const fresh = (extra = {}) => ({
  ...begin({ gen: 1, seed: SEED, secs: 60, keys: [A, B, C] }),
  ...extra
})

test('should draw the same order from the same seed, whatever order the keys come in', (t) => {
  const keys = [A, B, C, D]
  const one = shuffle(SEED, keys)
  t.alike(shuffle(SEED, [D, C, B, A]), one, 'every device gets one order')
  t.alike([...one].sort(), keys, 'nobody is left out or repeated')
  t.alike(keys, [A, B, C, D], 'the input is not touched')
  const orders = new Set()
  for (let i = 0; i < 20; i++) orders.add(shuffle(String(i).padStart(16, '0'), keys).join())
  t.ok(orders.size > 5, 'other seeds give other orders')
  t.alike(shuffle(SEED, []), [])
  t.alike(shuffle(SEED, [A]), [A])
})

test('should shuffle fairly: every place is taken by everyone about as often', (t) => {
  const keys = [A, B, C]
  const first = new Map(keys.map((k) => [k, 0]))
  for (let i = 0; i < 600; i++) {
    const seed = i.toString(16).padStart(16, 'a')
    first.set(shuffle(seed, keys)[0], first.get(shuffle(seed, keys)[0]) + 1)
  }
  for (const count of first.values()) t.ok(count > 140 && count < 260, 'about a third: ' + count)
})

test('should begin a round on its first turn, running', (t) => {
  const state = fresh()
  t.is(state.turn, 0)
  t.is(state.rev, 0)
  t.is(state.paused, false)
  t.is(state.elapsed, 0)
  t.is(state.order.length, 3)
  t.is(currentOf(state), state.order[0])
  t.absent(finished(state))
})

test('should colour the timer: ok, then amber with 20 s left, then red when time is up', (t) => {
  t.is(WARN_MS, 20000)
  t.is(phaseOf(0, 60), 'ok')
  t.is(phaseOf(39999, 60), 'ok')
  t.is(phaseOf(40000, 60), 'warn')
  t.is(phaseOf(59999, 60), 'warn')
  t.is(phaseOf(60000, 60), 'over')
  t.is(phaseOf(300000, 60), 'over')
  t.is(phaseOf(99999, 120), 'ok')
  t.is(phaseOf(100000, 120), 'warn')
  t.is(phaseOf(120000, 120), 'over')
  t.alike(CHOICES, [60, 90, 120])
})

test('should move along: next goes to the following person with the timer at zero', (t) => {
  let state = fresh({ elapsed: 45000, paused: true, rev: 3 })
  state = next(state)
  t.is(state.turn, 1)
  t.is(state.elapsed, 0)
  t.is(state.paused, false, 'a new turn runs')
  t.is(state.rev, 3)
  state = next(next(state))
  t.ok(finished(state), 'after the last one the round is over')
  t.is(currentOf(state), null)
  t.is(next(state), state, 'nothing past the end')
})

test('should pass over someone with skip: they come back last, and the last one is done', (t) => {
  const state = fresh({ elapsed: 5000 })
  const [x, y, z] = state.order
  const skipped = skip(state)
  t.alike(skipped.order, [y, z, x])
  t.is(skipped.turn, 0)
  t.is(currentOf(skipped), y)
  t.is(skipped.elapsed, 0)
  t.is(skipped.rev, 1)
  const last = { ...state, turn: 2 }
  t.is(skip(last).turn, 3, 'skipping the last one ends the round')
  t.alike(skip(last).order, state.order)
  const over = stop(state)
  t.is(skip(over), over)
})

test('should pause and resume, and only when there is something to pause', (t) => {
  const state = fresh()
  const paused = pause(state, 12345)
  t.is(paused.paused, true)
  t.is(paused.elapsed, 12345)
  t.is(paused.rev, 1)
  t.is(pause(paused, 20000), paused, 'already paused')
  const again = resume(paused)
  t.is(again.paused, false)
  t.is(again.rev, 2)
  t.is(again.elapsed, 12345, 'it goes on from where it stopped')
  t.is(resume(state), state, 'not paused')
  const over = stop(state)
  t.is(pause(over, 1), over)
  t.is(resume({ ...over, paused: true }).paused, true, 'a finished round has nothing to resume')
})

test('should end the round for everyone with stop', (t) => {
  const state = fresh({ turn: 1 })
  const over = stop(state)
  t.ok(finished(over))
  t.is(over.turn, 3)
  t.is(stop(over), over)
  t.ok(compare(over, state) > 0, 'ending outranks the turn it ended')
})

test('should add someone who came in late at the end, once, and not past the limit or the end', (t) => {
  const state = fresh()
  const added = join(state, D)
  t.alike(added.order, [...state.order, D])
  t.is(added.rev, 1)
  t.is(join(added, D), added, 'already in')
  t.is(join(stop(state), D).order.length, 3, 'the round is over')
  const full = { ...state, order: Array.from({ length: 32 }, (_, i) => key(i + 10)) }
  t.is(join(full, D), full)
})

test('should rank states the same way everywhere', (t) => {
  const a = fresh()
  t.is(compare(a, { ...a, order: [...a.order] }), 0, 'the same state')
  t.ok(compare({ ...a, gen: 2 }, a) > 0, 'a newer round replaces an older one')
  t.ok(compare({ ...a, gen: 2 }, { ...a, gen: 3, turn: 3 }) < 0)
  const low = { ...a, seed: '0000000000000000' }
  const high = { ...a, seed: 'ffffffffffffffff' }
  t.ok(compare(low, high) > 0, 'two rounds started at once: the smaller seed wins')
  t.ok(compare(high, low) < 0)
  t.ok(compare({ ...a, turn: 1 }, a) > 0, 'a later turn')
  t.ok(compare({ ...a, rev: 1 }, a) > 0, 'a later change in the turn')
  const x = { ...a, rev: 1, paused: true }
  const y = { ...a, rev: 1, order: [...a.order, D] }
  t.ok(compare(x, y) !== 0)
  t.is(Math.sign(compare(x, y)), -Math.sign(compare(y, x)), 'antisymmetric')
  const z = { ...a, rev: 1, secs: 90 }
  t.is(Math.sign(compare(x, z)), -Math.sign(compare(z, x)))
})

test('should converge: any order of the same messages leaves the same best state', (t) => {
  const a = fresh()
  const states = [
    a,
    next(a),
    pause(a, 100),
    skip(a),
    join(a, D),
    next(next(a)),
    { ...join(a, D), order: [...a.order, C] },
    stop(a),
    begin({ gen: 1, seed: '0000000000000000', secs: 90, keys: [A, B] })
  ]
  const best = (list) => list.reduce((x, y) => (compare(y, x) > 0 ? y : x))
  const winner = best(states)
  for (let i = 0; i < 50; i++) {
    const shuffled = [...states].sort(() => Math.random() - 0.5)
    t.alike(best(shuffled), winner)
  }
})

test('should check what a peer sends as a round', (t) => {
  const good = fresh()
  t.alike(roundOf(good), good)
  t.alike(roundOf({ ...good, elapsed: 1234.6 }).elapsed, 1235, 'whole ms')
  const bad = (change) =>
    t.is(roundOf({ ...good, ...change }), null, JSON.stringify(change).slice(0, 60))
  t.is(roundOf(null), null)
  t.is(roundOf('round'), null)
  bad({ gen: -1 })
  bad({ gen: 1.5 })
  bad({ gen: 2000000 })
  bad({ rev: 'x' })
  bad({ paused: 'no' })
  bad({ seed: 'zz' })
  bad({ seed: 7 })
  bad({ seed: 'a'.repeat(33) })
  bad({ secs: 59 })
  bad({ secs: 121 })
  bad({ secs: 60.5 })
  bad({ order: [] })
  bad({ order: 'abc' })
  bad({ order: Array.from({ length: 33 }, (_, i) => key(i % 10)) })
  bad({ order: [A, 'not a key'] })
  bad({ order: [A, A] })
  bad({ order: [A, 5] })
  bad({ turn: -1 })
  bad({ turn: 4 })
  bad({ turn: 0.5 })
  bad({ elapsed: -1 })
  bad({ elapsed: Infinity })
  bad({ elapsed: 7 * 60 * 60 * 1000 })
  bad({ elapsed: 'soon' })
  const copy = roundOf(good)
  copy.order.push(D)
  t.is(good.order.length, 3, 'a copy')
})

// ---- The device's copy of the round

function setup(me, options = {}) {
  const clock = options.clock || { ms: 1000 }
  const sent = []
  const views = []
  let drawn = 0
  const round = new Round({
    me,
    random: () => SEED.slice(0, 31) + String(drawn++ % 10),
    onSend: (wire) => sent.push(wire),
    onChange: (view) => views.push(view),
    now: () => clock.ms,
    ...options.round
  })
  return { round, sent, views, clock }
}

test('should start a round with the person who started it among the others', (t) => {
  const { round, sent, views } = setup(A)
  t.is(round.view, null)
  t.is(round.wire(), null)
  round.roster([A, B, C])
  round.start(90, [B, C])
  t.is(views.length, 1)
  const view = round.view
  t.is(view.secs, 90)
  t.is(view.gen, 1)
  t.alike([...view.order].sort(), [A, B, C])
  t.is(view.current, view.order[0])
  t.is(view.finished, false)
  t.alike(sent[0], round.wire(), 'and says so to the others')
  t.exception(() => round.start(90, [B]), /already on/)
  t.exception(() => round.start(30, [B]), /1 to 2 minutes/)
  t.exception(() => round.start('60', [B]), /1 to 2 minutes/)
  round.close()
})

test('should count the turn on from when the state reached this device', (t) => {
  const { round, clock } = setup(A)
  round.roster([A, B])
  round.start(60, [B])
  clock.ms += 5000
  t.is(round.view.elapsed, 5000)
  round.act('pause')
  clock.ms += 30000
  t.is(round.view.elapsed, 5000, 'paused: it stands still')
  round.act('resume')
  clock.ms += 1000
  t.is(round.view.elapsed, 6000, 'and goes on from there')
  round.act('next')
  t.is(round.view.elapsed, 0)
  t.is(round.view.turn, 1)
  round.close()
})

test('should let anyone move the round, and refuse what makes no sense', (t) => {
  const { round, views } = setup(A)
  round.roster([A, B, C])
  t.exception(() => round.act('next'), /no round/)
  round.start(60, [B, C])
  const before = views.length
  round.act('resume') // nothing to resume
  t.is(views.length, before, 'nothing changed, nothing said')
  t.exception(() => round.act('dance'), /Not something/)
  round.act('skip')
  t.is(round.view.rev, 1)
  round.act('next')
  round.act('stop')
  t.ok(round.view.finished)
  round.start(120, [B, C])
  t.is(round.view.gen, 2, 'the next round replaces the one that ended')
  t.is(round.view.turn, 0)
  round.close()
})

test('should take a better state from someone, say it on, and ignore the rest', (t) => {
  const mine = setup(A)
  const theirs = setup(B)
  mine.round.roster([A, B])
  theirs.round.roster([A, B])
  mine.round.start(60, [B])
  theirs.round.receive(mine.sent.at(-1))
  t.alike(theirs.round.view.order, mine.round.view.order)
  const sentBefore = theirs.sent.length
  theirs.round.receive(mine.sent.at(-1))
  t.is(theirs.sent.length, sentBefore, 'the same state again changes nothing')
  theirs.round.receive({ junk: true })
  theirs.round.receive(null)
  t.is(theirs.sent.length, sentBefore, 'nor does a broken one')
  theirs.round.act('next')
  mine.round.receive(theirs.sent.at(-1))
  t.is(mine.round.view.turn, 1, 'Next pressed on the other device moves this one')
  mine.round.receive(mine.sent[0])
  t.is(mine.round.view.turn, 1, 'an older state does not take it back')
  mine.round.close()
  theirs.round.close()
})

test('should settle on one round when two people start at once', (t) => {
  const a = setup(A, { round: { random: () => 'f'.repeat(16) } })
  const b = setup(B, { round: { random: () => '0'.repeat(16) } })
  a.round.roster([A, B])
  b.round.roster([A, B])
  a.round.start(60, [B])
  b.round.start(120, [A])
  const fromA = a.sent.at(-1)
  const fromB = b.sent.at(-1)
  a.round.receive(fromB)
  b.round.receive(fromA)
  t.alike(a.round.view.order, b.round.view.order, 'one order')
  t.is(a.round.view.secs, 120, 'the smaller seed, whoever pressed first')
  t.is(b.round.view.secs, 120)
  a.round.close()
  b.round.close()
})

test('should settle when two people press Next at once: one step, not two', (t) => {
  const a = setup(A)
  const b = setup(B)
  a.round.roster([A, B, C])
  b.round.roster([A, B, C])
  a.round.start(60, [B, C])
  b.round.receive(a.sent.at(-1))
  a.round.act('next')
  b.round.act('next')
  a.round.receive(b.sent.at(-1))
  b.round.receive(a.sent.at(-1))
  t.is(a.round.view.turn, 1)
  t.is(b.round.view.turn, 1)
  a.round.close()
  b.round.close()
})

test('should put someone who came in late at the end of the round, and settle two who did at once', (t) => {
  const a = setup(A)
  a.round.roster([A, B])
  a.round.start(60, [B])
  const late = setup(C)
  const later = setup(D)
  late.round.roster([A, B, C])
  later.round.roster([A, B, C, D])
  late.round.receive(a.sent.at(-1))
  later.round.receive(a.sent.at(-1))
  t.is(late.round.view.order.at(-1), C, 'added at the end')
  t.is(later.round.view.order.at(-1), D)
  // each says its own order; the best one wins and the other adds its person again
  const fromLate = late.sent.at(-1)
  const fromLater = later.sent.at(-1)
  late.round.receive(fromLater)
  later.round.receive(fromLate)
  for (const side of [late, later]) {
    side.round.receive(late.sent.at(-1))
    side.round.receive(later.sent.at(-1))
  }
  for (let i = 0; i < 3; i++) {
    for (const x of [late, later, a]) {
      for (const y of [late, later, a]) y.round.receive(x.sent.at(-1))
    }
  }
  t.alike(late.round.view.order, later.round.view.order, 'one order')
  t.alike(a.round.view.order, later.round.view.order)
  t.ok(late.round.view.order.includes(C) && late.round.view.order.includes(D), 'both are in it')
  a.round.close()
  late.round.close()
  later.round.close()
})

test('should not add anyone to a round that is over, or before this device is in the call', (t) => {
  const a = setup(A)
  a.round.roster([A, B])
  a.round.start(60, [B])
  a.round.act('stop')
  const c = setup(C)
  c.round.roster([A, B, C])
  c.round.receive(a.sent.at(-1))
  t.absent(c.round.view.order.includes(C), 'it is over')
  const d = setup(D)
  d.round.receive(a.sent.at(-1)) // no roster yet: this device is not in the call
  t.absent(d.round.view.order.includes(D))
  a.round.close()
  c.round.close()
  d.round.close()
})

test('should pass over a speaker who left the call, after a grace', async (t) => {
  const clock = { ms: 1000 }
  const { round, sent } = setup(A, { clock, round: { grace: 40 } })
  round.roster([A, B, C])
  round.start(60, [B, C])
  const speaker = round.view.current
  const others = [A, B, C].filter((k) => k !== speaker)
  round.roster(others) // the speaker left
  t.is(round.view.turn, 0, 'not at once: they may be back in a moment')
  await new Promise((resolve) => setTimeout(resolve, 20))
  round.roster([A, B, C]) // back in time
  await new Promise((resolve) => setTimeout(resolve, 60))
  t.is(round.view.turn, 0, 'they were back, so it waited')
  round.roster(others)
  clock.ms += 100
  await new Promise((resolve) => setTimeout(resolve, 60))
  t.is(round.view.turn, 1, 'gone for good: the turn passes')
  t.is(sent.at(-1).turn, 1, 'and says so')
  round.close()
})

test('should pass over a speaker who was already gone when their turn came', (t) => {
  const clock = { ms: 1000 }
  const { round } = setup(A, { clock, round: { grace: 4000 } })
  round.roster([A, B, C])
  round.receive({ ...fresh(), order: [B, C, A] })
  round.roster([A, B]) // C leaves while B speaks
  clock.ms += 10000
  round.roster([A, B])
  t.is(round.view.turn, 0, 'B is still speaking')
  round.act('next')
  t.is(round.view.turn, 2, 'C was gone for longer than the grace: their turn is passed as it comes')
  t.is(round.view.current, A)
  round.close()
})

test('should wait out a pause before passing over an absent speaker', (t) => {
  const clock = { ms: 1000 }
  const { round } = setup(A, { clock, round: { grace: 100 } })
  round.roster([A, B])
  round.receive({ ...fresh(), order: [B, A] })
  round.act('pause')
  round.roster([A]) // B, the speaker, leaves
  clock.ms += 5000
  round.roster([A])
  t.is(round.view.turn, 0, 'paused: nobody is passed over')
  round.act('resume')
  t.is(round.view.turn, 1, 'running again: the gone speaker is passed over')
  round.close()
})

test('should repeat its state now and then, even when the round is over', async (t) => {
  const { round, sent } = setup(A, { round: { beat: 20 } })
  round.roster([A, B])
  await new Promise((resolve) => setTimeout(resolve, 50))
  t.is(sent.length, 0, 'nothing to say with no round')
  round.start(60, [B])
  const after = sent.length
  await new Promise((resolve) => setTimeout(resolve, 60))
  t.ok(sent.length > after, 'it said it again')
  round.close()
  const closed = sent.length
  await new Promise((resolve) => setTimeout(resolve, 50))
  t.is(sent.length, closed, 'and stops with the call')
  t.is(round.view, null)
})

test('should work with the real clock and the usual times', (t) => {
  const sent = []
  const round = new Round({
    me: A,
    random: () => SEED,
    onSend: (wire) => sent.push(wire),
    onChange: () => {}
  })
  round.roster([A, B])
  round.start(60, [B])
  t.ok(round.view.elapsed >= 0 && round.view.elapsed < 1000)
  t.is(sent.length, 1)
  round.close()
})

test('should give a speaker this device never saw the grace too', async (t) => {
  const { round } = setup(A, { round: { grace: 30, now: Date.now } })
  round.roster([A])
  round.receive({ ...fresh(), order: [B, A] })
  t.is(round.view.turn, 0, 'maybe they are only slow to show up')
  await new Promise((resolve) => setTimeout(resolve, 80))
  t.is(round.view.turn, 1, 'and if they never do, the turn goes on')
  round.close()
})

// A round of MAX_ORDER people has no place for one more: a state like that (a modified app's,
// or a call of more people than a round holds) once set this device's round again and again
// until the stack overflowed, inside presence's message handler, which took the worker down
test('should leave a full round as it is when this device has no place in it', (t) => {
  const { MAX_ORDER } = require('../workers/lib/round')
  const order = Array.from({ length: MAX_ORDER }, (_, i) => (i + 16).toString(16).repeat(32))
  const me = 'f'.repeat(64)
  const { round, sent, views } = setup(me)
  round.roster([me, ...order])
  round.receive({ ...fresh(), order })
  t.is(sent.length, 1, 'said once, not over and over')
  t.is(views.length, 1)
  t.alike(round.view.order, order, 'nobody added, nobody dropped')
  t.absent(round.view.order.includes(me))
  round.roster([me, ...order.slice(1)]) // and the speaker leaving is still noticed
  t.ok(round.gone.has(order[0]))
  round.close()
})
