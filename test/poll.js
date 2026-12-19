const test = require('brittle')
const b4a = require('b4a')
const {
  Poll,
  DECKS,
  MAX_VOTERS,
  fieldsOf,
  defOf,
  pollOf,
  pollResultOk,
  pollsView,
  commitOf,
  compare,
  spreadOf,
  consensusOf,
  hides
} = require('../workers/lib/poll')

const key = (n) => String(n).repeat(64).slice(0, 64)
const A = key(1)
const B = key(2)
const C = key(3)
const SEED = '00112233445566778899aabbccddeeff'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const ASK = { kind: 'poll', question: 'Ship on Friday?', options: ['Yes', 'No', 'Later'] }

// Devices wired to each other by hand: what one sends, every other one that is "connected" hears
// from it, in order, at once
function room(keys, options = {}) {
  const devices = new Map()
  const done = new Map(keys.map((k) => [k, []]))
  const views = new Map(keys.map((k) => [k, []]))
  let n = 0
  const connected = options.connected || (() => true)
  for (const me of keys) {
    const poll = new Poll({
      me,
      random: () => (++n).toString(16).padStart(8, '0') + 'abcdef12',
      onSend: (wire) => {
        for (const [other, device] of devices) {
          if (other !== me && connected(me, other)) {
            device.receive(me, JSON.parse(JSON.stringify(wire)))
          }
        }
      },
      onChange: (view) => views.get(me).push(view),
      onDone: (result) => done.get(me).push(result),
      settle: 10,
      giveUp: 80,
      beat: options.beat || 100000
    })
    devices.set(me, poll)
  }
  for (const poll of devices.values()) poll.roster(keys)
  const close = () => {
    for (const poll of devices.values()) poll.close()
  }
  return { devices, done, views, close }
}

test('should check what a person asks for', (t) => {
  t.alike(fieldsOf({ ...ASK, question: '  Ship   on\nFriday? ', options: [' Yes', 'No '] }), {
    kind: 'poll',
    question: 'Ship on Friday?',
    options: ['Yes', 'No'],
    anon: false,
    ref: ''
  })
  t.alike(
    fieldsOf({ kind: 'poker', question: 'Login page', ref: 'task:123-ab' }).options,
    DECKS.poker
  )
  t.alike(fieldsOf({ kind: 'fist', question: 'Go?', options: ['ignored'] }).options, DECKS.fist)
  t.is(fieldsOf({ ...ASK, anon: true }).anon, true)
  const bad = (fields, message) => t.exception(() => fieldsOf(fields), message)
  bad(null, /object/)
  bad({ ...ASK, kind: 'quiz' }, /kind/)
  bad({ ...ASK, question: '' }, /question/)
  bad({ ...ASK, question: 7 }, /question/)
  bad({ ...ASK, question: 'x'.repeat(141) }, /question/)
  bad({ ...ASK, anon: 'yes' }, /anon/)
  bad({ kind: 'poker', question: 'a', anon: true }, /hide/)
  bad({ ...ASK, ref: 'elsewhere' }, /ref/)
  bad({ ...ASK, ref: 7 }, /ref/)
  bad({ ...ASK, options: 'Yes' }, /options/)
  bad({ ...ASK, options: ['Only'] }, /2 to 6/)
  bad({ ...ASK, options: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }, /2 to 6/)
  bad({ ...ASK, options: ['a', ''] }, /Each option/)
  bad({ ...ASK, options: ['a', 3] }, /Each option/)
  bad({ ...ASK, options: ['a', 'a'] }, /differ/)
})

const DEF = {
  gen: 1,
  seed: SEED,
  kind: 'poll',
  question: 'Ship?',
  options: ['Yes', 'No'],
  anon: false,
  seal: false,
  ref: '',
  by: A,
  ms: 5000
}

