// Someone the room's owner or an admin takes out of a call is out of it on every
// device that holds the signed removal, not only on their own: no seat, no tile, no media
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Presence = require('../workers/lib/presence')
const { TOPIC, createSwarms, waitFor, newIdentity } = require('./helpers')

const ROOM = b4a.from(TOPIC, 'hex')
const CALL = '000001700000000-0123abcd'
const NEXT = '000001700000009-0123abcd'
const OLDER = '000000000000001-00000000' // an id smaller than the call's, which a merge would take
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, what) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return
    await sleep(25)
  }
  throw new Error('timed out: ' + what)
}

// What a removal signs, as presence-removals.js says it
function removal(identity, call, key, by = identity.hex) {
  const data = b4a.from(`capy/call-remove\n${TOPIC}\n${call}\n${key}`)
  return { call, key, by, proof: b4a.toString(identity.sign(data), 'hex') }
}

// People in the room: the first one owns it (the only one each presence takes a removal from,
// but the `unsure` ones, left as a presence starts), each pair in `links` connected on a swarm
// topic of its own, so the others are not; the `later` ones open the room when the test says
async function people(t, count, links, { later = [], unsure = [] } = {}) {
  const swarms = await createSwarms(t, count)
  const ids = []
  for (let i = 0; i < count; i++) ids.push(await newIdentity())
  const owner = ids[0].hex
  const all = swarms.map((swarm, i) => {
    const presence = new Presence(swarm, { identity: ids[i] })
    t.teardown(() => presence.close())
    if (!unsure.includes(i)) presence.mayRemove = (by, key) => by === owner && key !== owner
    return presence
  })
  all.forEach((presence, i) => {
    if (!later.includes(i)) presence.open(ROOM)
  })
  for (const [i, j] of links) {
    const topic = b4a.alloc(32, 16 * i + j + 1)
    const connected = Promise.all([
      waitFor(swarms[i], 'connection'),
      waitFor(swarms[j], 'connection')
    ])
    await swarms[i].join(topic, { client: true, server: true }).flushed()
    await swarms[j].join(topic, { client: true, server: true }).flushed()
    await connected
  }
  return { swarms, ids, all }
}

// A message on the removals' channel message, from `from` to everyone it has a channel with
function sendRaw(from, message) {
  for (const channel of from.channels) channel.messages[17].send(message)
}

