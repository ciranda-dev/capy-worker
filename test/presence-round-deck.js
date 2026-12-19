const test = require('brittle')
const b4a = require('b4a')
const { createSwarms, waitFor, newIdentity } = require('./helpers')
const {
  ROOM,
  sleep,
  createPresence,
  connect,
  callHas,
  inCall,
  rogue
} = require('./helpers/presence')

const wireOf = (extra = {}, order = ['1'.repeat(64), '2'.repeat(64)]) => ({
  gen: 1,
  seed: '00112233445566778899aabbccddeeff',
  secs: 60,
  order,
  turn: 0,
  rev: 0,
  paused: false,
  elapsed: 0,
  ...extra
})

const DECK = '00112233445566778899aabbccddeeff'
const deckWire = (by, extra = {}) => ({
  gen: 1,
  deck: DECK,
  by,
  name: 'Roadmap.pdf',
  pages: 12,
  page: 1,
  rev: 0,
  ended: false,
  ...extra
})
const jpegBase64 = (size = 64) => {
  const bytes = b4a.alloc(size, 5)
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x04, 0x38, 0x07, 0x80])
  return b4a.toString(bytes, 'base64')
}
const pageWire = (extra = {}) => ({
  deck: DECK,
  page: 3,
  width: 1280,
  height: 720,
  data: jpegBase64(),
  ...extra
})

test('should carry the round to the people in the call, and to whoever comes in after it began', async (t) => {
  const { a, b, idA } = await inCall(t)
  const state = wireOf()
  t.is(a.messages.sendRound(state), 1, 'out on the one connection in the call')
  const got = await waitFor(b, 'round')
  t.alike(got, { from: idA.hex, round: state }, 'named by the hello it proved')

  // B says what its round is now to someone who comes into the call after it began
  b.roundSource = () => wireOf({ turn: 1 })
  a.callState.leaveCall()
  await waitFor(b, 'call', (call) => call.size === 0)
  t.is(a.messages.sendRound(state), 0, 'out of the call there is nobody to tell')
  const late = waitFor(a, 'round')
  a.callState.joinCall()
  await waitFor(b, 'call', callHas(idA.hex))
  t.is((await late).round.turn, 1, 'it gets the state as B holds it, as it comes in')

  b.roundSource = () => null
  a.callState.leaveCall()
  await waitFor(b, 'call', (call) => call.size === 0)
  let heard = 0
  a.on('round', () => heard++)
  a.callState.joinCall()
  await waitFor(b, 'call', callHas(idA.hex))
  await sleep(100)
  t.is(heard, 0, 'and nothing when there is no round')
})

test('should tell a connection that is in the call when this side greets it', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = createPresence(t, swarmA, { identity: idA })
  const b = createPresence(t, swarmB, { identity: idB })
  a.roundSource = () => wireOf({ turn: 1 })
  a.open(ROOM)
  b.open(ROOM)
  a.callState.joinCall()
  b.callState.joinCall()
  const heard = waitFor(b, 'round')
  await connect(swarmA, swarmB)
  t.is((await heard).round.turn, 1, 'a connection made during the call hears the round')
})

test('should keep a round out of what it should not reach', async (t) => {
  const { a, b } = await inCall(t)
  const rounds = []
  b.on('round', (round) => rounds.push(round))
  a.callState.leaveCall()
  await waitFor(b, 'call', (call) => call.size === 0)
  a.channels.values().next().value.messages[10].send(wireOf())
  await sleep(100)
  t.is(rounds.length, 0, 'not from someone out of the call')
  const back = waitFor(b, 'call', (call) => call.size === 1)
  a.callState.joinCall()
  await back
  b.callState.leaveCall()
  await waitFor(a, 'call', (call) => call.size === 0)
  a.channels.values().next().value.messages[10].send(wireOf())
  await sleep(100)
  t.is(rounds.length, 0, 'nor to someone out of the call')
})

test('should hold a secure room to no round at all', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const members = new Set([idA.hex, idB.hex])
  const secret = b4a.alloc(32, 7)
  const a = createPresence(t, swarmA, { identity: idA, secret, members, capacity: 4 })
  const b = createPresence(t, swarmB, { identity: idB, secret, members, capacity: 4 })
  a.open(ROOM)
  b.open(ROOM)
  await connect(swarmA, swarmB)
  const seen = Promise.all([
    waitFor(a, 'call', callHas(idB.hex)),
    waitFor(b, 'call', callHas(idA.hex))
  ])
  a.callState.joinCall()
  b.callState.joinCall()
  await seen
  b.roundSource = () => wireOf()
  let heard = 0
  b.on('round', () => heard++)
  t.is(a.messages.sendRound(wireOf()), 0, 'a secure room says nothing of it')
  a.channels.values().next().value.messages[10].send(wireOf())
  await sleep(150)
  t.is(heard, 0, 'and hears nothing of it')
})