test('should read only a well-formed poll from a peer', (t) => {
  t.alike(defOf(DEF), DEF)
  t.alike(pollOf({ ...DEF, done: false }), { ...DEF, vote: null, done: false, open: null })
  const bad = (change, message) => {
    t.is(pollOf({ ...DEF, done: false, ...change }), null, message)
  }
  t.is(defOf(null), null)
  t.is(defOf('x'), null)
  bad({ gen: 0 }, 'gen from 1')
  bad({ gen: 1.5 }, 'gen whole')
  bad({ seed: 'zz' }, 'seed hex')
  bad({ kind: 'quiz' })
  bad({ question: '' })
  bad({ question: 'a\nb' })
  bad({ options: 'x' })
  bad({ options: ['a'] })
  bad({ options: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] })
  bad({ options: ['a', ''] })
  bad({ options: ['a', 'a'] })
  bad({ kind: 'poker' }, 'the deck is the app’s')
  bad({ kind: 'poker', options: DECKS.poker, anon: true })
  bad({ anon: 'no' })
  bad({ seal: true }, 'only a hidden poll seals its votes')
  bad({ anon: true, seal: 'yes' })
  const { seal, ...older } = DEF
  t.alike(defOf(older), DEF, 'an app before 1.0.12 sends no seal: its votes are in the clear')
  t.is(seal, false)
  bad({ ref: 7 })
  bad({ by: 'abc' })
  bad({ by: 7 })
  bad({ ms: -1 })
  bad({ ms: 1.5 })
  bad({ ms: 8 * 24 * 3600 * 1000 })
  bad({ done: 'yes' })
  bad({ done: undefined })
  // votes
  t.alike(pollOf({ ...DEF, done: false, vote: { rev: 2, v: 1 } }).vote, { rev: 2, v: 1 })
  bad({ vote: 'x' })
  bad({ vote: { rev: 0, v: 1 } })
  bad({ vote: { rev: 1, v: 2 } }, 'an option that is not there')
  bad({ vote: { rev: 1, v: 0.5 } })
  bad(
    { vote: { rev: 1, c: 'a'.repeat(64) } },
    'a poll with its votes in the clear has no commitments'
  )
  const poker = { ...DEF, kind: 'poker', options: DECKS.poker, done: false }
  t.alike(pollOf({ ...poker, vote: { rev: 1, c: 'a'.repeat(64) } }).vote, {
    rev: 1,
    c: 'a'.repeat(64)
  })
  t.is(pollOf({ ...poker, vote: { rev: 1, v: 2 } }), null, 'a hidden vote is a commitment')
  t.is(pollOf({ ...poker, vote: { rev: 1, c: 'xyz' } }), null)
  // openings
  const vote = { rev: 1, c: 'a'.repeat(64) }
  const open = { rev: 1, v: 3, n: 'b'.repeat(16) }
  t.alike(pollOf({ ...poker, vote, open }).open, open)
  t.is(pollOf({ ...poker, open }), null, 'an opening of nothing')
  t.is(pollOf({ ...poker, vote, open: 'x' }), null)
  t.is(pollOf({ ...poker, vote, open: { ...open, rev: 2 } }), null, 'of another vote')
  t.is(pollOf({ ...poker, vote, open: { ...open, v: 99 } }), null)
  t.is(pollOf({ ...poker, vote, open: { ...open, n: 'zz' } }), null)
  t.is(
    pollOf({ ...DEF, done: true, vote: { rev: 1, v: 0 }, open }),
    null,
    'a clear vote opens nothing'
  )
  // A hidden poll: its votes are commitments, as poker's
  const hidden = { ...DEF, anon: true, seal: true, done: false }
  t.alike(pollOf({ ...hidden, vote }).vote, vote)
  t.is(pollOf({ ...hidden, vote: { rev: 1, v: 0 } }), null, 'never a vote in the clear')
  t.alike(pollOf({ ...hidden, vote, open: { ...open, v: 1 } }).open, { ...open, v: 1 })
  t.alike(
    pollOf({ ...DEF, anon: true, done: false, vote: { rev: 1, v: 0 } }).vote,
    { rev: 1, v: 0 },
    'an older app’s anonymous poll keeps its clear votes'
  )
})

