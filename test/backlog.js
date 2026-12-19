// A connection whose other side reads nothing of what this device sends (with
// documented APIs only). Real SecretStream pairs with Protomux on them, joined in memory through
// a gate that stands for the other side reading what this side sends (open) or not (shut), and
// a real Hyperswarm pair for an honest peer that sends 50 MB while it reads normally
const test = require('brittle')
const b4a = require('b4a')
const c = require('compact-encoding')
const SecretStream = require('@hyperswarm/secret-stream')
const { Duplex } = require('streamx')
const Protomux = require('protomux')
const { watchBacklog, MAX_IN, MAX_WAIT, EVERY } = require('../workers/lib/backlog')
const { TOPIC, createSwarms } = require('./helpers')

const KB = 1024
const MB = 1024 * KB
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

// A swarm as watchBacklog sees one: its connections, and the 'connection' event
function fakeSwarm(connections = []) {
  const listeners = new Set()
  return {
    connections: new Set(connections),
    on: (name, fn) => listeners.add(fn),
    removeListener: (name, fn) => listeners.delete(fn),
    listeners
  }
}

// A's side and B's, each a SecretStream with a mux and one channel of raw messages, over a pair
// of raw streams in memory. What A sends B waits at the gate while it is shut: B reads nothing of
// it, and A's side backs up, as a peer that reads nothing makes it on a real connection
async function pair(t) {
  let open = true
  let held = []
  let rawA = null
  let rawB = null
  rawA = new Duplex({
    write(data, cb) {
      if (open) {
        rawB.push(data)
        cb(null)
      } else held.push(() => (rawB.push(data), cb(null)))
    }
  })
  rawB = new Duplex({
    write(data, cb) {
      rawA.push(data)
      cb(null)
    }
  })
  const a = new SecretStream(true, rawA)
  const b = new SecretStream(false, rawB)
  a.on('error', () => {})
  b.on('error', () => {})
  t.teardown(() => {
    a.destroy()
    b.destroy()
  })
  const side = (stream) => {
    const mux = Protomux.from(stream)
    const channel = mux.createChannel({ protocol: 'capy/test', messages: [{ encoding: c.raw }] })
    channel.open()
    return { stream, mux, send: (data) => channel.messages[0].send(data) }
  }
  const sides = { a: side(a), b: side(b) }
  await Promise.all([a.opened, b.opened])
  await tick()
  return {
    ...sides,
    shut() {
      open = false
    },
    open() {
      open = true
      const waiting = held
      held = []
      for (const go of waiting) go()
    }
  }
}

// A sends until its side stays undrained: what it wrote fills every buffer on the way and waits
// for B, who reads nothing of it
async function backUp(link) {
  link.shut()
  for (let still = 0; still < 5; still++) {
    if (!link.a.mux.drained) {
      await tick()
      continue
    }
    still = -1
    link.a.send(b4a.alloc(64 * KB))
    await tick()
  }
}

async function until(check) {
  for (let i = 0; i < 300 && !check(); i++) await tick()
}

test('should close a connection that sends more than its share while it reads nothing', async (t) => {
  const link = await pair(t)
  const swarm = fakeSwarm([link.a.stream])
  const closed = []
  const watch = watchBacklog(swarm, {
    maxIn: MB,
    every: 60000,
    onclose: (socket, info) => closed.push(info)
  })
  t.teardown(() => watch.stop())
  watch.check()
  t.is(watch.watched.size, 1, 'watched once its mux is on it')

  link.b.send(b4a.alloc(800 * KB)) // while A's side is drained: nothing counts
  await tick()
  await backUp(link)
  for (let i = 0; i < 5; i++) link.b.send(b4a.alloc(400 * KB))
  await until(() => closed.length > 0)
  t.is(closed.length, 1, 'closed past the bytes it may send')
  t.ok(closed[0].received > MB, `after ${closed[0].received} bytes`)
  t.ok(link.a.stream.destroyed, 'the connection goes')
  t.is(watch.watched.size, 0, 'and is watched no more')
})

test('should forget what came once the connection drains', async (t) => {
  const link = await pair(t)
  const swarm = fakeSwarm([link.a.stream])
  const closed = []
  const watch = watchBacklog(swarm, {
    maxIn: MB,
    every: 60000,
    onclose: (socket, info) => closed.push(info)
  })
  t.teardown(() => watch.stop())
  watch.check()
  await backUp(link)
  link.b.send(b4a.alloc(700 * KB))
  await tick()
  link.open() // B reads again: A's side drains
  while (!link.a.mux.drained) await tick()
  await backUp(link)
  link.b.send(b4a.alloc(700 * KB))
  await tick()
  t.is(closed.length, 0, 'two bursts with a drain between: each its own')
  t.absent(link.a.stream.destroyed)
})

