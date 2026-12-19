const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const DHT = require('hyperdht')
const Hyperswarm = require('hyperswarm')
const createTestnet = require('hyperdht/testnet')
const {
  BootstrapNodes,
  bootstrapOf,
  parse,
  nodeOf,
  pingNode,
  MAX_NODES
} = require('../workers/lib/bootstrap')
const { setup, json, parsed } = require('./helpers/ipc')

const A = '203.0.113.10:49742'
const B = '198.51.100.20:49742'

test('should read one node or the nodes capy-kit key prints', (t) => {
  t.alike(parse(A), { mode: null, nodes: [A] })
  t.alike(parse(`private ${A} ${B}`), { mode: 'private', nodes: [A, B] })
  t.alike(parse(`  public ${A},${B}\n`), { mode: 'public', nodes: [A, B] }, 'a comma is a space')
  t.is(nodeOf('010.000.0.1:080'), '10.0.0.1:80', 'written the one way')

  for (const text of [
    '',
    'private',
    'node1.example.com:49742',
    '203.0.113.10',
    '203.0.113.256:49742',
    '0.0.0.0:49742',
    '224.0.0.1:49742',
    '255.255.255.255:49742',
    '203.0.113.10:0',
    '203.0.113.10:65536',
    `secret ${A}`,
    `${A} not-a-node`,
    null
  ]) {
    t.exception(() => parse(text), /IPv4:port/, `refuses ${JSON.stringify(text)}`)
  }
})

test('should start from HyperDHT nodes and these, or from these alone', (t) => {
  t.is(bootstrapOf({ nodes: [], mode: 'public' }), undefined, 'none listed: HyperDHT decides')
  t.alike(bootstrapOf({ nodes: [A], mode: 'public' }), [...DHT.BOOTSTRAP, A])
  t.alike(bootstrapOf({ nodes: [A, B], mode: 'private' }), [A, B])
  t.alike(bootstrapOf({ nodes: [], mode: 'nearby' }), [], 'nearby: none until one is heard')
  t.alike(bootstrapOf({ nodes: [A], mode: 'nearby' }), [A], 'and the company nodes')
})

test('should keep nearby with no node listed, also after the last one goes', async (t) => {
  const file = path.join(await t.tmp(), 'bootstrap-nodes.json')
  const nodes = new BootstrapNodes(file)
  await nodes.setMode('nearby')
  t.is(nodes.status().restart, true, 'from the next start')
  t.alike(new BootstrapNodes(file).active, { nodes: [], mode: 'nearby' })
  t.alike(new BootstrapNodes(file).bootstrap, [])
  await nodes.add(A)
  await nodes.remove(A)
  t.is(nodes.status().mode, 'nearby')
  await nodes.add(`nearby ${B}`)
  t.alike(nodes.status().nodes, [B], 'a line may name it too')
})

test('should keep the nodes on this device and use them from the next start', async (t) => {
  const file = path.join(await t.tmp(), 'bootstrap-nodes.json')
  const nodes = new BootstrapNodes(file)
  const none = { nodes: [], mode: 'public' }
  t.alike(nodes.status(), { ...none, active: none, restart: false })
  t.is(nodes.bootstrap, undefined)

  await nodes.add(A)
  await nodes.add(`private ${B} ${A}`)
  t.alike(nodes.status(), {
    nodes: [A, B],
    mode: 'private',
    active: none,
    restart: true
  })
  t.is(nodes.bootstrap, undefined, 'this run keeps the network it started with')

  const next = new BootstrapNodes(file)
  t.alike(next.status(), {
    nodes: [A, B],
    mode: 'private',
    active: { nodes: [A, B], mode: 'private' },
    restart: false
  })
  t.alike(next.bootstrap, [A, B])

  await next.setMode('public')
  t.is(next.status().restart, true)
  await next.setMode('private')
  t.is(next.status().restart, false, 'back to what it started with')
  await next.remove(A)
  await next.add(A)
  t.alike(next.status().nodes, [B, A])
  t.is(next.status().restart, false, 'the same nodes in another order')

  await next.remove(A)
  await next.remove(B)
  t.alike(next.status().mode, 'public', 'with no node left, the public network again')
  await t.exception(next.setMode('private'), /before you use the private DHT/)
  await t.exception(next.setMode('other'), /public, private or nearby/)
})