test('should make a commitment only the right choice and nonce open', (t) => {
  const one = commitOf(SEED, A, 1, 3, 'n'.repeat(16))
  t.is(one.length, 64)
  t.is(commitOf(SEED, A, 1, 3, 'n'.repeat(16)), one)
  for (const other of [
    commitOf(SEED, B, 1, 3, 'n'.repeat(16)),
    commitOf(SEED, A, 2, 3, 'n'.repeat(16)),
    commitOf(SEED, A, 1, 4, 'n'.repeat(16)),
    commitOf(SEED, A, 1, 3, 'm'.repeat(16)),
    commitOf('1' + SEED.slice(1), A, 1, 3, 'n'.repeat(16))
  ]) {
    t.not(other, one)
  }
  t.is(hides('poll'), false)
  t.is(hides('poker'), true)
})

test('should rank polls started at once, so every device keeps one', (t) => {
  const small = { gen: 1, seed: '1'.repeat(8) }
  const big = { gen: 1, seed: '2'.repeat(8) }
  t.ok(compare(small, big) > 0, 'the smaller seed outranks')
  t.ok(compare(big, small) < 0)
  t.ok(compare({ gen: 2, seed: '9'.repeat(8) }, small) > 0, 'a later poll outranks')
  t.is(compare(small, small), 0)
})

test('should work out the spread of a poker round and read a fist of five', (t) => {
  const deck = DECKS.poker
  const spread = spreadOf(deck, [
    [A, 4],
    [B, 6],
    [C, 4]
  ])
  t.alike(spread, {
    voters: 3,
    agree: false,
    min: 5,
    max: 13,
    median: 5,
    mean: 7.7,
    low: [A, C],
    high: [B]
  })
  t.is(
    spreadOf(deck, [
      [A, 5],
      [B, 5]
    ]).agree,
    true
  )
  t.is(
    spreadOf(deck, [
      [A, 5],
      [B, 4]
    ]).median,
    6.5,
    'two in the middle'
  )
  const none = spreadOf(deck, [
    [A, 8],
    [B, 9]
  ])
  t.alike(none, {
    voters: 2,
    agree: false,
    min: null,
    max: null,
    median: null,
    mean: null,
    low: [],
    high: []
  })
  t.is(spreadOf(deck, []).agree, false)
  const fist = DECKS.fist
  t.is(consensusOf(fist, []), null)
  t.is(
    consensusOf(fist, [
      [A, 5],
      [B, 4]
    ]),
    'strong'
  )
  t.is(
    consensusOf(fist, [
      [A, 5],
      [B, 3]
    ]),
    'agree'
  )
  t.is(
    consensusOf(fist, [
      [A, 5],
      [B, 2]
    ]),
    'concerns'
  )
  t.is(
    consensusOf(fist, [
      [A, 1],
      [B, 2]
    ]),
    'not-yet'
  )
})

test('should start, vote, change a vote and close a poll with live counts', async (t) => {
  const { devices, done, views, close } = room([A, B, C])
  t.teardown(close)
  const a = devices.get(A)
  const b = devices.get(B)
  const c = devices.get(C)
  t.exception(() => a.vote(0), /no poll/)
  t.exception(() => a.end(), /no poll/)
  a.start(ASK, 1234.4)
  t.is(b.view.question, 'Ship on Friday?', 'everyone has it')
  t.is(c.view.ms, 1234)
  t.is(b.view.by, A)
  t.exception(() => b.start(ASK, 0), /already on/)
  t.exception(() => b.vote(9), /options/)
  t.exception(() => b.vote(0.5), /options/)
  b.vote(0)
  t.alike(a.view.counts, [1, 0, 0], 'counts are live')
  t.alike(a.view.votes, [[B, 0]], 'with who voted what')
  t.alike(a.view.voted, [B])
  t.is(b.view.mine, 0)
  t.is(a.view.mine, null)
  b.vote(2)
  t.alike(c.view.counts, [0, 0, 1], 'a vote is changed until the poll closes')
  t.is(c.view.total, 3)
  a.vote(2)
  t.is(a.view.done, false)
  c.vote(1)
  t.is(a.view.done, true, 'the last vote closes it for everyone')
  t.ok(b.view.done && c.view.done)
  t.exception(() => a.vote(0), /closed/)
  a.end() // already closed: nothing
  await sleep(120) // the give-up timer finds it written
  for (const k of [A, B, C]) t.is(done.get(k).length, 1, 'every device writes the result once')
  a.receive(B, b.wire()) // a late word from someone, after it was written
  t.is(done.get(A).length, 1, 'and it is not written again')
  const result = done.get(A)[0]
  t.alike(result.counts, [0, 1, 2])
  t.alike(result.votes, [
    [A, 2],
    [B, 2],
    [C, 1]
  ])
  t.alike(done.get(B)[0], result, 'the same on every device')
  t.is(result.poll.question, 'Ship on Friday?')
  t.ok(views.get(A).length > 3)
  // a new poll after it
  b.start({ ...ASK, question: 'Again?' }, 10)
  t.is(a.view.gen, 2)
  t.is(a.view.done, false)
  t.is(a.view.mine, null, 'and a clean slate')
})

