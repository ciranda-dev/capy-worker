// The live paths from a modified Capy: a hand-made member that floods every message type
// and every datagram, asks and never reads, and says sizes it never sends. Each structure this
// device fills from a peer is pushed far past its cap, and what it holds stays at the cap while
// the connection, the call and the next honest message go on
const test = require('brittle')
const b4a = require('b4a')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const Protomux = require('protomux')
const Presence = require('../workers/lib/presence')
const { Budget, Serial } = require('../workers/lib/budget')
const { TOPIC, createSwarms, waitFor, newIdentity } = require('./helpers')

const { jsonUpTo, budgeted, DROPPED, MEDIA_IN, BACKLOG } = Presence.inbound
const { encodeAudio, encodeVideo, decode } = Presence.datagrams
const ROOM = b4a.from(TOPIC, 'hex')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const callHas = (key) => (call) => call.has(key)

// A in the room's call (with the room's key to prove, `keySecret`, as every app has); B is the
// rogue, with a raw channel on every message type
async function rogue(t, { keySecret = null } = {}) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = new Presence(swarmA, { identity: idA, keySecret })
  t.teardown(() => a.close())
  a.open(ROOM)
  let channel = null
  swarmB.on('connection', (socket) => {
    socket.on('error', () => {})
    channel = Protomux.from(socket).createChannel({
      protocol: 'capy/presence',
      id: ROOM,
      messages: Array.from({ length: 16 }, () => ({ encoding: c.raw }))
    })
    channel.open()
  })
  const connected = Promise.all([waitFor(swarmA, 'connection'), waitFor(swarmB, 'connection')])
  await swarmA.join(ROOM, { client: true, server: true }).flushed()
  await swarmB.join(ROOM, { client: true, server: true }).flushed()
  await connected
  await waitFor(a, 'peers', (count) => count === 1)
  const [socket] = swarmB.connections
  const [socketA] = swarmA.connections
  const send = (index, value) => channel.messages[index].send(b4a.from(c.encode(c.json, value)))
  const hello = () =>
    send(0, { key: idB.hex, proof: b4a.toString(idB.sign(socket.handshakeHash), 'hex') })
  // B's proof that it has the room's key, as presence-proofs.js makes it for its side of the
  // connection
  const side = b4a.from([socket.isInitiator ? 1 : 0])
  const cap = (secret) =>
    b4a.toString(
      crypto.hash([b4a.from('capy/keys-cap'), secret, socket.handshakeHash, side]),
      'hex'
    )
  a.callState.joinCall()
  return { a, idA, idB, socket, socketA, channel, send, hello, cap }
}

async function inCall(t, opts) {
  const peer = await rogue(t, opts)
  peer.hello()
  const named = waitFor(peer.a, 'call', callHas(peer.idB.hex))
  peer.send(2, { call: 0, speaking: false })
  await named
  return peer
}

test('should name nobody who only knows the room’s topic, in a room with a key to prove', async (t) => {
  const keySecret = crypto.randomBytes(32)
  const { a, idB, socket, socketA, send, hello, cap } = await rogue(t, { keySecret })
  const heard = []
  a.on('audio', (frame) => heard.push(frame))
  hello()
  send(2, { call: 0, speaking: false })
  await sleep(300)
  t.absent(a.online.has(idB.hex), 'a stranger with a valid hello is not named')
  t.absent(a.call.has(idB.hex), 'nor in the call')
  a.streams._onaudio(socketA, 1, 1, b4a.alloc(80))
  t.is(heard.length, 0, 'and its voice goes nowhere')
  t.is(a.streams.sendAudio(b4a.alloc(80), { seq: 1, at: 1 }), 0, 'nor does the call go to it')

  // a wrong proof of the key changes nothing
  send(9, { cap: 'ab'.repeat(32) })
  await sleep(200)
  t.absent(a.call.has(idB.hex))

  const named = waitFor(a, 'call', callHas(idB.hex))
  send(9, { cap: cap(keySecret) })
  await named
  t.ok(a.online.has(idB.hex), 'a member, once it proved the room’s key')
  a.streams._onaudio(socketA, 2, 1, b4a.alloc(80))
  t.is(heard.length, 1, 'and heard')
  t.ok(socket)
})

