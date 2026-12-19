// A big call stays smooth (presence.js). Video goes only to who takes it, a side that
// takes a track again gets a keyframe, a track it stops taking is no loss, voices go to the
// window a few at a time past VOICES, an older app gets the seats it reads, and one that seats
// the call without this side neither hears it nor is heard
const PresenceCall = require('../workers/lib/presence-call')
const test = require('brittle')
const b4a = require('b4a')
const Presence = require('../workers/lib/presence')
const Link = require('../workers/lib/quality')
const { Seats, CALL_LIMIT, OLDER_LIMIT } = require('../workers/lib/seats')
const { TOPIC, createSwarms, waitFor, newIdentity } = require('./helpers')

const ROOM = b4a.from(TOPIC, 'hex')
const { VOICES, PREROLL, MAX_VOICE } = Presence.crowd
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const key = (n) => n.toString(16).padStart(64, '0')
const callHas = (k) => (call) => call.has(k)

async function inCall(t) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = new Presence(swarmA, { identity: idA })
  const b = new Presence(swarmB, { identity: idB })
  t.teardown(() => a.close())
  t.teardown(() => b.close())
  a.open(ROOM)
  b.open(ROOM)
  for (const swarm of [swarmA, swarmB]) {
    await swarm.join(ROOM, { client: true, server: true }).flushed()
  }
  await Promise.all([
    waitFor(a, 'online', (online) => online.has(idB.hex)),
    waitFor(b, 'online', (online) => online.has(idA.hex))
  ])
  const seen = Promise.all([
    waitFor(a, 'call', callHas(idB.hex)),
    waitFor(b, 'call', callHas(idA.hex))
  ])
  a.callState.joinCall()
  b.callState.joinCall()
  await seen
  return { a, b, idA, idB, swarmA, swarmB }
}

async function until(fn, ms = 5000) {
  const deadline = Date.now() + ms
  while (!fn()) {
    if (Date.now() > deadline) return false
    await sleep(20)
  }
  return true
}

test('should send video only to who takes it, and a keyframe to one that takes it again', async (t) => {
  const { a, b, idA, idB } = await inCall(t)
  t.alike(a.audience, { camera: 1, screen: 1 }, 'everyone takes everything until they say')
  t.is(a.streams.sendVideo(b4a.from('frame'), { seq: 1, at: 1 }), 1)

  b.streams.takeVideo({ camera: [], screen: null })
  t.ok(await until(() => a.audience.camera === 0), 'Bruno says he takes no camera of Ana’s')
  t.is(a.audience.screen, 1, 'but her screen, yes')
  t.is(a.streams.sendVideo(b4a.from('frame'), { seq: 2, at: 2 }), 0, 'so her camera goes to nobody')
  t.is(
    a.streams.sendVideo(b4a.from('frame'), { seq: 1, at: 1, track: 'screen' }),
    1,
    'her screen does'
  )
  b.streams.takeVideo({ camera: [], screen: null }) // the same again: nothing is said
  let heard = 0
  b.on('video', ({ track }) => track === 'camera' && heard++)
  const [toB] = a.channels
  a._voice.get(toB).takes.camera = true // Ana plays an app that sends anyway
  a.streams.sendVideo(b4a.from('frame'), { seq: 3, at: 3 })
  await sleep(300)
  t.is(heard, 0, 'what comes of a track Bruno doesn’t take is dropped unread')
  a._voice.get(toB).takes.camera = false

  const asked = waitFor(a, 'keyframe', (from) => from === idB.hex)
  b.streams.takeVideo({ camera: [idA.hex, 'not a key'], screen: null })
  t.is(await asked, idB.hex, 'taking it again asks Ana for a keyframe')
  const got = waitFor(b, 'video')
  t.is(a.streams.sendVideo(b4a.from('key'), { seq: 9, at: 9, key: true }), 1)
  t.is((await got).seq, 9, 'and her camera comes again')

  b.callState.leaveCall()
  await waitFor(a, 'call', (call) => !call.has(idB.hex))
  b.callState.joinCall()
  t.ok(
    await until(() => a.audience.camera === 1),
    'in the call again, Bruno takes it all until his window says otherwise'
  )
})