test('should refuse more nodes than it takes and change nothing', async (t) => {
  const nodes = new BootstrapNodes(null)
  const many = Array.from({ length: MAX_NODES }, (_, i) => `10.0.0.${i + 1}:49742`)
  await nodes.add('public ' + many.join(' '))
  const err = await nodes.add(A).catch((err) => err)
  t.is(err.code, 'too-many-nodes')
  t.is(nodes.status().nodes.length, MAX_NODES)
  await nodes.add(many[0])
  t.is(nodes.status().nodes.length, MAX_NODES, 'one already listed is no new node')
})

test('should keep the nodes it had when the file cannot be written', async (t) => {
  const dir = await t.tmp()
  const nodes = new BootstrapNodes(path.join(dir, 'missing', 'bootstrap-nodes.json'))
  await fs.promises.writeFile(path.join(dir, 'missing'), 'a file where the folder goes')
  await t.exception(nodes.add(A))
  t.alike(nodes.status().nodes, [])
})

test('should take a file it did not write as no nodes', async (t) => {
  const dir = await t.tmp()
  const cases = [
    'not json',
    '{"nodes":"203.0.113.10:49742","mode":"public"}',
    '{"nodes":["203.0.113.10:49742"],"mode":"isolated"}',
    '{"nodes":["host:1"],"mode":"private"}',
    '{"nodes":["203.0.113.10:49742","host:1"],"mode":"private"}',
    '{"mode":"public"}',
    'null',
    JSON.stringify({
      nodes: Array.from({ length: 17 }, (_, i) => '10.0.0.1:' + (i + 1)),
      mode: 'public'
    })
  ]
  const said = []
  const error = console.error
  console.error = (...args) => said.push(args.join(' '))
  try {
    for (const [i, text] of cases.entries()) {
      const file = path.join(dir, i + '.json')
      await fs.promises.writeFile(file, text)
      t.alike(new BootstrapNodes(file).status().nodes, [], text)
    }
  } finally {
    console.error = error
  }
  t.is(said.length, cases.length, 'and says so each time, never a part of the list')

  const kept = path.join(dir, 'kept.json')
  await fs.promises.writeFile(kept, JSON.stringify({ nodes: [A, B], mode: 'private' }))
  t.alike(new BootstrapNodes(kept).active, { nodes: [A, B], mode: 'private' }, 'what Capy writes')
  await fs.promises.writeFile(kept, JSON.stringify({ nodes: [], mode: 'public' }))
  t.alike(new BootstrapNodes(kept).active, { nodes: [], mode: 'public' }, 'and with none left')
})

test('should find each other on a private DHT made of its own bootstrap nodes', async (t) => {
  const testnet = await createTestnet(3, { teardown: t.teardown, host: '127.0.0.1' })
  const line = 'private ' + testnet.bootstrap.map(({ host, port }) => `${host}:${port}`).join(' ')
  const dir = await t.tmp()
  const swarms = []
  for (const name of ['a', 'b']) {
    const file = path.join(dir, name + '.json')
    await new BootstrapNodes(file).add(line)
    const swarm = new Hyperswarm({ bootstrap: new BootstrapNodes(file).bootstrap })
    t.teardown(() => swarm.destroy())
    swarms.push(swarm)
  }
  const topic = b4a.alloc(32, 7)
  const met = new Promise((resolve) => swarms[1].once('connection', resolve))
  swarms[1].on('connection', (socket) => socket.on('error', noop))
  swarms[0].on('connection', (socket) => socket.on('error', noop))
  await swarms[0].join(topic, { server: true, client: false }).flushed()
  swarms[1].join(topic, { server: false, client: true })
  await met
  t.pass('the second device reached the first through the private nodes alone')
})

test('should ping a node from outside the swarm, which never takes it in', async (t) => {
  const testnet = await createTestnet(3, { teardown: t.teardown, host: '127.0.0.1' })
  const other = await createTestnet(3, { teardown: t.teardown, host: '127.0.0.1' })
  const swarm = new Hyperswarm({ dht: testnet.createNode() })
  t.teardown(() => swarm.destroy())
  await swarm.dht.fullyBootstrapped()

  const { port } = other.nodes[1].address()
  const answered = await pingNode(`127.0.0.1:${port}`)
  t.is(answered.reachable, true)
  t.ok(Number.isInteger(answered.ms) && answered.ms >= 0)
  const ports = swarm.dht.toArray().map((node) => node.port)
  t.absent(ports.includes(port), "the swarm's DHT doesn't hold the node it tested")

  const down = new DHT({ bootstrap: testnet.bootstrap, host: '127.0.0.1' })
  await down.ready()
  const gone = `127.0.0.1:${down.address().port}`
  await down.destroy()
  t.alike(await pingNode(gone), { reachable: false, ms: null }, 'a node that is down')
})

