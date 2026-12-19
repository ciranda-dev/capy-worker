const test = require('brittle')
const {
  Breakout,
  CHOICES,
  WARN_MS,
  countOf,
  begin,
  groupsOf,
  compare,
  breakoutOf,
  saidOf,
  lineOf
} = require('../workers/lib/breakout')

const key = (n) => String(n).repeat(64).slice(0, 64)
const [A, B, C, D, E] = [1, 2, 3, 4, 5].map(key)
const SEED = '00112233445566778899aabbccddeeff'
const SEED2 = 'ffeeddccbbaa99887766554433221100'

const fresh = (extra = {}) => ({
  ...begin({ gen: 1, seed: SEED, mode: 'count', n: 2, secs: 120, keys: [C, A, B, D] }),
  ...extra
})

// A device's copy, with a clock the test moves and everything it says recorded
function device(t, me, extra = {}) {
  let now = 1000
  const sent = []
  const views = []
  const groups = []
  let seeds = 0
  const breakout = new Breakout({
    me,
    random: () => [SEED, SEED2][seeds++ % 2],
    now: () => now,
    onSend: (wire) => sent.push(wire),
    onChange: (view) => views.push(view),
    onGroup: (said) => groups.push(said),
    ...extra
  })
  t.teardown(() => breakout.close())
  return {
    breakout,
    sent,
    views,
    groups,
    tick: (ms) => {
      now += ms
    },
    last: () => views[views.length - 1]
  }
}

test('should count the groups by number or by size', (t) => {
  t.is(countOf('count', 3, 7), 3)
  t.is(countOf('count', 5, 3), 3, 'never more groups than people')
  t.is(countOf('size', 2, 7), 3, 'groups of 2 out of 7: three, one of them of 3')
  t.is(countOf('size', 3, 4), 1, 'too few for two groups of 3')
  t.is(countOf('size', 4, 2), 1)
  t.alike(CHOICES, [120, 300, 600, 900])
  t.is(WARN_MS, 60000)
})

test('should draw the same groups from the same seed on every device', (t) => {
  const state = fresh()
  t.alike(state.keys, [A, B, C, D], 'the keys are sorted')
  const groups = groupsOf(state)
  t.is(groups.length, 2)
  t.alike(groupsOf({ ...state, keys: [D, C, B, A].sort() }), groups, 'one draw')
  t.alike(groups.flat().sort(), [A, B, C, D], 'nobody left out or repeated')
  t.ok(
    groups.every((group) => group.length === 2),
    'dealt out one by one'
  )
  const sizes = groupsOf({ ...state, mode: 'size', n: 2, keys: [A, B, C, D, E] }).map(
    (g) => g.length
  )
  t.alike(sizes, [3, 2], 'groups of at least 2')
  const draws = new Set()
  for (let i = 0; i < 20; i++) {
    draws.add(JSON.stringify(groupsOf({ ...state, seed: String(i).padStart(16, '0') })))
  }
  t.ok(draws.size > 1, 'another seed, another draw')
})

test('should rank states the same way everywhere', (t) => {
  const a = fresh()
  t.is(compare(a, { ...a }), 0)
  t.ok(compare({ ...a, gen: 2 }, a) > 0, 'a newer break wins')
  t.ok(compare(a, { ...a, seed: SEED2 }) > 0, 'two at once: the smaller seed wins')
  t.ok(compare({ ...a, seed: SEED2 }, a) < 0)
  t.ok(compare({ ...a, ended: true }, a) > 0, 'an end wins over the break it ends')
  t.ok(compare(a, { ...a, ended: true }) < 0)
  t.ok(compare(a, { ...a, secs: 300 }) !== 0, 'different content is told apart')
  t.is(compare(a, { ...a, secs: 300 }), -compare({ ...a, secs: 300 }, a))
  t.is(compare(a, { ...a, elapsed: 5000 }), 0, 'the time it has run is not the state')
})

test('should take only well-formed states from peers', (t) => {
  const good = fresh()
  t.alike(breakoutOf({ ...good, keys: [D, A, C, B], elapsed: 10.4 }), { ...good, elapsed: 10 })
  for (const bad of [
    null,
    'x',
    { ...good, gen: -1 },
    { ...good, gen: 1.5 },
    { ...good, seed: 'XYZ' },
    { ...good, seed: 'ab' },
    { ...good, mode: 'pick' },
    { ...good, n: 1 },
    { ...good, n: 9 },
    { ...good, mode: 'size', n: 1 },
    { ...good, secs: 30 },
    { ...good, secs: 7200 },
    { ...good, keys: [A] },
    { ...good, keys: 'nope' },
    { ...good, keys: [A, 'not a key'] },
    { ...good, keys: [A, A] },
    { ...good, keys: Array.from({ length: 33 }, (_, i) => i.toString(16).padStart(64, '0')) },
    { ...good, mode: 'size', n: 3 }, // four people in groups of 3 is one group
    { ...good, ended: 'yes' },
    { ...good, elapsed: -1 },
    { ...good, elapsed: Infinity }
  ]) {
    t.is(breakoutOf(bad), null)
  }
})