test('should close a connection that stays undrained past the wait, not counting sleep', async (t) => {
  const link = await pair(t)
  const swarm = fakeSwarm([link.a.stream])
  let clock = 0
  const watch = watchBacklog(swarm, { maxWait: 5000, every: 1000, now: () => clock })
  t.teardown(() => watch.stop())
  watch.check()
  await backUp(link)
  watch.check() // the first look that sees it undrained: nothing waited yet
  clock = 1000
  watch.check()
  clock = 100000 // the computer slept: two looks' worth at most
  watch.check()
  t.is(watch.watched.get(link.a.stream).waited, 3000)
  t.absent(link.a.stream.destroyed, 'not yet')
  clock = 101000
  watch.check()
  clock = 102000
  watch.check()
  clock = 103000
  watch.check()
  t.is(watch.watched.size, 0, 'closed after the wait’s worth of looks with no drain')
  await tick()
  t.ok(link.a.stream.destroyed, 'the connection goes')
})

test('should watch only connections with a mux, and let go of what closes', async (t) => {
  const link = await pair(t)
  const bare = new SecretStream(true) // no mux on it: not watched, and none is made
  bare.on('error', () => {})
  const gone = new SecretStream(true)
  gone.on('error', () => {})
  Protomux.from(gone)
  gone.destroy()
  await tick()
  const swarm = fakeSwarm([link.a.stream, bare, gone])
  const watch = watchBacklog(swarm, { every: 60000 })
  watch.check()
  t.is(watch.watched.size, 1, 'only the open one with a mux')
  t.is(bare.userData, null, 'no mux made where there was none')
  watch.check()
  t.is(watch.watched.size, 1, 'once')

  // a connection that comes is watched once its own handlers put a mux on it
  const later = await pair(t)
  for (const fn of swarm.listeners) fn(later.a.stream)
  await tick()
  t.is(watch.watched.size, 2)
  later.a.stream.destroy()
  await tick()
  t.is(watch.watched.size, 1, 'one that closed goes')
  watch.stop()
  t.is(watch.watched.size, 0)
  t.is(swarm.listeners.size, 0, 'and stop leaves nothing behind')
  bare.destroy()
  t.is(MAX_IN, 8 * MB)
  t.is(MAX_WAIT, 60000)
  t.ok(EVERY >= 1000 && EVERY <= 5000)
})

test('should leave an honest peer alone while it sends 50 MB and reads what it is sent', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const closed = []
  const watch = watchBacklog(swarmA, { every: 100, onclose: (socket, info) => closed.push(info) })
  t.teardown(() => watch.stop())
  const TOTAL = 50 * MB
  let got = 0
  let undrained = 0
  const done = new Promise((resolve) => {
    // A: reads everything, and sends B 4 MB of its own as it goes (so its side backs up at times)
    swarmA.on('connection', (socket) => {
      socket.on('error', () => {})
      const mux = Protomux.from(socket)
      const channel = mux.createChannel({
        protocol: 'capy/test',
        messages: [
          {
            encoding: c.raw,
            onmessage: (data) => {
              got += data.byteLength
              if (got >= TOTAL) resolve()
            }
          }
        ]
      })
      channel.open()
      let sent = 0
      const send = () => {
        while (sent < 4 * MB) {
          sent += 64 * KB
          if (!channel.messages[0].send(b4a.alloc(64 * KB))) {
            undrained++
            return socket.once('drain', send)
          }
        }
      }
      send()
    })
  })
  // B: honest, it waits for its own side to drain before it sends more
  swarmB.on('connection', (socket) => {
    socket.on('error', () => {})
    const mux = Protomux.from(socket)
    const channel = mux.createChannel({
      protocol: 'capy/test',
      messages: [{ encoding: c.raw, onmessage: () => {} }]
    })
    channel.open()
    let sent = 0
    const send = () => {
      while (sent < TOTAL) {
        sent += 64 * KB
        if (!channel.messages[0].send(b4a.alloc(64 * KB))) return socket.once('drain', send)
      }
    }
    send()
  })
  const topic = b4a.from(TOPIC, 'hex')
  await swarmA.join(topic, { client: true, server: true }).flushed()
  swarmB.join(topic, { client: true, server: true })
  await done
  t.is(got, TOTAL, '50 MB came')
  t.alike(closed, [], 'and the connection was never closed')
  t.comment(`A's side backed up ${undrained} times on its way`)
})