test('should make one change at a time, each from the one before', async (t) => {
  const file = path.join(await t.tmp(), 'bootstrap-nodes.json')
  const nodes = new BootstrapNodes(file)
  const adding = nodes.add(A)
  t.alike(nodes.status().nodes, [], 'nothing shows before it is on disk')
  await Promise.all([adding, nodes.add(B), nodes.setMode('private'), nodes.remove(A)])
  t.alike(nodes.status().nodes, [B])
  t.is(nodes.status().mode, 'private')
  t.alike(new BootstrapNodes(file).status().active, { nodes: [B], mode: 'private' }, 'as written')
  await t.exception(nodes.remove('not a node'), /IPv4:port/)
  await nodes.remove('198.51.100.020:49742')
  t.alike(nodes.status().nodes, [], 'removed as the list writes it')
})

test('should answer Advanced network over the pipe, a refusal with what it is', async (t) => {
  const pinged = []
  const ping = (node) => {
    pinged.push(node)
    return Promise.resolve({ reachable: true, ms: 37 })
  }
  const bootstrapNodes = new BootstrapNodes(null, { ping })
  const { handle, written } = setup({ bootstrapNodes })
  const none = { nodes: [], mode: 'public' }

  await handle(json({ type: 'get-bootstrap' }))
  await handle(json({ type: 'add-bootstrap', text: 'node1.example.com:49742' }))
  await handle(json({ type: 'set-bootstrap-mode', mode: 'private' }))
  await handle(json({ type: 'add-bootstrap', text: A }))
  await handle(json({ type: 'set-bootstrap-mode', mode: 'private' }))
  await handle(json({ type: 'test-bootstrap-node', node: '203.0.113.010:49742' }))
  await handle(json({ type: 'test-bootstrap-node', node: 'nope' }))
  await handle(json({ type: 'remove-bootstrap', node: A }))

  t.alike(parsed(written), [
    { type: 'bootstrap', ...none, active: none, restart: false, nearby: null },
    {
      type: 'error',
      request: 'add-bootstrap',
      message: 'A bootstrap node is IPv4:port, such as 203.0.113.10:49742',
      code: 'invalid-node'
    },
    {
      type: 'error',
      request: 'set-bootstrap-mode',
      message: 'Add a bootstrap node before you use the private DHT only',
      code: 'no-nodes'
    },
    { type: 'bootstrap', nodes: [A], mode: 'public', active: none, restart: true, nearby: null },
    { type: 'bootstrap', nodes: [A], mode: 'private', active: none, restart: true, nearby: null },
    { type: 'bootstrap-node', node: '203.0.113.10:49742', reachable: true, ms: 37 },
    {
      type: 'error',
      request: 'test-bootstrap-node',
      message: 'A bootstrap node is IPv4:port, such as 203.0.113.10:49742',
      code: 'invalid-node'
    },
    { type: 'bootstrap', ...none, active: none, restart: false, nearby: null }
  ])
  t.alike(pinged, ['203.0.113.10:49742'])
})

test('should pass on only its own refusal codes over the pipe', async (t) => {
  const dir = await t.tmp()
  await fs.promises.writeFile(path.join(dir, 'missing'), 'a file where the folder goes')
  const bootstrapNodes = new BootstrapNodes(path.join(dir, 'missing', 'bootstrap-nodes.json'))
  const { handle, written } = setup({ bootstrapNodes })
  await handle(json({ type: 'add-bootstrap', text: A }))
  const many = Array.from({ length: 17 }, (_, i) => '10.0.0.1:' + (i + 1)).join(' ')
  await handle(json({ type: 'add-bootstrap', text: many }))
  const [failed, refused] = parsed(written)
  t.is(failed.type, 'error')
  t.absent('code' in failed, 'a file system error is no refusal')
  t.is(refused.code, 'too-many-nodes')
})

function noop() {}