test("should read a person's group and a line as they travel", (t) => {
  t.alike(saidOf({ id: SEED, group: 2 }), { id: SEED, group: 2 })
  for (const bad of [null, 3, { id: 'XY', group: 0 }, { id: SEED, group: 8 }, { id: SEED }]) {
    t.is(saidOf(bad), null)
  }
  t.is(lineOf('  Two minutes\n left  '), 'Two minutes left', 'one line')
  t.is(lineOf('x'.repeat(200)).length, 200)
  t.is(lineOf('x'.repeat(201)), null)
  t.is(lineOf('   '), null)
  t.is(lineOf(42), null)
})

test('should split the call, one break at a time, and say where this person is', (t) => {
  const a = device(t, A)
  t.is(a.breakout.view, null)
  t.is(a.breakout.wire(), null)
  t.is(a.breakout.groupOf(B), null, 'no break, no groups')
  t.ok(a.breakout.hears(B), 'and everyone hears everyone')
  t.exception(() => a.breakout.start({ mode: 'nope', n: 2, secs: 120 }, [B]), /number of groups/)
  t.exception(() => a.breakout.start({ mode: 'count', n: 9, secs: 120 }, [B]), /2 to 8 groups/)
  t.exception(() => a.breakout.start({ mode: 'size', n: 1, secs: 120 }, [B]), /2 to 8 people/)
  t.exception(() => a.breakout.start({ mode: 'count', n: 2, secs: 30 }, [B]), /1 to 60 minutes/)
  t.exception(() => a.breakout.start({ mode: 'count', n: 2, secs: 120 }, []), /Not enough/)
  t.exception(() => a.breakout.start({ mode: 'size', n: 2, secs: 120 }, [B, C]), /Not enough/)
  t.exception(() => a.breakout.start(), /number of groups/)
  t.exception(() => a.breakout.end(), /no break/)
  t.exception(() => a.breakout.move(0), /no break/)

  a.breakout.roster(
    new Map([
      [B, null],
      [C, null],
      [D, null],
      [A, null]
    ])
  )
  t.is(a.views.length, 0, 'a roster with no break says nothing')
  a.breakout.start({ mode: 'count', n: 2, secs: 120 }, [B, C, D, A])
  const view = a.last()
  t.is(view.gen, 1)
  t.is(view.count, 2)
  t.alike(view.keys, undefined, 'the view has groups, not the draw')
  t.alike(view.groups.flat().sort(), [A, B, C, D], 'everyone in the call is in a group')
  const drawn = groupsOf(a.breakout.state)
  t.alike(view.groups, drawn, 'in the order they were drawn')
  const mine = drawn.findIndex((g) => g.includes(A))
  t.is(view.mine, mine)
  t.alike(a.groups, [{ id: SEED, group: mine }], 'its group goes to its call state')
  t.alike(a.sent[0], { ...a.breakout.state, elapsed: 0 }, 'and the state to everyone')
  const mate = drawn[mine].find((k) => k !== A)
  const other = drawn[1 - mine][0]
  t.ok(a.breakout.hears(mate), 'it hears its group')
  t.absent(a.breakout.hears(other), 'and not the other one')
  t.exception(() => a.breakout.start({ mode: 'count', n: 2, secs: 120 }, [B]), /already on/)

  // It moves to the other group
  a.breakout.move(1 - mine)
  t.alike(a.groups[1], { id: SEED, group: 1 - mine })
  t.ok(a.breakout.hears(other))
  t.absent(a.breakout.hears(mate))
  t.ok(a.last().groups[1 - mine].includes(A), 'the view moved it')
  const said = a.groups.length
  a.breakout.move(1 - mine)
  t.is(a.groups.length, said, 'moving to where it is changes nothing')
  t.exception(() => a.breakout.move(2), /no such group/)
  t.exception(() => a.breakout.move(-1), /no such group/)

  // Someone else moves: their device says so in their call state
  a.breakout.roster(
    new Map([
      [mate, { id: SEED, group: 1 - mine }],
      [other, null],
      [drawn[1 - mine][1], { id: 'abcdef12', group: 0 }] // a break before this one: not counted
    ])
  )
  t.is(a.breakout.groupOf(mate), 1 - mine)
  t.ok(a.breakout.hears(mate))
  t.is(a.breakout.groupOf(drawn[1 - mine][1]), 1 - mine, 'the drawn group, for an old word')
  const views = a.views.length
  a.breakout.roster(
    new Map([
      [mate, { id: SEED, group: 1 - mine }],
      [other, null],
      [drawn[1 - mine][1], { id: 'abcdef12', group: 0 }]
    ])
  )
  t.is(a.views.length, views, 'the same people in the same groups: nothing new to show')

  // Ending it brings everyone back
  a.breakout.end()
  t.ok(a.last().ended)
  t.alike(a.last().groups, [])
  t.is(a.last().mine, null)
  t.is(a.groups[a.groups.length - 1], null, 'its call state says no group')
  t.ok(a.breakout.hears(other) && a.breakout.hears(mate))
  t.exception(() => a.breakout.end(), /no break/)

  // The next one is a new break
  a.breakout.start({ mode: 'size', n: 2, secs: 60 }, [B, C, D])
  t.is(a.last().gen, 2)
  t.is(a.last().seed, SEED2)
  t.is(a.last().mode, 'size')
})

