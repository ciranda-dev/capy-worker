const test = require('brittle')
const { performance } = require('perf_hooks')
const EventEmitter = require('events')
const dgram = require('dgram')
const b4a = require('b4a')
const Hyperswarm = require('hyperswarm')
const DHT = require('hyperdht')
const { Lan, Fallback, feed, lanAddress, GROUP } = require('../workers/lib/lan')
const { BootstrapNodes } = require('../workers/lib/bootstrap')
const Network = require('../workers/lib/network')
const { setup, json, parsed } = require('./helpers/ipc')

const HOST = '127.0.0.1'

test('should start the DHT when it hears nobody, and join it when it hears a node', async (t) => {
  const port = freshPort()
  const a = lan(t, port)
  const changes = []
  a.on('change', () => changes.push(a.status().nodes))
  await a.open()
  t.alike(a.status(), { host: HOST, nodes: 1, blocked: false, failed: false }, 'its own node')
  t.alike(changes, [1], 'and says so')

  const heard = new Promise((resolve) => a.once('node', resolve))
  const b = lan(t, port)
  const told = []
  b.on('change', () => told.push(b.status().nodes))
  await b.open()
  t.alike(known(b).sort(), [...known(a), `${HOST}:${b.node.address().port}`].sort())
  t.alike(told, [2], 'what it heard while it started is said with its own node')
  const node = await heard
  t.is(node.port, b.node.address().port, 'the first hears the one that joined')
  t.alike(changes, [1, 2], 'a change for the node it heard')
  t.ok(
    a.node.toArray().some((other) => other.port === node.port),
    'and keeps it in its routing table'
  )
})

test('should connect two swarms through the nearby nodes alone', async (t) => {
  const port = freshPort()
  const [a, b] = [device(t, port), device(t, port)]
  // as the worker does it: the swarm joins while its nodes are still being found
  opening(a.lan)
  opening(b.lan)
  await meet(a.swarm, b.swarm, b4a.alloc(32, 1))
  for (const { swarm, lan } of [a, b]) {
    t.ok(
      swarm.dht.toArray().every((node) => node.host === HOST),
      'its DHT holds no node off the local network'
    )
    const network = new Network(swarm, { lan })
    t.is(network.status().status, 'nearby', 'and its network says so')
    network.close()
  }
})

test('should merge two DHTs started at the same time', async (t) => {
  const port = freshPort()
  const [a, b] = [device(t, port), device(t, port)]
  await Promise.all([a.lan.open(), b.lan.open()])
  const holds = (x, y) => x.lan.node.toArray().some((n) => n.port === y.lan.node.address().port)
  while (!holds(a, b) || !holds(b, a)) await sleep(10)
  t.pass('each node holds the other')
  await meet(a.swarm, b.swarm, b4a.alloc(32, 2))
})

test('should go on when the device that started it leaves', async (t) => {
  const port = freshPort()
  const [a, b, c] = [device(t, port), device(t, port), device(t, port)]
  for (const { lan } of [a, b, c]) await lan.open()
  const topic = b4a.alloc(32, 3)
  const socket = await meet(b.swarm, c.swarm, topic)
  await a.swarm.destroy()
  await a.lan.close()

  const d = device(t, port)
  opening(d.lan)
  await meet(b.swarm, d.swarm, topic, { joined: true })
  t.pass('a newcomer finds the one already there')
  t.absent(socket.destroyed, 'and the two left kept their connection')
})

test('should forget a node it no longer hears, and take it again when it is back', async (t) => {
  const port = freshPort()
  const a = lan(t, port, { beacon: 50 })
  await a.open()
  const heard = new Promise((resolve) => a.once('node', resolve))
  const b = lan(t, port, { beacon: 50 })
  await b.open()
  await heard
  const address = `${HOST}:${b.node.address().port}`
  t.ok(a.nodes.has(address))
  await sleep(300)
  t.ok(a.nodes.has(address), 'kept while it is heard')

  const changes = []
  a.on('change', () => changes.push(a.status().nodes))
  await b.suspend()
  while (a.nodes.has(address)) await sleep(10)
  t.is(a.status().nodes, 1, 'gone once it is quiet, never its own')
  t.alike(changes, [1], 'a change for the node it forgot')
  const back = new Promise((resolve) => a.once('node', resolve))
  await b.resume()
  t.is((await back).port, b.node.address().port, 'and back')
  t.alike(changes, [1, 2])
})