test('should forget a track it stops taking, so what the sender numbered meanwhile is no loss', async (t) => {
  const link = new Link(() => 0)
  for (let seq = 1; seq <= 10; seq++) link.packet('camera', seq, seq * 10, seq * 10)
  link.forget('camera')
  link.packet('camera', 900, 1000, 1000)
  t.is(link.read(1000).video.camera.lost, 0, 'nothing lost between 10 and 900')
  const { b } = await inCall(t)
  const [channel] = b.channels
  b.streams._linkOf(channel).packet('camera', 1, Date.now(), 1)
  b._frames.set(channel, new Map([['camera', { done: null, partial: new Map() }]]))
  b.streams.takeVideo({ camera: [] })
  t.absent(b._links.get(channel).tracks.has('camera'), 'the camera’s reading went')
  t.absent(b._frames.get(channel).has('camera'), 'and its frames being put together')
})

test('should say whom it seats to an older app up to 16, and all of it to a newer one', (t) => {
  const p = new Presence({ on() {}, connections: [] }, { identity: { hex: key(99) } })
  p.channels.add({})
  p.streams.takeVideo({ camera: [] }) // out of a call: nobody to tell
  p.channels.clear()
  p._callSince = Date.now()
  const sent = []
  const channel = { messages: { 2: { send: (state) => sent.push(state) } } }
  const many = Array.from({ length: 20 }, (_, i) => key(i + 1))
  p._seats.update(many, CALL_LIMIT)
  p.callState._sendVoice(channel)
  t.is(sent[0].seats, undefined, 'an app not known to read more gets no list of 20')
  t.is(sent[0].holds, CALL_LIMIT, 'and is told the bound this side holds')
  p._voice.set(channel, { holds: CALL_LIMIT })
  p.callState._sendVoice(channel)
  t.is(sent[1].seats.length, 20, 'a newer one gets all of it')
  t.ok(JSON.stringify({ ...sent[1], seats: new Array(CALL_LIMIT).fill(key(1)) }).length < MAX_VOICE)
  const few = new Presence({ on() {}, connections: [] }, { identity: { hex: key(99) } })
  few._callSince = Date.now()
  few._seats.update(many.slice(0, OLDER_LIMIT), CALL_LIMIT)
  few.callState._sendVoice(channel)
  t.is(sent[2].seats.length, OLDER_LIMIT, 'an older one gets 16, which it reads')
})

test('should neither hear nor be heard by an older app that seats the call without it', async (t) => {
  const { a, b, idA, idB } = await inCall(t)
  const others = Array.from({ length: OLDER_LIMIT }, (_, i) => key(i + 1))
  const say = (seats) => {
    for (const channel of b.channels) {
      channel.messages[2].send({ call: 1000, speaking: false, callId: null, seats })
    }
  }
  // Bruno plays a 1.0.14: he says whom he seats (16, without Ana) and no bound
  say(others)
  t.ok(await until(() => a.callState.unheard(idB.hex)), 'Ana sees Bruno can’t hear her')
  t.is(a.streams.sendAudio(b4a.from('ana'), { seq: 1, at: 1 }), 0, 'and sends him nothing')
  t.is(a.audience.camera, 0)
  say(others.slice(0, 3))
  t.ok(await until(() => !a.callState.unheard(idB.hex)), 'a seat left for her: he will seat her')
  say([...others.slice(0, 15), idA.hex])
  t.ok(
    await until(() => a.streams.sendAudio(b4a.from('ana'), { seq: 2, at: 2 }) === 1),
    'named: heard'
  )
  t.absent(a.callState.unheard(key(5)), 'nobody else is in the call')
  a.callState.leaveCall()
  t.absent(a.callState.unheard(idB.hex), 'out of the call, nothing to say')
})

