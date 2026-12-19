const b4a = require('b4a')
const c = require('compact-encoding')
const Protomux = require('protomux')
const Presence = require('../../workers/lib/presence')
const { TOPIC, createSwarms, waitFor, newIdentity } = require('./index')

const ROOM = b4a.from(TOPIC, 'hex')
const OTHER_ROOM = b4a.alloc(32, 0xcb)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function createPresence(t, swarm, opts) {
  const presence = new Presence(swarm, opts)
  t.teardown(() => presence.close())
  return presence
}

// Connects two swarms on a topic, the way the room (or the updater) does
async function connect(a, b, topic = ROOM) {
  const connected = Promise.all([waitFor(a, 'connection'), waitFor(b, 'connection')])
  await a.join(topic, { client: true, server: true }).flushed()
  await b.join(topic, { client: true, server: true }).flushed()
  await connected
}

// Both sides open the room and name each other
async function meet(t, opts = {}) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = createPresence(t, swarmA, { identity: idA })
  const b = createPresence(t, swarmB, { identity: idB, ...opts })
  a.open(ROOM)
  b.open(ROOM)
  await connect(swarmA, swarmB)
  return { swarmA, swarmB, idA, idB, a, b }
}

const onlineHas = (key) => (online) => online.has(key)

// An unordered message the way presence frames audio, with any part of it changed
function datagram({
  magic = [0x43, 0x41],
  version = 1,
  kind = 1,
  room = ROOM,
  seq = 9,
  data
} = {}) {
  const header = b4a.alloc(20)
  header[0] = magic[0]
  header[1] = magic[1]
  header[2] = version
  header[3] = kind
  header.set(room.subarray(0, 8), 4)
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength)
  view.setUint32(12, seq)
  view.setUint32(16, 1)
  return data === undefined ? b4a.concat([header, b4a.from('frame')]) : b4a.concat([header, data])
}

const callHas = (key) => (call) => call.has(key)

// Both sides in the call, each seeing the other in it
async function inCall(t, opts) {
  const met = await meet(t, opts)
  const seen = Promise.all([
    waitFor(met.a, 'call', callHas(met.idB.hex)),
    waitFor(met.b, 'call', callHas(met.idA.hex))
  ])
  met.a.callState.joinCall()
  met.b.callState.joinCall()
  await seen
  return met
}

// A peer running a modified Capy: it speaks the channel by hand, every JSON message as raw
// text, so it can send what an honest app never would
async function rogue(t, { round = false, deck = false, breakout = false, poll = false } = {}) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = createPresence(t, swarmA, { identity: idA })
  a.open(ROOM)
  let channel = null
  swarmB.on('connection', (socket) => {
    socket.on('error', () => {})
    const text = [c.string, c.none, c.string, c.none, c.none, c.none, c.string, c.string]
    if (round || deck || breakout || poll) text.push(c.string, c.string, c.string) // erase, keys, round
    if (deck || breakout || poll) text.push(c.string, c.string, c.string) // the presentation's
    if (breakout || poll) text.push(c.string) // the break
    if (poll) text.push(c.string) // the poll
    channel = Protomux.from(socket).createChannel({
      protocol: 'capy/presence',
      id: ROOM,
      messages: text.map((encoding) => ({ encoding }))
    })
    channel.open()
  })
  await connect(swarmA, swarmB)
  await waitFor(a, 'peers', (count) => count === 1)
  const [socket] = swarmB.connections
  const [hello, , voice, , , , canvas, event] = channel.messages
  const roundMessage = channel.messages[10] || null
  const deckMessages = channel.messages.slice(11, 14)
  const breakoutMessage = channel.messages[14] || null
  const pollMessage = channel.messages[15] || null
  const send = (message, value) => message.send(JSON.stringify(value))
  const prove = () =>
    send(hello, { key: idB.hex, proof: b4a.toString(idB.sign(socket.handshakeHash), 'hex') })
  return {
    a,
    idA,
    idB,
    socket,
    hello,
    voice,
    canvas,
    event,
    round: roundMessage,
    deck: deckMessages,
    breakout: breakoutMessage,
    poll: pollMessage,
    send,
    prove
  }
}

module.exports = {
  ROOM,
  OTHER_ROOM,
  sleep,
  createPresence,
  connect,
  meet,
  onlineHas,
  datagram,
  callHas,
  inCall,
  rogue
}