test('should take at most a budget of audio frames from one connection', async (t) => {
  const { a, socketA } = await inCall(t)
  let heard = 0
  a.on('audio', () => heard++)
  for (let seq = 0; seq < 5000; seq++) a.streams._onaudio(socketA, seq, seq, b4a.alloc(80))
  t.is(heard, MEDIA_IN.audio.count, 'a second’s worth of a flood of 5000')
  await sleep(1050)
  a.streams._onaudio(socketA, 9999, 1, b4a.alloc(80))
  t.is(heard, MEDIA_IN.audio.count + 1, 'heard again a second later')
})

test('should take every frame of a camera at 30 frames a second, as they come', (t) => {
  // The budget of whole frames is counted in fixed windows: a camera at 30 a second, each frame
  // late by up to 40 ms on the way, over ten minutes. At 60 frames in 2 s about 17 a minute were
  // refused, each a gap the window waits out until the sender's next keyframe
  let seed = 11
  const random = () => {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }
  const times = []
  for (let n = 0; n < 30 * 600; n++) times.push(1000 + (n * 1000) / 30 + random() * 40)
  times.sort((a, b) => a - b)
  const budget = new Budget(MEDIA_IN.frames)
  let refused = 0
  for (const at of times) if (!budget.take(20000, at)) refused++
  t.is(refused, 0, 'none refused')
  t.ok(MEDIA_IN.frames.count < 2 * 60, 'still far under a flood: 40 frames a second at most')
})

test('should put together at most a budget of video, by datagrams, frames and bytes', async (t) => {
  const { a, socketA } = await inCall(t)
  const frames = []
  a.on('video', (frame) => frames.push(frame))
  const fragment = (seq, { index = 0, count = 1, size = 900, track = 'camera' } = {}) => ({
    seq,
    at: 1,
    index,
    count,
    key: true,
    track,
    fragment: b4a.alloc(size, 1),
    packet: null
  })
  // Single-datagram frames, faster than any camera: 80 frames in two seconds per track
  for (let seq = 1; seq <= 500; seq++) a.streams._onvideo(socketA, fragment(seq))
  t.is(frames.length, MEDIA_IN.frames.count, 'frames past the budget go no further')
  await sleep(1050) // frames begun are counted too, both tracks together, per second
  for (let seq = 1; seq <= 100; seq++) {
    a.streams._onvideo(socketA, fragment(seq, { track: 'screen' }))
  }
  t.is(frames.length, MEDIA_IN.frames.count * 2, 'each track its own')

  // Datagrams past the budget are dropped before they are put together
  await sleep(2050)
  frames.length = 0
  let partials = 0
  for (let n = 0; n < 20000; n++) {
    a.streams._onvideo(socketA, fragment(1000 + n, { count: 2 })) // half of a frame, never whole
  }
  const held = a._frames.get([...a.channels][0])
  for (const track of held.values()) partials += track.partial.size
  t.ok(partials <= 4 * 2, 'at most four frames being put together per track: ' + partials)
  t.ok(
    [...held.values()].every((track) =>
      [...track.partial.values()].every((f) => f.parts.size <= 1)
    ),
    'and nothing made at the size a peer says: only the pieces that came'
  )
  t.is(frames.length, 0)
  a.streams._onvideo(socketA, fragment(50000, { index: 1, count: 2 }))
  t.is(frames.length, 0, 'past the datagrams’ budget, even the fragment that makes it whole')

  // Frames whose bytes are past the budget: the biggest an app sends, again and again
  await sleep(1050)
  const big = Math.ceil((1024 * 1024) / 995) // a frame of MAX_VIDEO
  let whole = 0
  a.on('video', () => whole++)
  for (let seq = 60000; seq < 60012; seq++) {
    for (let index = 0; index < big; index++) {
      a.streams._onvideo(socketA, fragment(seq, { index, count: big, size: 995 }))
    }
  }
  t.ok(whole <= 4, 'about four megabytes of frames in two seconds: ' + whole)
  t.ok(whole >= 3)
})