test('should take only what a Capy node says, and only so many', async (t) => {
  const port = freshPort()
  const a = lan(t, port)
  await a.open()
  const send = await sender(t, port, GROUP)
  for (const message of [
    'not json',
    'null',
    { capy: 2, id: 'x', port: 49738 },
    { capy: 1, id: a.id, port: 49738 },
    { capy: 1, id: 'x', port: 0 },
    { capy: 1, id: 'x', port: 65536 },
    { capy: 1, id: 'x', port: '49738' },
    { capy: 1, id: 'x', ask: true }
  ]) {
    await send(message)
  }
  await sleep(200)
  t.is(a.nodes.size, 1, 'still only its own node')

  for (let i = 1; i <= 70; i++) await send({ capy: 1, id: 'x' + i, port: 20000 + i })
  await sleep(200)
  t.is(a.nodes.size, 64, 'no more than it keeps')
})

test('should neither tell nor listen while suspended', async (t) => {
  const port = freshPort()
  const a = lan(t, port)
  await a.open()
  await a.suspend()
  const send = await sender(t, port, GROUP)
  await send({ capy: 1, id: 'x', port: 20001 })
  await sleep(100)
  t.is(a.nodes.size, 1, 'a node said while suspended is not taken')

  const listener = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  t.teardown(() => new Promise((resolve) => listener.close(resolve)))
  const told = new Promise((resolve) => {
    listener.bind(port, () => listener.addMembership(GROUP, HOST))
    listener.on('message', (data) => {
      const message = JSON.parse(b4a.toString(data))
      if (message.id === a.id) resolve(message)
    })
  })
  await a.resume()
  t.is((await told).port, a.node.address().port, 'its node, again after it resumes')
})

test('should start its node suspended when it was suspended while looking', async (t) => {
  const a = lan(t, freshPort())
  const started = a.open()
  await a.suspend()
  while (!a.node) await sleep(5)
  t.ok(a.node.suspended, 'its node starts suspended')
  await a.resume()
  await started
  t.absent(a.node.suspended, 'and runs once it resumes')
})

test('should close while it still looks for the others', async (t) => {
  const a = new Lan({ host: HOST, port: freshPort(), wait: 300 })
  const opening = a.open()
  await sleep(50)
  await a.close()
  await opening
  t.is(a.node, null, 'no node started')
  t.is(await a.close(), await a.close(), 'one close')
  await a.suspend()
  await a.resume()
  t.is(a.node, null, 'a suspend and a resume after it closed do nothing')
})

test('should suspend and resume while it still looks for the others', async (t) => {
  const port = freshPort()
  const a = lan(t, port)
  const started = a.open()
  await a.suspend()
  await a.resume()
  const listener = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  t.teardown(() => new Promise((resolve) => listener.close(resolve)))
  const told = new Promise((resolve) => {
    listener.bind(port, () => listener.addMembership(GROUP, HOST))
    listener.on('message', (data) => {
      const message = JSON.parse(b4a.toString(data))
      if (message.id === a.id && message.port) resolve(message)
    })
  })
  await started
  t.is((await told).port, a.node.address().port, 'its node starts and is told')
})

test('should close while it resumes', async (t) => {
  const a = lan(t, freshPort())
  await a.open()
  await a.suspend()
  const resuming = a.resume()
  while (!a.socket) await new Promise(setImmediate)
  await a.close()
  await resuming
  t.pass('nothing is left to tell once it closed')
})

test('should close while its node joins the others', async (t) => {
  const port = freshPort()
  const a = lan(t, port)
  await a.open()
  const b = lan(t, port)
  const opening = b.open()
  while (!b.node) await new Promise(setImmediate)
  await b.close()
  await opening
  t.alike(known(b), known(a), 'the node it heard, never its own')
})

test('should go on when a topic cannot look again', async (t) => {
  const lan = new EventEmitter()
  const added = []
  const swarm = {
    dht: { addNode: (node) => added.push(node) },
    topics: () => [{ refresh: () => Promise.reject(new Error('the swarm is closing')) }]
  }
  feed(swarm, lan)
  lan.emit('node', { host: HOST, port: 49738 })
  await sleep(10)
  t.alike(added, [{ host: HOST, port: 49738 }])
})