test('should seal the votes of a hidden poll, and keep only its counts', async (t) => {
  const { devices, done, close } = room([A, B, C])
  t.teardown(close)
  const a = devices.get(A)
  const b = devices.get(B)
  const c = devices.get(C)
  a.start({ ...ASK, anon: true }, 0)
  t.is(b.view.seal, true, 'a hidden poll this app starts seals its votes')
  t.is(b.view.sealed, true)
  a.vote(0)
  const said = a.wire().vote
  t.is(said.v, undefined, 'what goes to the others is no choice…')
  t.ok(/^[0-9a-f]{64}$/.test(said.c), '…only a commitment to it')
  t.is(b.view.counts, null, 'so no count while it is on, a modified app’s neither')
  t.is(b.view.votes, null, 'nor who')
  t.alike(b.view.voted, [], 'nor who has voted')
  t.is(b.view.voters, 1, 'only how many')
  t.is(a.view.mine, 0, 'you know your own')
  b.vote(1)
  b.end()
  await sleep(120) // past the give-up timer: a timer may fire a little before its ms
  t.alike(c.view.counts, [1, 1, 0], 'closed: the votes open, and the counts are made')
  t.is(c.view.votes, null, 'never who chose what')
  for (const k of [A, B, C]) {
    t.alike(done.get(k)[0].votes, [], 'nothing of who is kept')
    t.alike(done.get(k)[0].counts, [1, 1, 0])
  }
})

test('should take an older app’s anonymous poll as it sends it', async (t) => {
  const { devices, done, close } = room([A, B])
  t.teardown(close)
  const a = devices.get(A)
  const b = devices.get(B)
  // started by an app before 1.0.12: no seal, its votes in the clear
  b.receive(A, { ...DEF, anon: true, seal: undefined, done: false, vote: { rev: 1, v: 0 } })
  t.is(b.view.sealed, false)
  t.alike(b.view.counts, [1, 0], 'counts are live')
  t.is(b.view.votes, null, 'but not who')
  b.vote(1)
  t.alike(b.wire().vote, { rev: 1, v: 1 }, 'and this app votes as that one reads it')
  b.end()
  await sleep(120) // past the give-up timer: a timer may fire a little before its ms
  t.alike(done.get(B)[0].votes, [], 'nothing of who is kept')
  t.ok(a, 'the other device of the call')
})

test('should hide poker votes until everyone voted or anyone reveals', async (t) => {
  const { devices, done, close } = room([A, B, C])
  t.teardown(close)
  const a = devices.get(A)
  const b = devices.get(B)
  const c = devices.get(C)
  a.start({ kind: 'poker', question: 'Login page', ref: 'task:123-abc' }, 100)
  a.vote(5) // 8
  b.vote(2) // 2
  t.is(c.view.counts, null, 'no counts while hidden')
  t.is(c.view.votes, null)
  t.alike(c.view.voted, [A, B], 'only who voted')
  t.is(JSON.stringify(c.wire()).includes('"v"'), false, 'and what C says holds no vote')
  for (const sent of [a.wire(), b.wire()]) {
    t.is(sent.open, null, 'a hidden vote is a commitment until the poll closes')
    t.is(sent.vote.v, undefined)
  }
  b.vote(4) // 5: changed before the reveal
  c.end() // C never voted: reveals
  t.ok(a.view.done)
  t.alike(a.view.counts, [0, 0, 0, 0, 1, 1, 0, 0, 0, 0], 'revealed with the changed vote')
  t.alike(a.view.votes, [
    [A, 5],
    [B, 4]
  ])
  t.alike(a.view.spread, {
    voters: 2,
    agree: false,
    min: 5,
    max: 8,
    median: 6.5,
    mean: 6.5,
    low: [B],
    high: [A]
  })
  t.is(a.view.pending, 0)
  t.is(a.view.ref, 'task:123-abc')
  await sleep(120) // past the give-up timer: a timer may fire a little before its ms
  const result = done.get(C)[0]
  t.alike(result.votes, [
    [A, 5],
    [B, 4]
  ])
  t.alike(done.get(A)[0], result)
})

