const test = require('brittle')
const b4a = require('b4a')
const Presence = require('../workers/lib/presence')
const seats = require('../workers/lib/seats')
const { TOPIC, createSwarms, waitFor, newIdentity } = require('./helpers')

const { Seats, verdict, seatsOf, SETTLE, CALL_LIMIT } = seats
const ROOM = b4a.from(TOPIC, 'hex')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const key = (n) => n.toString(16).padStart(64, '0')

test('should seat people in the order this device saw them, ties by key, up to the limit', (t) => {
  const s = new Seats()
  t.alike([...s.update([key(3), key(1)], 2, 10)], [key(1), key(3)], 'seen at once: by key')
  t.is(s.seenAt(key(1)), 10)
  t.is(s.seenAt(key(9)), null)
  s.update([key(3), key(1), key(2)], 2, 20)
  t.absent(s.has(key(2)), 'the third waits: the call is full')
  t.is(s.seated.size, 2)
})

test('should keep a seat until its person is gone, and give it to the next one in line', (t) => {
  const s = new Seats()
  s.update([key(5)], 2, 1)
  s.update([key(5), key(9)], 2, 2)
  s.update([key(5), key(9), key(1)], 2, 3)
  s.update([key(5), key(9), key(1), key(2)], 2, 4)
  t.alike([...s.seated], [key(5), key(9)], 'a smaller key that came later bumps nobody')
  s.update([key(5), key(1), key(2)], 2, 5)
  t.alike([...s.seated], [key(5), key(1)], 'the seat goes to the first one seen after')
  t.is(s.seenAt(key(9)), null, 'someone gone is forgotten')
  s.update([key(5), key(1), key(2), key(9)], 2, 6)
  t.absent(s.has(key(9)), 'coming back, they wait like anyone new')
})

test('should settle a newcomer on the list of the one with the smallest key who was in before', (t) => {
  const s = new Seats()
  const [a, b, c, me] = [key(1), key(2), key(3), key(4)]
  s.update([a, b], 3, 1)
  s.update([a, b, me], 3, 10)
  const ask = (said, now = 11) =>
    verdict({ me, joinedAt: 10, before: [a, b], seats: s, said: new Map(said), max: 3, now })
  t.is(ask([]), 'stay', 'nobody before says whom they seat: an app from before')
  t.is(ask([[b, [a, b, me]]]), 'stay', 'named in the list')
  t.is(ask([[a, [a, b]]]), 'wait', 'not named yet, and a seat is free')
  t.is(ask([[a, [a, b, c]]]), 'wait', 'someone gone from the call here does not count')
  t.is(
    ask([
      [a, [a, b, c]],
      [b, [a, b, me]]
    ]),
    'wait',
    'the referee is the smallest key'
  )
  s.update([a, b, me, c], 3, 12)
  t.is(ask([[a, [a, b, c]]]), 'leave', 'the referee seated someone else in the last seat')
  t.is(ask([[a, [a, b, c]]], 10 + SETTLE + 1), 'stay', 'past the settling time, it stays')
  const full = new Seats()
  full.update([a, b, c], 3, 1)
  full.update([a, b, c, me], 3, 2)
  const none = { me, joinedAt: 2, before: [], seats: full, said: new Map(), max: 3 }
  t.is(verdict(none), 'leave', 'no seat here')
})

test('should read the seats a peer says, and nothing broken', (t) => {
  t.alike(seatsOf([key(1)]), [key(1)])
  t.is(seatsOf(undefined), null)
  t.is(seatsOf(['nope']), null)
  t.is(seatsOf([1]), null)
  t.is(seatsOf(new Array(CALL_LIMIT).fill(key(1))).length, CALL_LIMIT, '1.0.15: a list of 64')
  t.is(seatsOf(new Array(CALL_LIMIT + 1).fill(key(1))), null)
})

test('should hold a technical bound far over 16, and read the bound a peer says (1.0.15)', (t) => {
  t.is(CALL_LIMIT, 64)
  t.is(seats.OLDER_LIMIT, 16, 'what 1.0.10 to 1.0.14 hold')
  t.is(seats.holdsOf(64, true), 64, 'a newer app says its bound')
  t.is(seats.holdsOf(2, true), 2, 'the e2e lowers it')
  t.is(seats.holdsOf(undefined, true), 16, 'an app that says whom it seats and no bound: 16')
  t.is(seats.holdsOf(undefined, false), null, 'one before 1.0.10 seats everyone')
  t.is(seats.holdsOf(65, true), 16, 'a bound past the technical one is none')
  t.is(seats.holdsOf('64', false), null)
  const s = new Seats()
  const many = Array.from({ length: 40 }, (_, i) => key(i + 1))
  t.is(s.update(many, CALL_LIMIT, 1).size, 40, 'forty people, each with a seat')
})