test('should say once that this computer may not send on the local network', async (t) => {
  const a = lan(t, freshPort())
  await a.open()
  const warnings = []
  a.on('warning', (err) => warnings.push(err.message))
  const changes = []
  a.on('change', () => changes.push(a.status().blocked))
  const send = a.socket.send.bind(a.socket)
  let fail = true
  a.socket.send = (message, port, group, cb) =>
    fail ? cb(new Error('send EHOSTUNREACH')) : send(message, port, group, cb)
  a._send(false)
  a._send(false)
  t.is(a.status().blocked, true)
  fail = false
  a._send(false)
  await sleep(50)
  t.is(a.status().blocked, false, 'and that it may again')
  t.alike(warnings, ['send EHOSTUNREACH'])
  t.alike(changes, [true, false], 'a change each time, not each send')

  a.socket.emit('error', new Error('recv failed'))
  t.alike(warnings, ['send EHOSTUNREACH', 'recv failed'], 'a socket error is a warning')

  let cut = null
  a.socket.send = (message, port, group, cb) => (cut = cb)
  a._send(false)
  await a.suspend()
  await a.resume()
  cut(new Error('send ECANCELED'))
  t.is(
    a.status().blocked,
    false,
    'a send cut short by a suspend says nothing, even after the resume'
  )
  t.alike(changes, [true, false])
})

test('should fail to open when its port is taken', async (t) => {
  const port = freshPort()
  const taken = dgram.createSocket('udp4')
  await new Promise((resolve) => taken.bind(port, resolve))
  t.teardown(() => new Promise((resolve) => taken.close(resolve)))
  const a = lan(t, port)
  const changes = []
  a.on('change', () => changes.push(a.status().failed))
  await t.exception(a.open())
  t.is(a.status().failed, true, 'and says it')
  t.alike(changes, [true], 'as a change')
  t.is(a.socket, null, 'and listens no more')
})

test('should close a node that could not bind, so the app can still quit', async (t) => {
  const taken = dgram.createSocket('udp4')
  await new Promise((resolve) => taken.bind(0, resolve))
  t.teardown(() => new Promise((resolve) => taken.close(resolve)))
  // the port is taken between the look for a free one and the bind
  const bootstrapper = DHT.bootstrapper
  DHT.bootstrapper = (port, host) => bootstrapper.call(DHT, taken.address().port, host)
  t.teardown(() => {
    DHT.bootstrapper = bootstrapper
  })

  const port = freshPort()
  const a = lan(t, port, { wait: 50 })
  await t.exception(a.open(), /in use|EADDRINUSE/)
  t.is(a.node, null)
  t.is(a.status().failed, true)
  t.is(a.socket, null, 'and its multicast socket is closed')

  const heard = []
  a.on('node', (node) => heard.push(node))
  a.on('change', () => heard.push('change'))
  const send = await sender(t, port, GROUP)
  await send({ capy: 1, id: 'x', port: 49738 })
  await sleep(200)
  t.alike(heard, [], 'so it hears no one after it failed')
})

test('should end its start quietly when it is closed as the start fails', async (t) => {
  const taken = dgram.createSocket('udp4')
  await new Promise((resolve) => taken.bind(0, resolve))
  t.teardown(() => new Promise((resolve) => taken.close(resolve)))
  const a = lan(t, freshPort(), { wait: 50 })
  const bootstrapper = DHT.bootstrapper
  DHT.bootstrapper = (port, host) => {
    const node = bootstrapper.call(DHT, taken.address().port, host)
    queueMicrotask(() => a.close())
    return node
  }
  t.teardown(() => {
    DHT.bootstrapper = bootstrapper
  })

  const changes = []
  a.on('change', () => changes.push(a.status()))
  await a.open()
  t.is(a.status().failed, false, 'a close is no failure')
  t.is(a.nodes.size, 0)
  t.alike(changes, [], 'and nothing to tell')
})