test('should read a fist of five when everyone voted', async (t) => {
  const { devices, done, close } = room([A, B])
  t.teardown(close)
  const a = devices.get(A)
  const b = devices.get(B)
  a.start({ kind: 'fist', question: 'Ready to go?' }, 0)
  a.vote(5)
  t.is(a.view.done, false)
  b.vote(1)
  t.ok(a.view.done, 'the last vote reveals it')
  t.is(a.view.consensus, 'concerns')
  t.is(b.view.consensus, 'concerns')
  await sleep(120) // past the give-up timer: a timer may fire a little before its ms
  t.alike(done.get(B)[0].votes, [
    [A, 5],
    [B, 1]
  ])
})

test('should not take an opening that does not match, nor a vote that is not its sender’s', (t) => {
  const { devices, close } = room([A, B], { connected: () => false })
  t.teardown(close)
  const a = devices.get(A)
  const b = devices.get(B)
  a.start({ kind: 'poker', question: 'Pick' }, 0)
  a.vote(3)
  b.receive(A, a.wire())
  const wire = a.wire()
  b.end()
  const honest = { ...wire, done: true, open: { rev: 1, v: 3, n: a.mine.n } }
  // a liar opens another card
  b.receive(A, { ...honest, open: { ...honest.open, v: 4 } })
  t.alike(b.view.votes, [], 'not counted')
  t.is(b.view.pending, 1)
  b.receive(A, honest)
  t.alike(b.view.votes, [[A, 3]], 'the right one is')
  // a later copy of the opening changes nothing
  b.receive(A, { ...honest, open: { ...honest.open, v: 4 } })
  t.alike(b.view.votes, [[A, 3]])
  // a later vote of theirs than the one that opened, before anyone opened it
  b.receive(A, { ...honest, vote: { rev: 2, c: 'c'.repeat(64) }, open: null })
  t.alike(b.view.votes, [], 'the opening was of the one before')
  t.is(b.view.pending, 1)
  // a vote for one who is not a key
  const before = b.view.voters
  b.receive('nope', honest)
  t.is(b.view.voters, before)
  b.receive(A, null)
  b.receive(A, { ...honest, question: '' })
})

test('should take a later vote of a person and ignore an older one', (t) => {
  const { devices, close } = room([A, B], { connected: () => false })
  t.teardown(close)
  const a = devices.get(A)
  const b = devices.get(B)
  a.start(ASK, 0)
  a.vote(0)
  const first = a.wire()
  a.vote(1)
  const second = a.wire()
  b.receive(A, second)
  b.receive(A, first)
  t.alike(b.view.votes, [[A, 1]], 'the later one stays')
  b.receive(A, { ...second, vote: { rev: 2, v: 0 } })
  t.alike(b.view.votes, [[A, 1]], 'the same number says nothing new')
  b.receive(A, { ...second, vote: null })
  t.alike(b.view.votes, [[A, 1]])
})