test('should take a lower limit only within its bounds, and the e2e force', (t) => {
  t.teardown(() => seats.setCallLimit(CALL_LIMIT))
  t.is(seats.callLimit(), CALL_LIMIT)
  t.absent(seats.setCallLimit(1))
  t.absent(seats.setCallLimit(CALL_LIMIT + 1))
  t.absent(seats.setCallLimit('2'))
  t.ok(seats.setCallLimit(2, { force: true }))
  t.is(seats.callLimit(), 2)
  t.ok(seats.ignoresLimit())
  t.ok(seats.setCallLimit(CALL_LIMIT))
  t.absent(seats.ignoresLimit())
})

// Three presences in one room, all connected, and the open room's call limited to 2
async function three(t, opts = {}) {
  seats.setCallLimit(2)
  t.teardown(() => seats.setCallLimit(CALL_LIMIT))
  const swarms = await createSwarms(t, 3)
  const ids = [await newIdentity(), await newIdentity(), await newIdentity()]
  const all = swarms.map((swarm, i) => {
    const p = new Presence(swarm, { identity: ids[i], ...(opts[i] || {}) })
    t.teardown(() => p.close())
    p.open(ROOM)
    return p
  })
  for (const swarm of swarms) await swarm.join(ROOM, { client: true, server: true }).flushed()
  const named = (p, n) => waitFor(p, 'online', (online) => online.size === n)
  await Promise.all(all.map((p) => (p.online.size === 2 ? null : named(p, 2))))
  return { all, ids }
}

test('should give nobody past the limit a seat, media or a tile, whatever join time they claim', async (t) => {
  // Cris plays an app that ignores the limit: it seats everyone, and says it joined days ago
  const { all, ids } = await three(t, { 2: { capacity: 3 } })
  const [a, b, c] = all
  const [idA, idB, idC] = ids
  c._seatsMe = () => true // and sends to anyone, whether they seat it or not
  a.callState.joinCall()
  await waitFor(b, 'call', (call) => call.has(idA.hex))
  b.callState.joinCall()
  await waitFor(a, 'call', (call) => call.has(idB.hex))
  if (c.call.size < 2) await waitFor(c, 'call', (call) => call.size === 2)
  t.pass('Cris sees both in the call')
  c.callState.joinCall()
  for (const channel of c.channels) {
    channel.messages[2].send({ call: 6 * 24 * 3600 * 1000, speaking: true, callId: null })
  }
  await sleep(500)
  t.alike([...a.call.keys()], [idB.hex], 'Ana seats Bruno and nobody else')
  t.alike([...b.call.keys()], [idA.hex], 'nor does Bruno: an old join time counts for nothing')
  const heard = { a: 0, b: 0, c: 0 }
  a.on('audio', ({ from }) => from === idC.hex && heard.a++)
  b.on('audio', ({ from }) => from === idC.hex && heard.b++)
  c.on('audio', () => heard.c++)
  t.is(c.streams.sendAudio(b4a.from('mine'), { seq: 1, at: 1 }), 2, 'Cris sends to both')
  t.is(a.streams.sendAudio(b4a.from('ana'), { seq: 1, at: 1 }), 1, 'Ana to Bruno only')
  t.is(a.quality.size, 1, 'Ana measures only the seated')
  await sleep(500)
  t.is(heard.a + heard.b, 0, 'what Cris sends is dropped')
  t.is(heard.c, 0, 'and Cris hears nobody')

  // Bruno leaves: the seat is Cris's now, as the next one seen in the call
  b.callState.leaveCall()
  await waitFor(a, 'call', (call) => call.has(idC.hex))
  t.alike([...a.call.keys()], [idC.hex])
})

test('should let exactly one of two who join at once for the last seat stay', async (t) => {
  const { all, ids } = await three(t)
  const [a, b, c] = all
  a.callState.joinCall()
  await Promise.all([
    waitFor(b, 'call', (call) => call.has(ids[0].hex)),
    waitFor(c, 'call', (call) => call.has(ids[0].hex))
  ])
  const out = []
  b.on('full', () => out.push('b'))
  c.on('full', () => out.push('c'))
  b.callState.joinCall()
  c.callState.joinCall()
  const deadline = Date.now() + 5000
  while (out.length === 0 && Date.now() < deadline) await sleep(50)
  await sleep(500)
  t.is(out.length, 1, `one of them finds the call filled up just before (${out})`)
  const [loser, winner] = out[0] === 'b' ? [b, ids[2]] : [c, ids[1]]
  t.is(loser.inCall, true, 'it is the app that leaves, nobody puts it out')
  loser.callState.leaveCall()
  const same = () => a.call.size === 1 && a.call.has(winner.hex)
  while (!same() && Date.now() < deadline + 10000) await sleep(50)
  t.ok(same(), 'everyone ends on the same two')
})