test('should count every message of message keys, the proofs that cost a signature too', async (t) => {
  const keySecret = crypto.randomBytes(32)
  const { a, idB, send, hello, cap } = await rogue(t, { keySecret })
  hello()
  const named = waitFor(a, 'online', (online) => online.has(idB.hex))
  send(9, { cap: cap(keySecret) })
  await named
  let wants = 0
  a.on('keys-want', () => wants++)
  // A flood of proofs of who it is that never prove anything: each would cost a signature check
  for (let i = 0; i < 500; i++) send(9, { key: idB.hex, proof: 'ab'.repeat(64) })
  await sleep(300)
  send(9, { want: ['0'.repeat(64)] })
  await sleep(200)
  t.is(wants, 0, 'the budget of the window is spent: nothing more is looked at')
  t.ok(a._keyTimes.get([...a.channels][0]).length <= 64, 'at most 64 in ten seconds')
  t.is(a.peers, 1, 'the connection is up')
})

test('should never let a listener’s error reach Protomux, and keep the channel', async (t) => {
  const { a, idB, send } = await inCall(t)
  const warnings = []
  a.on('warning', (err) => warnings.push(err))
  let once = true
  a.on('reaction', () => {
    if (once) {
      once = false
      throw new TypeError('a bug in a listener')
    }
  })
  send(7, { kind: 'reaction', emoji: '👍' })
  await waitFor(a, 'warning')
  t.is(warnings[0].message, 'a bug in a listener', 'said as a warning')
  const again = waitFor(a, 'reaction')
  send(7, { kind: 'reaction', emoji: '👍' })
  t.is((await again).from, idB.hex, 'and the next one is heard')
  t.is(a.peers, 1)
})

test('should take no page it never asked for', async (t) => {
  const { a, socketA } = await inCall(t)
  t.ok(socketA)
  const pages = []
  a.on('deck-page', (page) => pages.push(page))
  const [channel] = a.channels
  t.is(a._askedAt.has(channel), false, 'nothing asked')
  t.is(pages.length, 0)
})

test('should hold no more than BACKLOG of large messages for a connection that never reads', (t) => {
  const presence = new Presence({ on() {}, connections: new Set() })
  let sent = 0
  const channel = { drained: false, messages: [] }
  channel.messages[6] = {
    send() {
      sent++
      return false // the stream says: wait for a drain
    }
  }
  const MB = 1024 * 1024
  let went = 0
  for (let i = 0; i < 100; i++) if (presence.messages._sendLarge(channel, 6, {}, MB)) went++
  t.is(went, BACKLOG / MB, 'four megabytes, then nothing until it reads')
  t.is(sent, went)
  t.is(presence._backlog.get(channel), BACKLOG)
  channel.drained = true // it read: Protomux's drained
  channel.messages[6].send = () => true
  t.ok(presence.messages._sendLarge(channel, 6, {}, MB), 'sent again once it drained')
  t.absent(presence._backlog.has(channel), 'and nothing held')
})

test('should skip a message past its budget unread, and never make a string of a size a peer says', (t) => {
  const budget = new Budget({ count: 2, bytes: 100, window: 1000 })
  const json = budgeted(
    jsonUpTo(10),
    () => budget,
    () => true
  )
  const encode = (value) => {
    const buffer = c.encode(c.json, value)
    return { buffer, start: 0, end: buffer.byteLength }
  }
  t.alike(json.decode(encode({ a: 1 })), { a: 1 })
  const state = encode({ b: 2 })
  t.alike(json.decode(state), { b: 2 })
  const third = encode({ c: 3 })
  t.is(json.decode(third), DROPPED, 'past its count')
  t.is(third.start, third.end, 'and read past, unread')

  // A string that says it is a gigabyte, in a message of a few bytes
  const lying = { buffer: b4a.from([0xfe, 0x00, 0x00, 0x00, 0x40, 0x7b]), start: 0, end: 6 }
  t.is(jsonUpTo(10).decode(lying), undefined, 'over the cap: nothing made of it')
  t.is(jsonUpTo(10).decode({ buffer: b4a.alloc(0), start: 0, end: 0 }), undefined, 'empty')
  const far = { buffer: b4a.from([0x05, 0x7b]), start: 0, end: 2 }
  t.is(jsonUpTo(10).decode(far), undefined, 'a length past its end')

  const one = new Budget({ count: 1, window: 1000 })
  const closed = budgeted(
    c.none,
    () => one,
    () => false
  )
  t.is(closed.decode({ buffer: b4a.alloc(0), start: 0, end: 0 }), DROPPED, 'not taken now')
  const other = new Budget({ count: 1, window: 1000 })
  const none = budgeted(
    c.none,
    () => other,
    () => true
  )
  t.is(none.decode({ buffer: b4a.alloc(0), start: 0, end: 0 }), null)
  t.is(none.decode({ buffer: b4a.alloc(0), start: 0, end: 0 }), DROPPED)
})

