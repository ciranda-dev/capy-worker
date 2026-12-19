// The presence channel from a modified Capy: a hand-made peer that says anything on
// any message type, floods, and sends datagrams no app would
const test = require('brittle')
const b4a = require('b4a')
const c = require('compact-encoding')
const Protomux = require('protomux')
const Presence = require('../workers/lib/presence')
const { TOPIC, createSwarms, waitFor, newIdentity } = require('./helpers')

const ROOM = b4a.from(TOPIC, 'hex')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const callHas = (key) => (call) => call.has(key)

// A in the room's call; B is the rogue, with a channel that declares 24 message types
async function rogue(t) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = new Presence(swarmA, { identity: idA })
  t.teardown(() => a.close())
  a.open(ROOM)
  let channel = null
  swarmB.on('connection', (socket) => {
    socket.on('error', () => {})
    channel = Protomux.from(socket).createChannel({
      protocol: 'capy/presence',
      id: ROOM,
      messages: Array.from({ length: 24 }, () => ({ encoding: c.raw }))
    })
    channel.open()
  })
  const connected = Promise.all([waitFor(swarmA, 'connection'), waitFor(swarmB, 'connection')])
  await swarmA.join(ROOM, { client: true, server: true }).flushed()
  await swarmB.join(ROOM, { client: true, server: true }).flushed()
  await connected
  await waitFor(a, 'peers', (count) => count === 1)
  const [socket] = swarmB.connections
  const send = (index, value) => channel.messages[index].send(b4a.from(c.encode(c.json, value)))
  send(0, { key: idB.hex, proof: b4a.toString(idB.sign(socket.handshakeHash), 'hex') })
  a.callState.joinCall()
  const named = waitFor(a, 'call', callHas(idB.hex))
  send(2, { call: 0, speaking: false })
  await named
  return { a, idA, idB, socket, channel, send, swarmB }
}

function frame(kind, size, { index = 0, count = 1, room = ROOM } = {}) {
  const head = kind === 2 ? 25 : 20
  const datagram = b4a.alloc(head + size, 7)
  datagram[0] = 0x43
  datagram[1] = 0x41
  datagram[2] = 1
  datagram[3] = kind
  datagram.set(room.subarray(0, 8), 4)
  const view = new DataView(datagram.buffer, datagram.byteOffset, datagram.byteLength)
  view.setUint32(12, 1)
  view.setUint32(16, 1)
  if (kind === 2) {
    view.setUint16(20, index)
    view.setUint16(22, count)
    datagram[24] = 0
  }
  return datagram
}

test('should ignore message types it never declared, and stay up', async (t) => {
  const { a, idB, channel, send } = await rogue(t)
  for (let index = 9; index < 24; index++) channel.messages[index].send(b4a.from('garbage'))
  // and bytes that decode as nothing on the ones it knows (a hello like that would only stop
  // naming B, which says nothing then)
  for (let index = 1; index < 9; index++) channel.messages[index].send(b4a.from([0xff, 0xff]))
  await sleep(300)
  t.is(a.peers, 1, 'the connection is up')
  const reacted = waitFor(a, 'reaction')
  send(7, { kind: 'reaction', emoji: '👍' })
  t.alike(await reacted, { from: idB.hex, emoji: '👍' }, 'and the channel still works')
})

test('should cap keyframe requests from one person', async (t) => {
  const { a, channel } = await rogue(t)
  let asked = 0
  a.on('keyframe', () => asked++)
  for (let i = 0; i < 200; i++) channel.messages[4].send(b4a.alloc(0))
  for (let i = 0; i < 200; i++) channel.messages[5].send(b4a.alloc(0))
  await sleep(500)
  t.is(asked, 8, 'four a second for each track, not 400 frames to encode')
  await sleep(700)
  channel.messages[4].send(b4a.alloc(0))
  await sleep(200)
  t.is(asked, 9, 'heard again a second later')
})

test('should cap the live canvas from one person, by count and by size', async (t) => {
  const { a, send } = await rogue(t)
  let heard = 0
  a.on('canvas', () => heard++)
  const cursor = { boardId: '001760000300000-0b1c2d3e', cursor: { x: 1, y: 1, sel: [] } }
  for (let i = 0; i < 300; i++) send(6, cursor)
  await sleep(500)
  t.is(heard, 100, 'a hundred in two seconds, the rest dropped')

  await sleep(2100)
  heard = 0
  const big = (n) => ({
    boardId: cursor.boardId,
    ops: Array.from({ length: 6 }, (_, i) => ({
      id: 'e' + n + '-' + i,
      data: { pad: 'x'.repeat(16000) },
      at: 1,
      deleted: false
    }))
  })
  for (let n = 0; n < 10; n++) send(6, big(n)) // 96 KB each
  await sleep(1000)
  t.is(heard, 5, 'about 512 KB in two seconds, not a megabyte (14.24)')
})

test('should drop datagrams bigger than an app sends', async (t) => {
  const { a, socket } = await rogue(t)
  const audio = []
  const video = []
  a.on('audio', (f) => audio.push(f))
  a.on('video', (f) => video.push(f))
  socket.trySend(frame(1, 1001)) // over MAX_FRAME
  socket.trySend(frame(2, 1001, { index: 0, count: 1 })) // a fragment over what a sender cuts
  await sleep(300)
  t.is(audio.length, 0)
  t.is(video.length, 0)
  socket.trySend(frame(1, 80))
  socket.trySend(frame(2, 900, { index: 0, count: 1 }))
  await sleep(300)
  t.is(audio.length, 1, 'a frame an app sends is heard')
  t.is(video.length, 1)
})

test('should not take a hello proven on another connection, or for someone else', async (t) => {
  const { a, idB, socket, send } = await rogue(t)
  const idC = await newIdentity()
  // C's hello to someone else, replayed here: it's signed over that connection's handshake
  const replayed = b4a.toString(idC.sign(b4a.alloc(32, 1)), 'hex')
  const unnamed = waitFor(a, 'online', (online) => !online.has(idB.hex))
  send(0, { key: idC.hex, proof: replayed })
  await unnamed
  // B's proof for this connection, but saying it's C
  send(0, { key: idC.hex, proof: b4a.toString(idB.sign(socket.handshakeHash), 'hex') })
  await sleep(300)
  t.absent(a.online.has(idC.hex), 'C is never named')
  t.absent(a.call.has(idC.hex))
  const named = waitFor(a, 'online', (online) => online.has(idB.hex))
  send(0, { key: idB.hex, proof: b4a.toString(idB.sign(socket.handshakeHash), 'hex') })
  await named
  t.pass('B, proven again, is named again')
})