test('should drop a round that is not one, and cut a flood of them', async (t) => {
  const { a, idB, round, voice, send, prove } = await rogue(t, { round: true })
  a.callState.joinCall()
  const heard = []
  a.on('round', (item) => heard.push(item))
  send(round, wireOf()) // before it says who it is
  await sleep(100)
  prove()
  send(voice, { call: 0, speaking: false })
  await waitFor(a, 'call', callHas(idB.hex))
  round.send('{not json')
  round.send(JSON.stringify({ ...wireOf(), pad: 'x'.repeat(5000) }))
  send(round, wireOf({ secs: 600 }))
  send(round, wireOf({ order: ['not a key'] }))
  send(round, [1, 2])
  await sleep(150)
  t.is(heard.length, 0, 'nothing from before it was named, and nothing broken')
  for (let i = 0; i < 40; i++) send(round, wireOf({ rev: i }))
  await sleep(300)
  t.is(heard.length, 12, 'twelve in two seconds from one person, the rest dropped')
  t.is(heard[0].from, idB.hex)
  await sleep(2000)
  send(round, wireOf({ rev: 99 }))
  await waitFor(a, 'round', (item) => item.round.rev === 99)
})

test('should tell an older app of the round without it minding', async (t) => {
  const { a, idB, voice, send, prove } = await rogue(t) // eight messages: it has no round
  a.callState.joinCall()
  prove()
  send(voice, { call: 0, speaking: false })
  await waitFor(a, 'call', callHas(idB.hex))
  t.is(a.messages.sendRound(wireOf()), 1)
  await sleep(150)
  t.is(a.peers, 1, 'the connection is still up')
})

test('should tell a person the room keeps out nothing of the round', async (t) => {
  const { a, b, idB } = await inCall(t)
  let asked = 0
  a.roundSource = () => {
    asked++
    return wireOf()
  }
  a.setBanned(new Set([idB.hex]))
  await sleep(100)
  t.is(a.messages.sendRound(wireOf()), 0, 'no state goes to them')
  b.callState.leaveCall()
  await waitFor(a, 'call', (call) => call.size === 0)
  b.callState.joinCall()
  await waitFor(a, 'call', (call) => call.has(idB.hex))
  t.is(asked, 0, 'and none when they come back into the call')
  a.setBanned(new Set())
  await sleep(100)
  t.is(a.messages.sendRound(wireOf()), 1, 'let back in, they hear it again')
})

test('should carry the presentation to the people in the call, and to whoever comes in after it began', async (t) => {
  const { a, b, idA } = await inCall(t)
  const state = deckWire(idA.hex)
  t.is(a.messages.sendDeck(state), 1, 'out on the one connection in the call')
  t.alike(await waitFor(b, 'deck'), { from: idA.hex, deck: state }, 'named by the hello it proved')

  a.deckSource = () => deckWire(idA.hex, { page: 4, rev: 1 })
  b.callState.leaveCall()
  await waitFor(a, 'call', (call) => call.size === 0)
  t.is(b.messages.sendDeck(state), 0, 'out of the call there is nobody to tell')
  const late = waitFor(b, 'deck')
  b.callState.joinCall()
  await waitFor(a, 'call', callHas(b.identity.hex))
  t.is((await late).deck.page, 4, 'it gets the state as the presenter holds it')

  a.deckSource = () => null
  b.callState.leaveCall()
  await waitFor(a, 'call', (call) => call.size === 0)
  let heard = 0
  b.on('deck', () => heard++)
  b.callState.joinCall()
  await waitFor(a, 'call', callHas(b.identity.hex))
  await sleep(100)
  t.is(heard, 0, 'and nothing when there is no presentation')
})

test('should tell a connection that is in the call when this side greets it of the presentation', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = createPresence(t, swarmA, { identity: idA })
  const b = createPresence(t, swarmB, { identity: idB })
  a.deckSource = () => deckWire(idA.hex, { page: 2 })
  a.open(ROOM)
  b.open(ROOM)
  a.callState.joinCall()
  b.callState.joinCall()
  const heard = waitFor(b, 'deck')
  await connect(swarmA, swarmB)
  t.is((await heard).deck.page, 2, 'a connection made during the call hears it')
})