test('should settle on one of two polls started at once', (t) => {
  const { devices, close } = room([A, B], { connected: () => false })
  t.teardown(close)
  const a = devices.get(A)
  const b = devices.get(B)
  a.start(ASK, 0)
  b.start({ ...ASK, question: 'Other?' }, 0)
  const wires = [a.wire(), b.wire()]
  const winner = wires.sort((x, y) => (x.seed < y.seed ? -1 : 1))[0]
  a.receive(B, b.wire())
  b.receive(A, a.wire())
  t.is(a.view.seed, winner.seed)
  t.is(b.view.seed, winner.seed)
  t.is(a.view.question, winner.question)
  // a poll that lost, said again, changes nothing
  const loser = wires[1]
  a.receive(B, { ...loser, done: true })
  t.is(a.view.done, false)
  // a newer poll replaces it
  a.receive(B, { ...winner, gen: 2, seed: 'f'.repeat(8), question: 'Newer?' })
  t.is(a.view.question, 'Newer?')
})

test('should tell someone who comes in late, and say its state again now and then', async (t) => {
  const { devices, close } = room([A, B], { connected: (from, to) => !(from === A && to === B) })
  t.teardown(close)
  const a = devices.get(A)
  const b = devices.get(B)
  a.start(ASK, 0)
  t.is(b.view, null, 'B did not hear')
  b.receive(A, a.wire()) // the late greeting
  t.is(b.view.question, 'Ship on Friday?')
  const sent = []
  const c = new Poll({
    me: C,
    random: () => SEED,
    onSend: (wire) => sent.push(wire),
    onChange() {},
    onDone() {},
    beat: 15
  })
  t.teardown(() => c.close())
  c._beat() // nothing to say
  t.is(sent.length, 0)
  t.is(c.wire(), null)
  t.is(c.view, null)
  c.roster([C]) // nothing to close
  c.start(ASK, 0)
  const before = sent.length
  await sleep(40)
  t.ok(sent.length > before, 'the beat repeats it')
})

test('should write a result with what came when a vote never opens', async (t) => {
  const { devices, done, close } = room([A, B, C], { connected: () => false })
  t.teardown(close)
  const a = devices.get(A)
  const b = devices.get(B)
  a.start({ kind: 'poker', question: 'Pick' }, 0)
  a.vote(1)
  b.receive(A, a.wire())
  b.vote(2)
  a.receive(B, b.wire())
  a.end() // B's opening never reaches A
  await sleep(120)
  t.is(done.get(A).length, 1)
  t.alike(done.get(A)[0].votes, [[A, 1]], 'only what opened')
  t.is(a.view.pending, 1)
})

// A timer counts on the event loop's clock, which can say the time went by a millisecond
// before Date.now does: one that fires before the poll's own clock says so waits the rest
test('should write a result once its own clock says the wait is over', async (t) => {
  let clock = 0
  const done = []
  const poll = new Poll({
    me: A,
    random: () => '00000001abcdef12',
    onSend() {},
    onChange() {},
    onDone: (result) => done.push(result),
    now: () => clock,
    settle: 10,
    giveUp: 20
  })
  t.teardown(() => poll.close())
  poll.roster([A, B])
  poll.start(ASK, 0)
  poll.end()
  clock = 5 // its timers fire, and this clock says it's too early
  await sleep(60)
  t.is(done.length, 0, 'not before its clock says so')
  clock = 20
  await sleep(60)
  t.is(done.length, 1, 'and written once it does')
})

test('should hold up to as many voters as a poll allows, and forget it all on close', (t) => {
  const { devices, close } = room([A], { connected: () => false })
  t.teardown(close)
  const a = devices.get(A)
  a.start(ASK, 0)
  for (let i = 0; i < MAX_VOTERS + 5; i++) {
    const who = i.toString(16).padStart(64, '0')
    a.receive(who, { ...a.wire(), vote: { rev: 1, v: 0 } })
  }
  t.is(a.view.voters, MAX_VOTERS)
  a.close()
  t.is(a.view, null)
  a.roster([A]) // closed: nothing happens
})