test("should fail to open on an address that is not this computer's", async (t) => {
  const a = new Lan({ host: '192.0.2.1', port: freshPort(), wait: 50 })
  t.teardown(() => a.close())
  await t.exception(a.open())
  t.is(a.status().failed, true)
  t.is(a.socket, null)

  await a.suspend()
  await a.resume()
  t.is(a.socket, null, 'a failed start never listens again')
})

test('should say it failed when it cannot listen again on resume', async (t) => {
  const port = freshPort()
  const a = lan(t, port)
  await a.open()
  const b = lan(t, port)
  await b.open()
  while (a.nodes.size < 2) await sleep(10)
  const changes = []
  a.on('change', () => changes.push(a.status()))
  await a.suspend()
  // the network it was on is gone, as when a phone changes Wi-Fi
  a.host = '192.0.2.1'
  await t.exception(a.resume())
  t.is(a.socket, null)
  t.alike(changes, [{ host: '192.0.2.1', nodes: 0, blocked: false, failed: true }])
})

test('should say where it is in the Advanced network replies', async (t) => {
  const bootstrapNodes = new BootstrapNodes(null)
  const lan = { status: () => ({ host: '192.168.1.20', nodes: 3, blocked: false, failed: false }) }
  const { handle, written } = setup({ bootstrapNodes, lan })
  await handle(json({ type: 'get-bootstrap' }))
  t.alike(parsed(written)[0].nearby, {
    host: '192.168.1.20',
    nodes: 3,
    blocked: false,
    failed: false
  })
})

test('should pick a private IPv4 address of this device first', (t) => {
  const v4 = (address, internal = false) => ({ family: 'IPv4', address, internal })
  const v6 = { family: 'IPv6', address: 'fe80::1', internal: false }
  t.is(lanAddress({ lo0: [v4('127.0.0.1', true)] }), '127.0.0.1', 'none: loopback')
  t.is(lanAddress({ en0: [v6, v4('169.254.3.4')] }), '127.0.0.1', 'link-local is no network')
  t.is(lanAddress({ utun: [v4('100.64.1.2')], en0: [v4('192.168.1.5')] }), '192.168.1.5')
  t.is(lanAddress({ en0: [v4('10.0.0.5')] }), '10.0.0.5')
  t.is(lanAddress({ en0: [v4('172.20.0.5')], en1: [v4('172.32.0.5')] }), '172.20.0.5')
  t.is(lanAddress({ en0: [v4('172.32.0.5')] }), '172.32.0.5', 'or the one there is')
  t.is(
    lanAddress({ rmnet_data0: [v4('10.12.0.7')], wlan0: [v4('192.168.1.9')] }),
    '192.168.1.9',
    "never a phone's mobile data"
  )
  t.is(lanAddress({ pdp_ip0: [v4('10.40.0.2')] }), '127.0.0.1', 'not even alone')
  t.ok(/^\d{1,3}(\.\d{1,3}){3}$/.test(lanAddress()), "and this computer's")
})

test(
  'should move two devices to the local network while the internet is gone, and back',
  { timeout: 120000 },
  async (t) => {
    const internet = freshPort()
    let bootstrapper = DHT.bootstrapper(internet, HOST)
    await bootstrapper.ready()
    const port = freshPort()
    const [a, b] = [online(t, internet, port), online(t, internet, port)]
    await Promise.all([a.fallback.open(), b.fallback.open()])
    t.is(a.fallback.status(), null, 'on the public DHT while it answers')

    await bootstrapper.destroy()
    await Promise.all([a.fallback.check(), b.fallback.check()])
    t.ok(a.fallback.lan && b.fallback.lan, 'each moves to the local network')
    await meet(a.swarm, b.swarm, b4a.alloc(32, 7))
    t.pass('and they meet there')

    bootstrapper = DHT.bootstrapper(internet, HOST)
    t.teardown(() => bootstrapper.destroy())
    await bootstrapper.ready()
    const lan = a.fallback.lan
    const back = new Promise((resolve) =>
      a.fallback.on('change', () => !a.fallback.lan && resolve())
    )
    a.fallback.check()
    await back
    t.is(a.fallback.status(), null, 'back on the public DHT when it answers again')
    t.ok(lan._closing, 'its local network closed')
  }
)