test('should keep the layouts of the datagrams as they were (1.0.7 to 1.0.9)', (t) => {
  const audio = decode(encodeAudio(ROOM, 7, 9, b4a.alloc(20, 3)))
  t.is(audio.kind, 'audio')
  t.is(audio.seq, 7)
  const [video] = encodeVideo(ROOM, 1, 2, 1, b4a.alloc(10, 1), 5)
  t.is(decode(video).packet, 5)
})

test('a budget: a count and bytes per window, in fixed windows', (t) => {
  const budget = new Budget({ count: 3, bytes: 10, window: 100 })
  t.ok(budget.take(4, 0))
  t.ok(budget.take(4, 10))
  t.absent(budget.take(4, 20), 'past the bytes')
  t.ok(budget.take(2, 30))
  t.absent(budget.take(0, 40), 'past the count')
  t.ok(budget.take(10, 100), 'a new window')
  t.ok(new Budget({ window: 10 }).take(), 'no limits but the window')
})

test('a serial: one at a time per peer, a few waiting, the rest dropped', async (t) => {
  const serial = new Serial(2)
  const order = []
  let release
  const gate = new Promise((resolve) => (release = resolve))
  t.ok(serial.run(() => gate.then(() => order.push(1))))
  t.ok(serial.run(() => order.push(2)))
  t.absent(
    serial.run(() => order.push(3)),
    'past what may wait'
  )
  release()
  await sleep(10)
  t.alike(order, [1, 2], 'in order')
  t.ok(
    serial.run(() => {
      throw new Error('a lookup that fails')
    }),
    'one that throws'
  )
  await sleep(10)
  t.is(serial.pending, 0, 'lets the next one run')
  t.ok(
    new Serial().run(() => {}),
    'four by default'
  )
})

test('should take no page whose JPEG says it is bigger than a presenter renders', (t) => {
  const { jpegSize, pageOf, MAX_AREA } = require('../workers/lib/deck')
  const frame = (width, height, marker = 0xc0) =>
    b4a.from([0xff, marker, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255])
  const jpeg = (...parts) => b4a.concat([b4a.from([0xff, 0xd8]), ...parts])
  const table = b4a.from([0xff, 0xc4, 0x00, 0x04, 0x00, 0x00]) // a Huffman table, skipped
  t.alike(jpegSize(jpeg(frame(1920, 1080))), { width: 1920, height: 1080 })
  t.alike(jpegSize(jpeg(table, b4a.from([0xff]), frame(800, 600, 0xc2))), {
    width: 800,
    height: 600
  })
  t.is(jpegSize(jpeg(b4a.from([0xff, 0xda, 0x00, 0x02]))), null, 'the scan before a frame')
  t.is(jpegSize(jpeg(b4a.from([0xff, 0xd9, 0x00, 0x02]))), null, 'the end before a frame')
  t.is(jpegSize(jpeg(b4a.from([0x00, 0x00, 0x00, 0x00]))), null, 'not a marker')
  t.is(jpegSize(jpeg(b4a.from([0xff, 0xe0, 0x00, 0x01]))), null, 'a length that is none')
  t.is(jpegSize(jpeg(frame(10, 10).subarray(0, 6))), null, 'cut short')
  t.is(jpegSize(jpeg(frame(0, 10))), null, 'no width')
  t.is(jpegSize(jpeg(b4a.from([0xff, 0xe0, 0x00, 0x10]))), null, 'a segment past its end')

  const message = (bytes) => ({
    deck: 'a'.repeat(32),
    page: 1,
    width: 100,
    height: 100,
    data: b4a.toString(b4a.concat([bytes, b4a.alloc((3 - (bytes.length % 3)) % 3)]), 'base64')
  })
  t.ok(pageOf(message(jpeg(frame(1920, 1080)))), 'a page as an app renders it')
  t.is(pageOf(message(jpeg(frame(65535, 65535)))), null, 'a decompression bomb')
  t.is(pageOf(message(jpeg(frame(8193, 10)))), null, 'past a side')
  t.is(pageOf(message(jpeg(frame(8000, 8000)))), null, 'within the sides, past the area')
  t.is(pageOf(message(jpeg(table))), null, 'no frame at all')
  t.ok(MAX_AREA >= 1920 * 1920)
})