test('should settle two splits at once on the same one, and follow the end', (t) => {
  const a = device(t, A)
  const b = device(t, B, { random: () => SEED2 })
  a.breakout.start({ mode: 'count', n: 2, secs: 120 }, [B])
  b.breakout.start({ mode: 'count', n: 2, secs: 300 }, [A])
  a.breakout.receive(b.sent[0])
  t.is(a.breakout.state.seed, SEED, 'the smaller seed stays')
  b.breakout.receive(a.sent[0])
  t.is(b.breakout.state.seed, SEED, 'and wins on the other device')
  t.is(b.breakout.state.secs, 120)
  t.not(a.breakout.mine, b.breakout.mine, 'two people, two groups of one')
  t.absent(b.breakout.hears(A))
  const sent = a.sent.length
  a.breakout.receive(b.sent[b.sent.length - 1])
  t.is(a.sent.length, sent, 'the same state again changes nothing')
  a.breakout.receive({ nope: true })
  t.is(a.sent.length, sent, 'nor does a broken one')

  b.breakout.end()
  a.breakout.receive(b.sent[b.sent.length - 1])
  t.ok(a.breakout.state.ended, 'the end reaches every device')
  t.ok(a.breakout.hears(B))
})

test('should place someone who comes in later in the smallest group', (t) => {
  const a = device(t, A)
  const e = device(t, E)
  a.breakout.start({ mode: 'count', n: 2, secs: 120 }, [B, C])
  const drawn = groupsOf(a.breakout.state)
  const small = drawn.findIndex((g) => g.length === 1)
  e.breakout.roster(new Map(drawn.flat().map((k) => [k, null])))
  e.tick(30000)
  e.breakout.receive({ ...a.breakout.state, elapsed: 30000 })
  t.is(e.breakout.mine, small, 'the group with fewer people')
  t.is(e.last().elapsed, 30000, 'counting on from what the sender saw')

  // An app from before breakouts that came in later says nothing: its key and the seed place it
  const old = key(9)
  const at = a.breakout.groupOf(old)
  t.ok(at === 0 || at === 1)
  t.is(e.breakout.groupOf(old), at, 'the same group on every device')

  // Two who came in later, in one group, are listed after the ones drawn, by key
  const late = [key(8), key(7)]
  e.breakout.roster(new Map([...drawn.flat(), ...late].map((k) => [k, { id: SEED, group: 0 }])))
  t.alike(e.last().groups[0].slice(-2), [key(7), key(8)])

  // Someone who comes in after the break ended hears that it is over, and says no group
  const f = device(t, key(6))
  f.breakout.receive({ ...a.breakout.state, ended: true, elapsed: 5000 })
  t.ok(f.last().ended)
  t.alike(f.groups, [], 'no group to say')
})

test('should end the break by itself once its time is up', async (t) => {
  let now = 0
  const sent = []
  const views = []
  const breakout = new Breakout({
    me: A,
    random: () => SEED,
    now: () => now,
    onSend: (wire) => sent.push(wire),
    onChange: (view) => views.push(view),
    onGroup: () => {}
  })
  t.teardown(() => breakout.close())
  breakout.receive({ ...fresh(), secs: 60, elapsed: 60000 - 30 })
  t.absent(breakout.state.ended)
  now = 40
  await new Promise((resolve) => setTimeout(resolve, 80))
  t.ok(breakout.state.ended, 'the timer ended it')
  t.is(breakout.state.elapsed, 60000)
  t.ok(sent[sent.length - 1].ended, 'and said so to everyone')

  // A state that arrives already over ends at once
  breakout.receive({ ...fresh(), gen: 2, secs: 60, elapsed: 61000 })
  t.ok(breakout.state.ended)
  t.is(breakout.state.gen, 2)
})

test('should say its state again now and then, until it closes', async (t) => {
  const sent = []
  const breakout = new Breakout({
    me: A,
    random: () => SEED,
    onSend: (wire) => sent.push(wire),
    onChange: () => {},
    onGroup: () => {},
    beat: 20
  })
  await new Promise((resolve) => setTimeout(resolve, 50))
  t.is(sent.length, 0, 'nothing to say without a break')
  breakout.start({ mode: 'count', n: 2, secs: 120 }, [B])
  await new Promise((resolve) => setTimeout(resolve, 70))
  t.ok(sent.length >= 3, 'said again on every beat')
  breakout.close()
  const said = sent.length
  await new Promise((resolve) => setTimeout(resolve, 50))
  t.is(sent.length, said, 'and nothing once it closed')
  t.is(breakout.view, null)
})