test('should ask the presenter for a page and answer only the one who asked', async (t) => {
  const { a, b, idA, idB } = await inCall(t)
  const asked = waitFor(a, 'deck-want')
  t.is(b.messages.sendDeckTo(idA.hex, 'want', { deck: DECK, page: 5 }), 1, 'to the presenter alone')
  t.alike(await asked, { from: idB.hex, want: { deck: DECK, page: 5 } })
  const got = waitFor(b, 'deck-page')
  t.is(
    a.messages.sendDeckTo(idB.hex, 'page', pageWire({ page: 5 })),
    1,
    'and the page to who asked'
  )
  const { from, page } = await got
  t.is(from, idA.hex)
  t.alike([page.deck, page.page, page.width, page.height], [DECK, 5, 1280, 720])
  t.is(page.data.length, 64, 'as bytes')
  t.is(a.messages.sendDeckTo('f'.repeat(64), 'page', pageWire()), 0, 'nobody else is there')
  b.callState.leaveCall()
  await waitFor(a, 'call', (call) => call.size === 0)
  t.is(a.messages.sendDeckTo(idB.hex, 'page', pageWire()), 0, 'not to one out of the call')
  a.callState.leaveCall()
  t.is(a.messages.sendDeckTo(idB.hex, 'page', pageWire()), 0, 'nor from out of it')
  t.is(a.messages.sendDeck(deckWire(idA.hex)), 0)
})

test('should keep the presentation out of what it should not reach', async (t) => {
  const { a, b, idA } = await inCall(t)
  const heard = []
  for (const kind of ['deck', 'deck-want', 'deck-page']) b.on(kind, (item) => heard.push(item))
  a.on('deck-want', (item) => heard.push(item))
  a.callState.leaveCall()
  await waitFor(b, 'call', (call) => call.size === 0)
  const [state, want, page] = a.channels.values().next().value.messages.slice(11)
  state.send(deckWire(idA.hex))
  want.send({ deck: DECK, page: 1 })
  page.send(pageWire())
  await sleep(150)
  t.is(heard.length, 0, 'nothing from someone out of the call')
  const back = waitFor(b, 'call', (call) => call.size === 1)
  a.callState.joinCall()
  await back
  b.callState.leaveCall()
  await waitFor(a, 'call', (call) => call.size === 0)
  state.send(deckWire(idA.hex))
  await sleep(100)
  t.is(heard.length, 0, 'nor to someone out of the call')
})

test('should hold a secure room to no presentation at all', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const members = new Set([idA.hex, idB.hex])
  const secret = b4a.alloc(32, 7)
  const a = createPresence(t, swarmA, { identity: idA, secret, members, capacity: 4 })
  const b = createPresence(t, swarmB, { identity: idB, secret, members, capacity: 4 })
  a.open(ROOM)
  b.open(ROOM)
  await connect(swarmA, swarmB)
  const seen = Promise.all([
    waitFor(a, 'call', callHas(idB.hex)),
    waitFor(b, 'call', callHas(idA.hex))
  ])
  a.callState.joinCall()
  b.callState.joinCall()
  await seen
  a.deckSource = () => deckWire(idA.hex)
  let heard = 0
  for (const kind of ['deck', 'deck-want', 'deck-page']) b.on(kind, () => heard++)
  t.is(a.messages.sendDeck(deckWire(idA.hex)), 0, 'a secure room says nothing of it')
  t.is(a.messages.sendDeckTo(idB.hex, 'page', pageWire()), 0)
  t.is(a.messages.sendDeckTo(idB.hex, 'want', { deck: DECK, page: 1 }), 0)
  const [state, want, page] = a.channels.values().next().value.messages.slice(11)
  state.send(deckWire(idA.hex))
  want.send({ deck: DECK, page: 1 })
  page.send(pageWire())
  b.callState.leaveCall()
  await waitFor(a, 'call', (call) => call.size === 0)
  b.callState.joinCall()
  await sleep(150)
  t.is(heard, 0, 'and hears nothing of it, nor when it comes into the call')
})