test('should answer a channel opened again and again only a few times', async (t) => {
  const { a, socket } = await rogue(t)
  let answered = 0
  const open = a._openChannel.bind(a)
  a._openChannel = (s) => {
    answered++
    open(s)
  }
  const mux = Protomux.from(socket)
  for (let i = 0; i < 40; i++) {
    for (const channel of mux) channel.close()
    const channel = mux.createChannel({
      protocol: 'capy/presence',
      id: ROOM,
      unique: false,
      messages: Array.from({ length: 16 }, () => ({ encoding: c.raw }))
    })
    channel.open()
    await sleep(5)
  }
  await sleep(300)
  t.ok(answered <= 8, 'eight in ten seconds, not forty signed hellos: ' + answered)
  t.ok(answered > 0)
})

test('should drop what a handler gets while it couldn’t take it, whatever got past the decoder', (t) => {
  const presence = new Presence({ on() {}, connections: new Set() })
  const heard = []
  for (const name of ['round', 'deck', 'deck-want', 'deck-page', 'breakout', 'poll', 'canvas']) {
    presence.on(name, () => heard.push(name))
  }
  const channel = {}
  presence.messages._onround({}, channel)
  presence.messages._ondeck({}, channel)
  presence.messages._ondeckwant({}, channel)
  presence.messages._ondeckpage({ size: 1, value: {} }, channel)
  presence.messages._onbreakout({}, channel)
  presence.messages._onpoll({}, channel)
  presence.messages._oncanvas({ size: 1, value: {} }, channel)
  t.alike(heard, [], 'out of the call, nothing')
})

test('should read no key message before a secure room’s secret, nor name an identity past its channels', async (t) => {
  const idB = await newIdentity()
  const presence = new Presence(
    { on() {}, connections: new Set() },
    { secret: b4a.alloc(32, 1), keySecret: b4a.alloc(32, 2), perIdentity: 1, identifyFor: 0 }
  )
  const emitted = []
  for (const name of ['keys-peer', 'member', 'keys-want', 'keys']) {
    presence.on(name, () => emitted.push(name))
  }
  const socket = { handshakeHash: b4a.alloc(32, 3), isInitiator: true }
  let closed = 0
  const channel = {
    userData: socket,
    close: () => closed++,
    messages: Array.from({ length: 16 }, () => ({ send: () => true }))
  }
  // A secure room: a channel that hasn't proved the room's secret is read nothing of
  presence._keyed.add(channel)
  presence.keys._onkeys({ want: ['m'] }, channel)
  t.alike(emitted, [], 'nothing from a channel that proved no secret')
  // It proved it, and who it is, but that identity has its one channel here already
  presence._trusted.add(channel)
  const first = { close: () => t.fail('the first stays') }
  presence._identified.set(first, idB.hex)
  t.ok(presence.budgets._claim(first))
  const proof = b4a.toString(idB.sign(socket.handshakeHash), 'hex')
  presence.keys._onkeys({ key: idB.hex, proof }, channel)
  t.is(closed, 1, 'one channel too many: closed')
  t.alike(emitted, [], 'and not named a member')
})