test('should take someone out of the call on every device in it, from the owner alone', async (t) => {
  const { ids, all } = await people(t, 3, [
    [0, 1],
    [0, 2],
    [1, 2]
  ])
  const [owner, a, c] = all
  const [idO, idA, idC] = ids
  t.is(
    owner.removals.removeFromCall(idC.hex),
    null,
    'nobody is taken out of a call this side is not in'
  )
  for (const presence of all) presence.callState.joinCall({ callId: CALL })
  await until(() => all.every((presence) => presence.call.size === 2), 'everyone in the call')

  const fromC = { audio: 0, video: 0 }
  a.on('audio', ({ from }) => {
    if (from === idC.hex) fromC.audio++
  })
  a.on('video', ({ from }) => {
    if (from === idC.hex) fromC.video++
  })
  const frame = b4a.from('an opus frame')
  c.streams.sendAudio(frame, { seq: 1, at: 1 })
  await until(() => fromC.audio === 1, 'A hears C')

  // A member's removal is nobody's: not of C, and not one that says the owner signed it
  sendRaw(a, { removals: [removal(idA, CALL, idC.hex)] })
  sendRaw(a, { removals: [removal(idA, CALL, idC.hex, idO.hex)] })
  sendRaw(a, { removals: 'all of them' })
  sendRaw(a, null)
  const broken = removal(idO, CALL, idC.hex)
  sendRaw(a, {
    removals: [
      null,
      { ...broken, call: 'yesterday' },
      { ...broken, key: 'C' },
      { ...broken, by: 42 },
      { ...broken, proof: 'not hex' },
      { ...broken, call: NEXT } // signed for another call
    ]
  })
  await sleep(300)
  t.ok(owner.call.has(idC.hex) && c.call.has(idA.hex), 'nobody took a removal from a member')
  t.absent(owner.removals.isOut(idC.hex))
  t.is(owner.removals.removeFromCall('C'), null, 'nor one of somebody who is not a key')

  // The owner's: C is out at once on the owner's device, and on A's once it comes, and C's app
  // hears it was taken out, as with the control the owner sends C alone
  const out = waitFor(a, 'call', (call) => !call.has(idC.hex))
  const told = waitFor(c, 'control')
  t.is(owner.removals.removeFromCall(idC.hex), 2, 'to everyone the owner is connected to')
  t.absent(owner.call.has(idC.hex), 'out on the owner’s device at once')
  await out
  t.alike(await told, { from: idO.hex, action: 'remove' })
  t.ok(a.removals.isOut(idC.hex))
  t.alike([...a.call.keys()], [idO.hex], 'A sees only the owner in the call')

  // C's app stays (a modified one would): nothing goes from A to C, and nothing of C's is heard
  t.is(a.streams.sendAudio(frame, { seq: 2, at: 2 }), 1, 'A sends to the owner alone')
  t.is(a.streams.sendVideo(b4a.from('a frame'), { seq: 1, at: 2, key: true }), 1)
  t.is(c.streams.sendAudio(frame, { seq: 2, at: 3 }), 2, 'C still sends')
  c.streams.sendVideo(b4a.from('a frame'), { seq: 1, at: 3, key: true })
  await sleep(300)
  t.alike(fromC, { audio: 1, video: 0 }, 'A drops what C sends')

  // Coming back into the same call, even saying another id, gets C nowhere
  c.callState.leaveCall()
  c.callState.joinCall({ callId: CALL })
  await sleep(300)
  t.absent(a.call.has(idC.hex), 'not back in the same call')
  t.ok(c.removals.isOut(idC.hex), 'and C’s own device knows it is out')
  c.callState.leaveCall()
  c.callState.joinCall({ callId: OLDER })
  await sleep(300)
  t.absent(a.call.has(idC.hex), 'nor as another call')
  t.is(a.callId, CALL, 'whose id nobody takes')

  // Out of the call, A still sees C out of it while the owner is in it
  a.callState.leaveCall()
  t.ok(a.removals.isOut(idC.hex), 'the call goes on with the owner')
  t.absent(a.call.has(idC.hex))

  // A new call is a new call
  owner.callState.leaveCall()
  c.callState.leaveCall()
  await until(() => !a.removals.isOut(idC.hex), 'the call is over')
  for (const presence of all) presence.callState.joinCall({ callId: NEXT })
  await until(() => a.call.has(idC.hex) && owner.call.has(idC.hex), 'C in the next call')
  a.hellos.setVisible(true) // greets again: the removals of a call that is over go nowhere
  c.streams.sendAudio(frame, { seq: 3, at: 4 })
  await until(() => fromC.audio === 2, 'A hears C again')

  // The newest of them are kept
  for (let i = 0; i < 70; i++) {
    owner.removals.removeFromCall(b4a.toString(crypto.randomBytes(32), 'hex'))
  }
  t.is(owner._removals.size, 64)
  t.ok(owner.call.has(idC.hex), 'C was not one of them')
})

test('should pass a removal on to devices the remover has no connection to, and later ones', async (t) => {
  // The owner (0) reaches A (1) only through B (2), who is not in the call; C (3) is in it. D (4)
  // opens the room later, connected to A and C only
  const { ids, all } = await people(
    t,
    5,
    [
      [0, 2],
      [2, 1],
      [1, 3],
      [0, 3],
      [4, 1],
      [4, 3]
    ],
    { later: [4] }
  )
  const [owner, a, b, c, d] = all
  const [idO, idA, , idC] = ids
  owner.callState.joinCall({ callId: CALL })
  a.callState.joinCall({ callId: CALL })
  c.callState.joinCall({ callId: CALL })
  await until(() => a.call.has(idC.hex) && owner.call.has(idC.hex), 'C in the call')
  t.absent(a.call.has(idO.hex), 'A has no connection to the owner')

  const out = waitFor(a, 'call', (call) => !call.has(idC.hex))
  owner.removals.removeFromCall(idC.hex)
  await out
  t.ok(b.removals.isOut(idC.hex), 'B, out of the call, passed it on')

  // D is told as its channels open, and C's app, still in the call, is out of it there too
  d.open(ROOM)
  await until(() => d.removals.isOut(idC.hex), 'D holds the removal')
  d.callState.joinCall({ callId: CALL })
  await until(() => d.call.has(idA.hex), 'D in the call with A')
  await sleep(200)
  t.absent(d.call.has(idC.hex), 'without C')
})

test('should take no removal before the account says who may make one', async (t) => {
  const { ids, all } = await people(t, 2, [[0, 1]], { unsure: [1] })
  const [owner, a] = all
  for (const presence of all) presence.callState.joinCall({ callId: CALL })
  await until(() => a.call.has(ids[0].hex), 'both in the call')
  t.is(owner.removals.removeFromCall(b4a.toString(crypto.randomBytes(32), 'hex')), 1)
  await sleep(200)
  t.is(a._removals.size, 0, 'nobody may, as a presence starts')
})