test('should stay on the public DHT while one of its bootstrap nodes answers', async (t) => {
  const swarm = fakeSwarm()
  const fallback = new Fallback(swarm, { port: freshPort() })
  t.teardown(() => fallback.close())
  t.ok(
    fallback.bootstrap.every(({ host, port }) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) && port > 0),
    "HyperDHT's own bootstrap nodes by default"
  )
  await fallback.open()
  t.is(fallback.status(), null)
  t.is(swarm.dht.pinged, DHT.BOOTSTRAP.length, 'asked each once')
  swarm.dht.emit('network-update')
  t.is(swarm.dht.pinged, DHT.BOOTSTRAP.length, 'a network change while online asks nothing')
  t.is(fallback.lan, null)
})

test('should look again when its DHT goes offline, and on each network change after', async (t) => {
  const swarm = fakeSwarm()
  const fallback = new Fallback(swarm, { bootstrap: ['10.0.0.1:49742'], ...nearby() })
  t.teardown(() => fallback.close())
  await fallback.open()
  const changes = []
  fallback.on('change', () => changes.push(fallback.status()?.host ?? null))
  swarm.dht.up = false
  swarm.dht.online = false
  swarm.dht.emit('network-update')
  await fallback.check()
  const lan = fallback.lan
  t.ok(lan, 'on the local network')
  t.alike(changes, [HOST], 'and says so')
  swarm.dht.emit('network-update')
  await fallback.check()
  t.is(swarm.dht.pinged, 3, 'a network change there asks again')
  t.is(fallback.lan, lan, 'and it stays while the node does not answer')
})

test('should start the local network again on a new address', async (t) => {
  const swarm = fakeSwarm()
  swarm.dht.up = false
  let host = HOST
  const fallback = new Fallback(swarm, {
    bootstrap: ['10.0.0.1:49742'],
    ...nearby(),
    address: () => host
  })
  t.teardown(() => fallback.close())
  fallback.on('warning', noop)
  await fallback.open()
  const first = fallback.lan
  host = '203.0.113.9'
  await fallback.check()
  t.is(fallback.lan.host, host, 'a new one on the new address')
  t.ok(first._closing, 'the old one closed')
})

test('should announce its topics again when it is back', async (t) => {
  const swarm = fakeSwarm()
  let refreshed = 0
  swarm.topics = () => [{ refresh: () => Promise.resolve(refreshed++) }]
  swarm.dht.up = false
  const fallback = new Fallback(swarm, { bootstrap: ['10.0.0.1:49742'], ...nearby() })
  t.teardown(() => fallback.close())
  await fallback.open()
  swarm.dht.up = true
  await fallback.check()
  t.is(fallback.status(), null, 'back')
  t.ok(refreshed >= 1, 'each topic looks and announces again')
})

test('should say a check that fails rather than throw it', async (t) => {
  const swarm = fakeSwarm()
  swarm.dht.up = false
  const fallback = new Fallback(swarm, { bootstrap: ['10.0.0.1:49742'], ...nearby() })
  t.teardown(() => fallback.close())
  await fallback.open()
  swarm.topics = () => {
    throw new Error('gone')
  }
  swarm.dht.up = true
  const warned = new Promise((resolve) => fallback.once('warning', resolve))
  await fallback.check()
  t.is((await warned).message, 'gone')
})

test('should neither move nor look once closed', async (t) => {
  const swarm = fakeSwarm()
  let answer = null
  swarm.dht.ping = () => new Promise((resolve, reject) => (answer = reject))
  const fallback = new Fallback(swarm, { bootstrap: ['10.0.0.1:49742'], ...nearby() })
  const opening = fallback.open()
  while (!answer) await sleep(1)
  const closing = fallback.close()
  answer(new Error('timeout'))
  await Promise.all([opening, closing])
  t.is(fallback.lan, null, 'a check that ends after the close moves nowhere')
  t.is(fallback.check(), undefined, 'and none starts')
})

test('should not move when its DHT is gone', async (t) => {
  const swarm = fakeSwarm()
  swarm.dht.up = false
  swarm.dht.destroyed = true
  const fallback = new Fallback(swarm, { bootstrap: ['10.0.0.1:49742'], ...nearby() })
  t.teardown(() => fallback.close())
  await fallback.open()
  t.is(fallback.lan, null)
})