test('should send no page nor keys to a connection that holds too much unread', (t) => {
  const presence = new Presence({ on() {}, connections: new Set() })
  const key = 'b'.repeat(64)
  const sent = []
  const channel = {
    drained: false,
    messages: Array.from({ length: 16 }, (_, index) => ({
      send: () => {
        sent.push(index)
        return false
      }
    }))
  }
  presence.channels.add(channel)
  presence._who.set(channel, key)
  presence._voice.set(channel, { since: 0 })
  presence._seated.add(key) // seated in the call
  presence._keyed.add(channel)
  presence._callSince = Date.now()
  presence._backlog.set(channel, BACKLOG)
  t.is(presence.messages.sendDeckTo(key, 'page', { deck: 'x', page: 1 }), 0, 'no page')
  t.is(presence.keys.sendKeys([{ id: 'm', secret: b4a.alloc(32) }], channel), 1, 'the keys wait')
  t.alike(sent, [], 'nothing written')
  presence._backlog.delete(channel)
  t.is(presence.messages.sendDeckTo(key, 'page', { deck: 'x', page: 1 }), 1, 'once it read')
  t.is(presence._backlog.get(channel), 0, 'a page without data weighs nothing')
})

test('should keep a fixed number of someone else’s talking times, however fast they toggle', (t) => {
  const { Tally, MAX_INTERVALS } = require('../workers/lib/talk')
  const tally = new Tally()
  let ms = 0
  for (let i = 0; i < MAX_INTERVALS + 500; i++) {
    tally.speaking('them', true, ms++)
    tally.speaking('them', false, ms++)
  }
  const [intervals] = tally.all(ms).values()
  t.ok(intervals.length <= MAX_INTERVALS + 1, 'bounded: ' + intervals.length)
  t.is(intervals[0][0], 0, 'the span they cover stays')
  tally.speaking('me', true, 0)
  tally.take('me', 1)
  tally.speaking('me', false, 2)
  t.is(tally.take('me', 3).length, 1, 'this device’s own person is as before')
})

// One identity on N connections to A: each of B's swarms has a key pair of its own, as
// a modified app with many would, and every one proves the room's key and the same identity
async function crowd(t, n, opts = {}) {
  const keySecret = crypto.randomBytes(32)
  const swarms = await createSwarms(t, n + 1)
  const swarmA = swarms.shift()
  const idA = await newIdentity()
  const idB = await newIdentity()
  const a = new Presence(swarmA, { identity: idA, keySecret, ...opts })
  t.teardown(() => a.close())
  a.open(ROOM)
  await swarmA.join(ROOM, { client: false, server: true }).flushed()
  const peers = []
  for (const swarm of swarms) {
    swarm.on('connection', (socket) => {
      socket.on('error', () => {})
      if (!b4a.equals(socket.remotePublicKey, swarmA.keyPair.publicKey)) return
      const channel = Protomux.from(socket).createChannel({
        protocol: 'capy/presence',
        id: ROOM,
        messages: Array.from({ length: 16 }, () => ({ encoding: c.raw }))
      })
      channel.open()
      peers.push({ socket, channel })
    })
    await swarm.join(ROOM, { client: true, server: false }).flushed()
  }
  await waitFor(a, 'peers', (count) => count >= n)
  const send = ({ channel }, index, value) =>
    channel.messages[index].send(b4a.from(c.encode(c.json, value)))
  const prove = (peer, { identify = true } = {}) => {
    const { socket } = peer
    const side = b4a.from([socket.isInitiator ? 1 : 0])
    const cap = crypto.hash([b4a.from('capy/keys-cap'), keySecret, socket.handshakeHash, side])
    send(peer, 9, { cap: b4a.toString(cap, 'hex') })
    if (!identify) return
    const proof = b4a.toString(idB.sign(socket.handshakeHash), 'hex')
    send(peer, 0, { key: idB.hex, proof })
  }
  return { a, idB, peers, send, prove }
}