test('should check a result record and list the results of a call', (t) => {
  const result = {
    callId: '1'.repeat(15) + '-abcdef12',
    id: SEED,
    kind: 'poll',
    question: 'Ship?',
    options: ['Yes', 'No'],
    anon: false,
    ref: '',
    starter: A,
    momentMs: 7,
    tally: [1, 1],
    votes: [
      [A, 0],
      [B, 1]
    ]
  }
  t.ok(pollResultOk(result))
  t.ok(pollResultOk({ ...result, anon: true, votes: [] }), 'an anonymous one keeps only the counts')
  t.ok(pollResultOk({ ...result, tally: [0, 0], votes: [] }), 'a poll nobody voted in')
  const bad = (change, message) => t.not(pollResultOk({ ...result, ...change }), true, message)
  bad({ id: 'zz' })
  bad({ tally: [1] }, 'a count for every option')
  bad({ tally: 'x' })
  bad({ tally: [1, -1] })
  bad({ tally: [1, 0.5] })
  bad({ tally: [MAX_VOTERS, MAX_VOTERS] }, 'no more than a call holds')
  bad({ votes: 'x' })
  bad({ anon: true }, 'an anonymous one lists nobody')
  bad({ tally: [2, 0] }, 'the tally is what the votes add up to')
  bad(
    {
      votes: [
        [A, 0],
        [A, 1]
      ]
    },
    'a person votes once'
  )
  bad({ votes: [[A, 0], 'x'] })
  bad({
    votes: [
      [A, 0, 1],
      [B, 1]
    ]
  })
  bad({
    votes: [
      ['nope', 0],
      [B, 1]
    ]
  })
  bad({
    votes: [
      [A, 5],
      [B, 1]
    ]
  })
  bad({
    votes: [
      [A, 0.5],
      [B, 1]
    ]
  })
  const many = Array.from({ length: MAX_VOTERS + 1 }, (_, i) => [
    i.toString(16).padStart(64, '0'),
    0
  ])
  bad({ tally: [MAX_VOTERS + 1, 0], votes: many })
  const list = pollsView([
    { ...result, id: 'b'.repeat(8), momentMs: 3, at: 5, key: b4a.from(A, 'hex') },
    { ...result, id: 'a'.repeat(8), at: 7, key: b4a.from(B, 'hex') },
    { ...result, at: 6, key: b4a.from(B, 'hex') }
  ])
  t.alike(
    list.map((item) => [item.id.slice(0, 2), item.momentMs, item.by === A]),
    [
      ['bb', 3, true],
      ['00', 7, false],
      ['aa', 7, false]
    ]
  )
  t.alike(list[0].votes, [
    { key: A, v: 0 },
    { key: B, v: 1 }
  ])
  t.is(list[0].spread, undefined, 'a poll has no spread')
  const poker = {
    ...result,
    kind: 'poker',
    options: DECKS.poker,
    tally: [0, 0, 0, 0, 1, 0, 1, 0, 0, 0],
    votes: [
      [A, 4],
      [B, 6]
    ],
    at: 1,
    key: b4a.from(A, 'hex')
  }
  const fist = {
    ...poker,
    id: 'c'.repeat(8),
    kind: 'fist',
    options: DECKS.fist,
    tally: [0, 0, 0, 1, 0, 1],
    votes: [
      [A, 3],
      [B, 5]
    ]
  }
  const [one, two] = pollsView([poker, fist])
  t.alike([one.spread.min, one.spread.max, one.consensus], [5, 13, undefined])
  t.alike([two.spread.min, two.consensus], [3, 'agree'])
})

test('should keep a closed poll when the next one starts before it was written', (t) => {
  const { devices, done, close } = room([A, B])
  t.teardown(close)
  const a = devices.get(A)
  const b = devices.get(B)
  a.start(ASK, 0)
  a.vote(0)
  b.vote(1) // everyone voted: closed
  t.is(done.get(A).length, 0, 'not written yet')
  a.start({ ...ASK, question: 'Next?' }, 5)
  t.is(done.get(A).length, 1, 'the closed one was kept as it stood')
  t.alike(done.get(A)[0].counts, [1, 1, 0])
  t.is(done.get(B).length, 1, 'and on the other device, which heard the new poll')
})

test('should keep a closed poll when its person leaves the call before it was written', (t) => {
  const { devices, done, close } = room([A, B])
  t.teardown(close)
  const a = devices.get(A)
  const b = devices.get(B)
  a.start(ASK, 0)
  a.vote(0)
  b.vote(1)
  a.close()
  t.is(done.get(A).length, 1, 'kept as it stood')
  a.close() // nothing more to keep
  t.is(done.get(A).length, 1)
})