test('should say when the local network cannot start', async (t) => {
  const swarm = fakeSwarm()
  swarm.dht.up = false
  const fallback = new Fallback(swarm, {
    bootstrap: ['10.0.0.1:49742'],
    ...nearby(),
    address: () => '203.0.113.9'
  })
  t.teardown(() => fallback.close())
  const warned = new Promise((resolve) => fallback.once('warning', resolve))
  await fallback.open()
  t.ok(await warned, 'a warning')
  t.is(fallback.status().failed, true, 'and the status says it failed')
})

test('should rest while its DHT is suspended, and look again on its timer after', async (t) => {
  const swarm = fakeSwarm()
  swarm.dht.up = false
  swarm.dht.online = false
  const fallback = new Fallback(swarm, {
    bootstrap: ['10.0.0.1:49742'],
    ...nearby(),
    every: 20
  })
  t.teardown(() => fallback.close())
  await fallback.open()
  const lan = fallback.lan
  swarm.dht.suspended = true
  await fallback.suspend()
  t.ok(lan._suspended, 'its local network rests too')
  const pinged = swarm.dht.pinged
  swarm.dht.emit('network-update')
  t.is(fallback.check(), undefined, 'no check while its DHT is suspended')
  await fallback.resume()
  await fallback.resume()
  t.absent(lan._suspended, 'its local network is back')
  await sleep(60)
  t.is(swarm.dht.pinged, pinged, 'nothing asked before its DHT resumes')
  swarm.dht.suspended = false
  swarm.dht.up = true
  const deadline = performance.now() + 2000
  while (fallback.lan && performance.now() < deadline) await sleep(10)
  t.is(fallback.lan, null, 'back on the public DHT by its timer')
})

test('should look once it wakes on the public DHT, and move if the network went while it rested', async (t) => {
  const swarm = fakeSwarm()
  const fallback = new Fallback(swarm, { bootstrap: ['10.0.0.1:49742'], ...nearby(), every: 20 })
  t.teardown(() => fallback.close())
  await fallback.open()
  t.is(fallback.lan, null)
  swarm.dht.suspended = true
  await fallback.suspend()
  await fallback.resume()
  swarm.dht.suspended = false
  await sleep(100)
  const pinged = swarm.dht.pinged
  await sleep(100)
  t.is(swarm.dht.pinged, pinged, 'online: one look, then quiet')

  swarm.dht.suspended = true
  await fallback.suspend()
  swarm.dht.up = false
  swarm.dht.online = false
  await fallback.resume()
  swarm.dht.suspended = false
  const deadline = performance.now() + 2000
  while (!fallback.lan && performance.now() < deadline) await sleep(10)
  t.ok(fallback.lan, 'offline: on the local network by its timer')
})

test('should not move on pings its suspended DHT failed', async (t) => {
  const swarm = fakeSwarm()
  let answer = null
  swarm.dht.ping = () => new Promise((resolve, reject) => (answer = reject))
  const fallback = new Fallback(swarm, { bootstrap: ['10.0.0.1:49742'], ...nearby() })
  t.teardown(() => fallback.close())
  const opening = fallback.open()
  while (!answer) await sleep(1)
  swarm.dht.suspended = true
  answer(new Error('IO_SUSPENDED'))
  await opening
  t.is(fallback.lan, null)
})

test('should not move on a check that ends once it is suspended, its DHT still suspending', async (t) => {
  const swarm = fakeSwarm()
  let answer = null
  swarm.dht.ping = () => new Promise((resolve, reject) => (answer = reject))
  const fallback = new Fallback(swarm, { bootstrap: ['10.0.0.1:49742'], ...nearby() })
  t.teardown(() => fallback.close())
  const opening = fallback.open()
  while (!answer) await sleep(1)
  await fallback.suspend()
  answer(new Error('timeout'))
  await opening
  t.is(fallback.lan, null)
  t.is(fallback.check(), undefined, 'and none starts')
  await fallback.resume()
  swarm.dht.ping = () => Promise.reject(new Error('timeout'))
  await fallback.check()
  t.ok(fallback.lan, 'it looks again once resumed')
})