test('should serve one identity on at most PER_IDENTITY channels, and share its budgets', async (t) => {
  const { a, idB, peers, send, prove } = await crowd(t, 5, { perIdentity: 2 })
  a.callState.joinCall()
  for (const peer of peers) prove(peer)
  await sleep(500)
  t.is(a._byIdentity.get(idB.hex).size, 2, 'two channels of that identity, as many as allowed')
  t.is(a.peers, 2, 'the other three were closed')
  for (const peer of peers) send(peer, 2, { call: 0, speaking: false })
  await waitFor(a, 'call', (call) => call.has(idB.hex))
  // The audio budget is the identity's, whichever of its connections it comes on
  let heard = 0
  a.on('audio', () => heard++)
  for (const socket of a.swarm.connections) {
    for (let seq = 0; seq < 1000; seq++) a.streams._onaudio(socket, seq, seq, b4a.alloc(80))
  }
  t.is(heard, MEDIA_IN.audio.count, 'one budget for the person, not one per connection')
  // and so are the messages' budgets
  const [one, two] = [...a.channels]
  t.is(a.budgets._inboundOf(one, null), a.budgets._inboundOf(two, null), 'the same budgets on both')
})

test('should close a channel that proves the room’s key but never who it is', async (t) => {
  const { a, peers, prove } = await crowd(t, 1, { identifyFor: 400 })
  prove(peers[0], { identify: false })
  await sleep(200)
  t.is(a.peers, 1, 'it has a while to say')
  const [channel] = a.channels
  t.is(a.budgets._inboundOf(channel, 'anonymous'), 'anonymous', 'with budgets of its own meanwhile')
  await waitFor(a, 'peers', (count) => count === 0)
  t.pass('then it is closed')
})

test('should keep a channel that says who it is in time', async (t) => {
  const { a, idB, peers, prove } = await crowd(t, 1, { identifyFor: 400 })
  prove(peers[0])
  await sleep(700)
  t.is(a.peers, 1, 'still here')
  t.ok(a._byIdentity.get(idB.hex).has([...a.channels][0]))
})

test('should take the smallest budgets from a channel that proved nobody', (t) => {
  const { inboundBudgets, INBOUND, ANONYMOUS } = Presence.inbound
  const small = inboundBudgets(ANONYMOUS)
  t.is(small[6].count, Math.floor(INBOUND[6][0] / ANONYMOUS))
  t.is(small[1].bytes, Infinity, 'a message with no body has no byte budget')
  t.ok(
    inboundBudgets(1000).every((budget) => budget.count >= 1),
    'never none'
  )
})

test('should count a channel under the identity it proves last, and forget one nobody is left of', (t) => {
  const presence = new Presence(
    { on() {}, connections: new Set() },
    { keySecret: b4a.alloc(32), perIdentity: 1, identifyFor: 0 }
  )
  let closed = 0
  const channel = () => ({ close: () => closed++ })
  const one = channel()
  presence._proven.set(one, 'k1')
  t.ok(presence.budgets._claim(one))
  presence.budgets._inboundOf(one, null)
  t.ok(presence._shared.has('k1'), 'k1 spends budgets of its own')
  presence._proven.set(one, 'k2') // a hello that proves someone else on the same channel
  t.ok(presence.budgets._claim(one))
  t.alike([...presence._byIdentity.keys()], ['k2'], 'counted under the one it proved last')
  t.absent(presence._shared.has('k1'), 'and what k1 spent is gone with it')
  const two = channel()
  presence._identified.set(two, 'k2')
  t.absent(presence.budgets._claim(two), 'one channel of k2 at most here')
  t.is(closed, 1, 'the next is closed')
  presence.budgets._unclaim(one)
  t.is(presence._byIdentity.size, 0, 'nobody left')
  t.ok(presence.budgets._claim(channel()), 'a channel that proved nobody stays as it is')
  presence.budgets._awaitIdentity(one)
  t.is(presence._identifyTimers.size, 0, 'no window to identify when it is off')
  t.is(new Presence({ on() {}, connections: new Set() }, { perIdentity: 0 }).perIdentity, 1)
})