test('should read a secure room’s capacity as every app’s bound', (t) => {
  const seatsMe = PresenceCall.prototype._seatsMe
  const me = { hex: key(9) }
  const state = { seats: [key(1), key(2), key(3)], holds: OLDER_LIMIT }
  t.ok(
    seatsMe.call({ presence: { capacity: 0, identity: me } }, state),
    'an open room: 3 of 16, a seat left'
  )
  t.absent(
    seatsMe.call({ presence: { capacity: 3, identity: me } }, state),
    'a secure room of 3: full without me'
  )
})

test('should settle with a referee that holds the same bound only', (t) => {
  const settle = PresenceCall.prototype._settle
  const me = key(9)
  const s = new Seats()
  s.update([key(1), key(2)], 3, 1)
  s.update([key(1), key(2), me], 3, 2)
  s.update([key(1), key(2), me, key(3)], 3, 3) // the third came after: it waits here
  const channel = {}
  const full = []
  const fake = (holds, capacity = 0) => ({
    _voice: new Map([[channel, { seats: [key(1), key(2), key(3)], holds }]]),
    _who: new Map([[channel, key(1)]]),
    identity: { hex: me },
    _seats: s,
    limit: 3,
    capacity,
    _callSince: Date.now(),
    _before: new Set([key(1), key(2)]),
    _settled: false,
    emit: (name) => full.push(name)
  })
  const older = fake(OLDER_LIMIT)
  settle.call({ presence: older })
  t.ok(older._settled, 'an app of another bound is no referee: it stays')
  t.alike(full, [])
  settle.call({ presence: fake(3) })
  t.alike(full, ['full'], 'one that holds the same: the call filled up just before')
  settle.call({ presence: fake(OLDER_LIMIT, 3) })
  t.alike(full, ['full', 'full'], 'in a secure room, every app holds the room’s capacity')
})

test('should hand the window VOICES voices at once past VOICES, the latest speakers first', (t) => {
  const me = key(99)
  const p = new Presence({ on() {}, connections: [] }, { identity: { hex: me } })
  p._callSince = Date.now()
  const people = Array.from({ length: VOICES + 4 }, (_, i) => key(i + 1))
  const sockets = new Map()
  for (const person of [...people, me]) {
    const channel = { person }
    const socket = { person }
    sockets.set(person, socket)
    p._bySocket.set(socket, channel)
    p._who.set(channel, person)
    p._voice.set(channel, { speaking: false, seats: null, holds: null })
  }
  p._seated = new Set([...people, me])
  const heard = []
  p.on('audio', ({ from, seq }) => heard.push(from + ':' + seq))
  const call = (speaking = []) =>
    new Map(people.map((person) => [person, { speaking: speaking.includes(person) }]))
  p.streams._pickVoices(new Map([...call()].reverse()))
  p.streams._pickVoices(call())
  t.is(p._voices.size, VOICES, 'sixteen voices of twenty')
  const last = people.at(-1)
  t.absent(p._voices.has(last), 'by key while nobody spoke')
  for (let seq = 1; seq <= PREROLL + 2; seq++) {
    p.streams._onaudio(sockets.get(last), seq, seq, b4a.from('x'))
  }
  p.streams._onaudio(sockets.get(people[0]), 1, 1, b4a.from('x'))
  p.streams._onaudio(sockets.get(me), 1, 1, b4a.from('x'))
  t.alike(heard, [people[0] + ':1', me + ':1'], 'a voice past the sixteen is held, yours never')

  p._spokeAt.set(last, Date.now())
  p.streams._pickVoices(call([last]))
  t.ok(p._voices.has(last), 'she speaks: her voice goes')
  t.alike(
    heard.slice(2),
    [3, 4, 5, 6, 7].map((seq) => last + ':' + seq),
    'with her last five frames first'
  )
  t.absent(p._voices.has(people[VOICES - 1]), 'and someone who never spoke gives way')

  const small = new Map([...call()].slice(0, VOICES))
  p.streams._onaudio(sockets.get(people[VOICES]), 1, 1, b4a.from('x'))
  p.streams._pickVoices(small)
  t.is(p._voices, null, 'a call of sixteen or fewer: every voice')
  t.is(p._preroll.size, 0, 'and nothing held of anyone gone')
})