test('should say it left the local network when its DHT suspends as it moves', async (t) => {
  const swarm = fakeSwarm()
  swarm.dht.up = false
  let host = HOST
  const fallback = new Fallback(swarm, {
    bootstrap: ['10.0.0.1:49742'],
    ...nearby(),
    address: () => {
      if (host !== HOST) swarm.dht.suspended = true
      return host
    }
  })
  t.teardown(() => fallback.close())
  fallback.on('warning', noop)
  await fallback.open()
  const first = fallback.lan
  const changes = []
  fallback.on('change', () => changes.push(fallback.status()))
  host = '203.0.113.9'
  await fallback.check()
  t.ok(first._closing, 'the old one closed')
  t.is(fallback.lan, null, 'no new one while suspended')
  t.alike(changes, [null], 'and it says so')
})

test('should say nothing when its DHT suspends before its first move', async (t) => {
  const swarm = fakeSwarm()
  swarm.dht.up = false
  const fallback = new Fallback(swarm, {
    bootstrap: ['10.0.0.1:49742'],
    ...nearby(),
    address: () => {
      swarm.dht.suspended = true
      return HOST
    }
  })
  t.teardown(() => fallback.close())
  let changes = 0
  fallback.on('change', () => changes++)
  await fallback.open()
  t.is(fallback.lan, null)
  t.is(changes, 0)
})

test('should not wake once closed', async (t) => {
  const swarm = fakeSwarm()
  swarm.dht.up = false
  const fallback = new Fallback(swarm, { bootstrap: ['10.0.0.1:49742'], ...nearby() })
  await fallback.open()
  await fallback.close()
  const timer = fallback._timer
  await fallback.resume()
  t.is(fallback._timer, timer, 'no timer starts again')
})

function lan(t, port, opts = {}) {
  const one = new Lan({ host: HOST, port, wait: 300, ...opts })
  t.teardown(() => one.close())
  return one
}

function device(t, port) {
  const swarm = new Hyperswarm({ bootstrap: [] })
  swarm.on('connection', (socket) => socket.on('error', noop))
  const one = lan(t, port)
  feed(swarm, one)
  t.teardown(() => swarm.destroy(), { order: -1 })
  return { lan: one, swarm }
}

async function meet(server, client, topic, { joined = false } = {}) {
  const met = new Promise((resolve) => client.once('connection', resolve))
  if (!joined) await server.join(topic, { server: true, client: false }).flushed()
  client.join(topic, { server: false, client: true })
  return met
}

async function sender(t, port, group) {
  const socket = dgram.createSocket('udp4')
  t.teardown(() => new Promise((resolve) => socket.close(resolve)))
  await new Promise((resolve) => socket.bind(0, HOST, resolve))
  socket.setMulticastInterface(HOST)
  return (message) =>
    new Promise((resolve) =>
      socket.send(
        b4a.from(typeof message === 'string' ? message : JSON.stringify(message)),
        port,
        group,
        resolve
      )
    )
}

function online(t, internet, port) {
  const bootstrap = [`${HOST}:${internet}`]
  const swarm = new Hyperswarm({ bootstrap })
  swarm.on('connection', (socket) => socket.on('error', noop))
  const fallback = new Fallback(swarm, { bootstrap, ...nearby(port) })
  t.teardown(() => fallback.close())
  t.teardown(() => swarm.destroy(), { order: -1 })
  return { swarm, fallback }
}

function nearby(port = freshPort()) {
  return { address: () => HOST, port, wait: 300 }
}

function fakeSwarm() {
  const dht = new EventEmitter()
  Object.assign(dht, { up: true, online: true, destroyed: false, suspended: false, pinged: 0 })
  dht.fullyBootstrapped = () => Promise.resolve()
  dht.ping = () => {
    dht.pinged++
    return dht.up ? Promise.resolve() : Promise.reject(new Error('timeout'))
  }
  dht.addNode = noop
  return { dht, topics: () => [] }
}

function known(lan) {
  return [...lan.nodes.keys()]
}

// one group port per test, so tests and a Capy running on this computer never hear each other;
// below the ports Linux and macOS hand out by themselves
function freshPort() {
  return 21000 + Math.floor(Math.random() * 11000)
}

function opening(lan) {
  lan.open().catch(noop)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function noop() {}