test('should pool every identity the room never admitted: one member minting 20 gets the pool', (t) => {
  const { POOL, POOL_CHANNELS } = Presence.inbound
  const presence = new Presence({ on() {}, connections: new Set() }, { perIdentity: 2 })
  presence.budgets.setAdmitted(new Set(['admitted']))
  presence._callSince = Date.now()
  let closed = 0
  let heard = 0
  presence.on('audio', () => heard++)
  const join = (key) => {
    const socket = {}
    const channel = { userData: socket, close: () => closed++ }
    presence.channels.add(channel)
    presence._bySocket.set(socket, channel)
    presence._proven.set(channel, key)
    const kept = presence.budgets._claim(channel)
    if (kept) {
      presence._who.set(channel, key)
      presence._voice.set(channel, { since: 0 })
      presence._seated.add(key) // the seats aren't what this tests: everyone has one
    } else {
      presence.channels.delete(channel) // closed: Protomux's onclose takes it out
    }
    return { socket, channel, kept }
  }
  const minted = Array.from({ length: 20 }, (_, i) => join('minted-' + i))
  t.is(minted.filter((m) => m.kept).length, POOL_CHANNELS, 'the pool holds its channels, no more')
  t.is(closed, 20 - POOL_CHANNELS, 'the rest are closed')
  const kept = minted.filter((m) => m.kept)
  t.ok(
    kept.every(
      (m) =>
        presence.budgets._inboundOf(m.channel, null) ===
        presence.budgets._inboundOf(kept[0].channel, null)
    ),
    'one set of message budgets for all of them'
  )
  for (const { socket } of kept) {
    for (let seq = 0; seq < 1000; seq++) presence.streams._onaudio(socket, seq, seq, b4a.alloc(80))
  }
  t.is(heard, MEDIA_IN.audio.count * POOL, 'twenty identities hear as one pool, not twenty people')

  const real = join('admitted')
  t.ok(real.kept)
  t.not(
    presence.budgets._inboundOf(real.channel, null),
    presence.budgets._inboundOf(kept[0].channel, null)
  )
  heard = 0
  for (let seq = 0; seq < 1000; seq++) {
    presence.streams._onaudio(real.socket, seq, seq, b4a.alloc(80))
  }
  t.is(
    heard,
    MEDIA_IN.audio.count,
    'an admitted member keeps budgets of its own, whatever the pool spent'
  )

  // Admitted later (its writer's claim replicated): it leaves the pool
  presence.budgets.setAdmitted(new Set(['admitted', 'minted-0']))
  t.ok(presence._byIdentity.get('minted-0').has(kept[0].channel), 'in a set of its own now')
  t.is(presence._byIdentity.get('*').size, POOL_CHANNELS - 1)
})

test('should keep eight people of a room from before 9.9 within the pool in a call', (t) => {
  const { POOL } = Presence.inbound
  const presence = new Presence({ on() {}, connections: new Set() })
  presence.budgets.setAdmitted(new Set()) // nobody's writer carries an identity
  presence._callSince = Date.now()
  let heard = 0
  presence.on('audio', () => heard++)
  const sockets = []
  for (let i = 0; i < POOL; i++) {
    const socket = {}
    const channel = { userData: socket, close: () => t.fail('nobody is closed') }
    presence.channels.add(channel)
    presence._bySocket.set(socket, channel)
    presence._proven.set(channel, 'old-' + i)
    t.ok(presence.budgets._claim(channel))
    presence._who.set(channel, 'old-' + i)
    presence._voice.set(channel, { since: 0 })
    presence._seated.add('old-' + i) // seated in the call
    sockets.push(socket)
  }
  // A second of everyone talking at once: 50 Opus frames each, as an app sends
  for (let frame = 0; frame < 50; frame++) {
    for (const socket of sockets) presence.streams._onaudio(socket, frame, frame, b4a.alloc(80))
  }
  t.is(heard, POOL * 50, 'every frame of all eight is heard')
})