test('should drop a presentation, a want and a page that are not, and cut a flood of them', async (t) => {
  const { a, idB, deck, voice, send, prove } = await rogue(t, { deck: true })
  const [state, want, page] = deck
  a.callState.joinCall()
  const heard = []
  for (const kind of ['deck', 'deck-want', 'deck-page']) {
    a.on(kind, (item) => heard.push([kind, item]))
  }
  send(state, deckWire(idB.hex)) // before it says who it is
  send(want, { deck: DECK, page: 1 })
  send(page, pageWire())
  await sleep(100)
  prove()
  send(voice, { call: 0, speaking: false })
  await waitFor(a, 'call', callHas(idB.hex))
  t.is(
    a.messages.sendDeckTo(idB.hex, 'want', { deck: DECK, page: 1 }),
    1,
    'A asks B for a page (14.24)'
  )
  state.send('{not json')
  want.send('{not json')
  page.send('{not json')
  state.send(JSON.stringify({ ...deckWire(idB.hex), pad: 'x'.repeat(5000) }))
  want.send(JSON.stringify({ deck: DECK, page: 1, pad: 'x'.repeat(5000) }))
  page.send(JSON.stringify(pageWire({ data: 'A'.repeat(2 * 1024 * 1024) })))
  send(want, { deck: 'nope', page: 1 })
  send(page, pageWire({ data: 'not base64' }))
  send(page, null)
  await sleep(150)
  t.is(heard.filter(([kind]) => kind !== 'deck').length, 0, 'wants and pages that are not')
  heard.length = 0
  for (let i = 0; i < 40; i++) send(state, deckWire(idB.hex, { rev: i }))
  await sleep(300)
  t.is(heard.length, 12, 'twelve states in two seconds from one person, the rest dropped')
  t.is(heard[0][1].from, idB.hex)
  heard.length = 0
  for (let i = 1; i <= 40; i++) send(want, { deck: DECK, page: i })
  await sleep(300)
  t.is(heard.length, 24, 'twenty-four wants in five seconds, the rest dropped')
  heard.length = 0
  for (let i = 1; i <= 40; i++) send(page, pageWire({ page: i }))
  await sleep(500)
  t.is(heard.length, 22, 'and as many pages, less the two that were garbage and counted')
  t.is(a.peers, 1, 'the connection is still up')
})

test('should cap the bytes of the pages one person sends', async (t) => {
  const { a, idB, deck, voice, send, prove } = await rogue(t, { deck: true })
  a.callState.joinCall()
  prove()
  send(voice, { call: 0, speaking: false })
  await waitFor(a, 'call', callHas(idB.hex))
  const heard = []
  a.on('deck-page', (item) => heard.push(item))
  a.messages.sendDeckTo(idB.hex, 'want', { deck: DECK, page: 1 }) // pages come only when asked
  const big = jpegBase64(800 * 1024)
  for (let i = 1; i <= 20; i++) send(deck[2], pageWire({ page: i, data: big }))
  await sleep(1500)
  t.ok(
    heard.length > 10 && heard.length < 20,
    'about sixteen megabytes in five seconds: ' + heard.length
  )
})

test('should tell an older app of the presentation without it minding', async (t) => {
  const { a, idB, voice, send, prove } = await rogue(t, { round: true }) // it has no presentation
  a.callState.joinCall()
  prove()
  send(voice, { call: 0, speaking: false })
  await waitFor(a, 'call', callHas(idB.hex))
  t.is(a.messages.sendDeck(deckWire(a.identity.hex)), 1)
  await sleep(150)
  t.is(a.peers, 1, 'the connection is still up')
})

test('should tell a person the room keeps out nothing of the presentation', async (t) => {
  const { a, b, idA, idB } = await inCall(t)
  let asked = 0
  a.deckSource = () => {
    asked++
    return deckWire(idA.hex)
  }
  a.setBanned(new Set([idB.hex]))
  await sleep(100)
  t.is(a.messages.sendDeck(deckWire(idA.hex)), 0, 'no state goes to them')
  t.is(a.messages.sendDeckTo(idB.hex, 'page', pageWire()), 0, 'no page either')
  b.callState.leaveCall()
  await waitFor(a, 'call', (call) => call.size === 0)
  b.callState.joinCall()
  await waitFor(a, 'call', (call) => call.has(idB.hex))
  t.is(asked, 0, 'and none when they come back into the call')
  a.setBanned(new Set())
  await sleep(100)
  t.is(a.messages.sendDeck(deckWire(idA.hex)), 1, 'let back in, they hear it again')
})
