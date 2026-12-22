const test = require('brittle')
const fs = require('fs')
const net = require('net')
const path = require('path')
const b4a = require('b4a')
const EventEmitter = require('events')
const { PassThrough, Writable } = require('streamx')
const McpBridge = require('../workers/lib/mcp-bridge')
const relay = require('../workers/lib/mcp-relay')
const createIPCHandler = require('../workers/lib/ipc')
const { createSwarms, newIdentity } = require('./helpers')
const { openAccount } = require('./helpers/secure')

const META = 'io.modelcontextprotocol/'
const MODERN = { [META + 'protocolVersion']: '2026-07-28', [META + 'clientCapabilities']: {} }
const PAST = '001760850000000-0a1b2c3d'

class Session extends EventEmitter {
  constructor(account, identity) {
    super()
    this.account = account
    this.identity = identity
  }

  requireAccount() {
    return this.account
  }
}

async function setup(t, options = {}) {
  const [swarm] = await createSwarms(t, 1)
  const myNotesDir = path.join(await t.tmp(), 'my-notes')
  const { account, identity } = await openAccount(t, swarm, { myNotesDir })
  await account.roomList.setProfile({ name: 'Lia', look: 0, status: '' })
  const session = new Session(account, identity)
  const dir = await t.tmp()
  const bridge = new McpBridge(session, {
    dir,
    data: path.join(dir, 'ai-tools'),
    helloWait: 200,
    ...options
  })
  t.teardown(() => bridge.close())
  await bridge.ready()
  return { account, identity, session, dir, bridge }
}

async function connect(t, dir, { hello = true } = {}) {
  const { path: address, token } = JSON.parse(
    await fs.promises.readFile(path.join(dir, 'mcp.json'), 'utf8')
  )
  const socket = net.connect(address)
  socket.on('error', noop)
  t.teardown(() => socket.destroy())
  const closed = new Promise((resolve) => socket.on('close', resolve))
  const waiting = new Map()
  let rest = ''
  socket.on('data', (data) => {
    rest += b4a.toString(data)
    let end = rest.indexOf('\n')
    while (end !== -1) {
      const message = JSON.parse(rest.slice(0, end))
      rest = rest.slice(end + 1)
      waiting.get(message.id)(message)
      end = rest.indexOf('\n')
    }
  })
  if (hello) socket.write(token + '\n')
  let id = 0
  const request = (method, params = {}) =>
    new Promise((resolve) => {
      waiting.set(++id, resolve)
      socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  const call = async (name, args = {}) => {
    const { result } = await request('tools/call', { name, arguments: args, _meta: MODERN })
    if (result.isError) throw new Error(result.content[0].text)
    return result.structuredContent
  }
  return { socket, token, closed, request, call }
}

async function design(account) {
  const roomId = await account.roomList.addRoom('Design', { at: 1 })
  const room = account.roomOpen._room(roomId)
  await room.calls.addSegment({
    callId: PAST,
    startMs: 4000,
    endMs: 6000,
    text: 'We ship on Linux first',
    lang: 'en'
  })
  await account.tasks.setMinutes(roomId, {
    callId: PAST,
    minutes: { title: 'Beta', summary: 'Linux comes first', decisions: ['Linux first'] },
    model: 'test'
  })
  await account.messages.addMessage(roomId, 'The Linux notes are up', { at: Date.now() })
  return roomId
}

test('should share no room and open no socket until the person turns one on', async (t) => {
  const { account, dir, bridge } = await setup(t)
  const roomId = await account.roomList.addRoom('Design', { at: 1 })
  const secure = await account.roomList.addRoom('Cabinet', { at: 2 }, { secure: true, capacity: 2 })
  t.alike(bridge.state(), { rooms: [], clients: [], reads: [] })
  t.absent(fs.existsSync(path.join(dir, 'mcp.json')), 'no address to reach it')
  t.absent(fs.existsSync(path.join(dir, 'mcp.sock')), 'and no socket')
  await t.exception(bridge.setRoom(roomId, 'yes'), /on must be true or false/)
  await t.exception(bridge.setRoom('nope', true), /Room not found/)
  await t.exception(bridge.setRoom(secure, true), /A secure room is never shared/)
  t.alike(bridge.state().rooms, [])

  const changes = []
  bridge.on('change', (state) => changes.push(state))
  await bridge.setRoom(roomId, true)
  t.alike(bridge.state().rooms, [roomId])
  t.alike(changes.at(-1).rooms, [roomId], 'the window hears it')
  const address = path.join(dir, 'mcp.json')
  t.is((await fs.promises.stat(address)).mode & 0o777, 0o600, 'only its person reads the token')
  t.is((await fs.promises.stat(path.join(dir, 'mcp.sock'))).mode & 0o777, 0o600)
  const { token } = JSON.parse(await fs.promises.readFile(address, 'utf8'))
  t.ok(/^[0-9a-f]{64}$/.test(token))

  await bridge.off()
  t.alike(bridge.state().rooms, [])
  t.absent(fs.existsSync(address), 'turned off, it says nothing of where it was')
  t.absent(fs.existsSync(path.join(dir, 'mcp.sock')))
  await bridge.setRoom(roomId, true)
  const again = JSON.parse(await fs.promises.readFile(address, 'utf8'))
  t.not(again.token, token, 'on again, with a new token')
  await bridge.setRoom(roomId, false)
  t.absent(fs.existsSync(address))
})

test('should read only the shared rooms, through the tools', async (t) => {
  const { account, identity, dir, bridge } = await setup(t)
  const roomId = await design(account)
  const quiet = await account.roomList.addRoom('Quiet', { at: 2 })
  await account.messages.addMessage(quiet, 'Linux secrets', { at: Date.now() })
  const clipId = await account.transfers.startClip(roomId, { kind: 'voice' })
  await account.transfers.addClipChunk(roomId, clipId, b4a.from('opus'))
  await account.transfers.endClip(roomId, clipId, { duration: 2400, waveform: [10, 90] })
  await account.tasks.setVoiceText(roomId, clipId, 'Linux is late')
  await bridge.setRoom(roomId, true)
  const client = await connect(t, dir)
  await client.request('initialize', {
    protocolVersion: '2025-11-25',
    clientInfo: { name: 'Test client' }
  })

  const { result } = await client.request('tools/list')
  t.alike(
    result.tools.map((tool) => tool.name),
    ['list_rooms', 'search', 'list_calls', 'get_call_notes', 'list_decisions', 'list_tasks']
  )
  t.ok(
    result.tools.every((tool) => tool.annotations.readOnlyHint),
    'every tool only reads'
  )
  t.alike(await client.call('list_rooms'), { rooms: [{ roomId, name: 'Design' }] })

  const found = await client.call('search', { query: 'linux' })
  t.alike(
    found.results.map((hit) => [hit.kind, hit.room, hit.from ?? null, hit.moment ?? null]),
    [
      ['message', 'Design', 'Lia', null],
      ['minutes', 'Design', null, null],
      ['minutes', 'Design', null, null],
      ['transcript', 'Design', 'Lia', '0:04']
    ],
    "the message, the minutes and the transcript, never the other room's nor a voice message's transcript"
  )
  t.is(found.more, false)
  t.is((await client.call('search', { query: 'linux', roomId })).results.length, 4)
  await t.exception(client.call('search', { query: 'linux', roomId: quiet }), /not shared/)
  await t.exception(client.call('search', { query: ' ' }), /query must be/)
  await t.exception(client.call('search', { query: 5 }), /query must be/)
  await t.exception(client.call('search', { query: 'x'.repeat(5000) }), /query must be/)
  await t.exception(client.call('list_calls', { roomId: quiet }), /not shared/)

  account.calls.joinCall(roomId)
  const live = account._live.get(roomId)
  await live.call.linking
  const now = live.call.id
  await account.tasks.addSegment(roomId, {
    callId: now,
    startMs: 0,
    endMs: 300,
    text: 'Hello',
    lang: 'en'
  })
  const voice = { callId: now, startMs: 500, endMs: 900, text: 'Oi', lang: 'pt', voice: 2 }
  await account.roomOpen._room(roomId).calls.addVoices([{ ...voice, name: 'Bo' }])
  await account.tasks.markDecision(roomId, { text: 'Ship Linux on Friday' })
  await account.tasks.setTask(roomId, {
    title: 'Write the notes',
    owner: identity.hex,
    due: 'Friday',
    callId: PAST
  })
  await account.tasks.setTask(roomId, { title: 'Book the room', owner: 'Carla', done: true })
  await account.tasks.setTask(roomId, { title: 'Ask the lawyer', owner: 'ab'.repeat(32) })

  const decided = await client.call('search', { query: 'friday', roomId })
  t.alike(
    decided.results.map((hit) => [hit.kind, hit.from, hit.callId]),
    [['decision', 'Lia', now]],
    'a decision, by whom, in its call'
  )
  await account.tasks.addSlide(roomId, { callId: now, startMs: 700, page: 3, text: 'Roadmap' })
  const shown = await client.call('search', { query: 'roadmap', roomId })
  t.alike(
    shown.results.map((hit) => [hit.kind, hit.from, hit.moment, hit.page]),
    [['slide', 'Lia', '0:00', 3]],
    'a slide, by whom, with its page'
  )

  const { calls } = await client.call('list_calls', { roomId })
  t.alike(
    calls.map((call) => [call.callId, call.title, call.endedAt, call.people]),
    [
      [now, '', null, ['Lia']],
      [PAST, 'Beta', calls[1].endedAt, ['Lia']]
    ],
    'the call going on and the one before'
  )
  t.ok(calls[1].endedAt > calls[1].startedAt)

  const going = await client.call('get_call_notes', { roomId, callId: now })
  t.is(going.endedAt, null)
  t.is(going.minutes, null, 'no minutes yet')
  t.alike(
    going.decisions.map((decision) => [decision.by, decision.text]),
    [['Lia', 'Ship Linux on Friday']]
  )
  t.alike(going.transcript, [
    { moment: '0:00', from: 'Lia', text: 'Hello' },
    { moment: '0:00', from: "Bo, at Lia's computer", text: 'Oi' }
  ])
  t.is(going.transcriptCut, false)

  const past = await client.call('get_call_notes', { roomId, callId: PAST })
  t.alike(past.minutes, {
    title: 'Beta',
    summary: 'Linux comes first',
    decisions: ['Linux first'],
    approvedBy: []
  })
  t.alike(past.tasks, [
    { title: 'Write the notes', owner: 'Lia', due: 'Friday', done: false, callId: PAST }
  ])
  t.ok(past.endedAt > past.startedAt)
  await t.exception(client.call('get_call_notes', { roomId, callId: 'x' }), /callId must be/)
  await t.exception(
    client.call('get_call_notes', { roomId, callId: '001700000000000-0a1b2c3d' }),
    /No such call/
  )

  const untitled = await client.call('list_decisions', { roomId })
  t.alike(
    untitled.decisions.map((decision) => [
      decision.callId,
      decision.call,
      decision.by,
      decision.text
    ]),
    [[now, '', 'Lia', 'Ship Linux on Friday']]
  )
  await account.calls.leaveCall(roomId)
  await account.tasks.setMinutes(roomId, { callId: now, minutes: { title: 'Standup' } })
  t.is((await client.call('list_decisions', { roomId })).decisions[0].call, 'Standup')

  const tasks = await client.call('list_tasks', { roomId })
  t.alike(tasks.tasks.map((task) => [task.title, task.owner, task.done]).sort(), [
    ['Ask the lawyer', 'Someone', false],
    ['Book the room', 'Carla', true],
    ['Write the notes', 'Lia', false]
  ])
  t.is((await client.call('list_tasks', { roomId, open: true })).tasks.length, 2)
  await t.exception(client.call('list_tasks', { roomId, open: 'yes' }), /open must be/)

  const state = bridge.state()
  t.alike(
    state.clients.map(({ name, calls }) => [name, calls > 10]),
    [['Test client', true]],
    'the person sees who reads'
  )
  t.alike(state.reads[0], {
    at: state.reads[0].at,
    client: 'Test client',
    tool: 'list_tasks',
    roomId
  })
  for (let i = 0; i < 5; i++) await client.call('list_rooms')
  t.is(bridge.state().reads.length, 20, 'and the last twenty reads')
  t.ok(state.reads.some((read) => read.tool === 'list_rooms' && read.roomId === null))
})

test('should forget a room its person left, so joining again shares nothing', async (t) => {
  const { account, dir, bridge } = await setup(t)
  const roomId = await account.roomList.addRoom('Design', { at: 1 })
  await bridge.setRoom(roomId, true)
  const client = await connect(t, dir)
  t.is((await client.call('list_rooms', {})).rooms.length, 1)
  await account.roomSettings.leaveRoom(roomId)
  const cleared = new Promise((resolve) =>
    bridge.on('change', (state) => state.rooms.length === 0 && resolve())
  )
  bridge.session.emit('update')
  await cleared
  await bridge.queue
  await client.closed
  t.alike(bridge.state().rooms, [], 'no room is shared, so nobody can connect')
  t.absent(fs.existsSync(path.join(dir, 'mcp.json')))
})

test('should keep each identity its own rooms, and close on a sign-out', async (t) => {
  const { account, identity, session, dir, bridge } = await setup(t)
  const roomId = await account.roomList.addRoom('Design', { at: 1 })
  await bridge.setRoom(roomId, true)
  const client = await connect(t, dir)
  t.is((await client.call('list_rooms')).rooms.length, 1)

  const settled = async () => {
    session.emit('identity')
    await bridge.queue
    return bridge.state()
  }
  const other = await newIdentity()
  session.identity = other
  const other_ = await settled()
  t.alike(other_.rooms, [], "another identity shares none of the first one's rooms")
  t.alike(other_.reads, [], "nor sees the first one's reads")
  await client.closed
  t.absent(fs.existsSync(path.join(dir, 'mcp.json')))
  await settled()
  await bridge.off()

  session.identity = identity
  t.alike((await settled()).rooms, [roomId], 'back, it shares what it shared')
  t.ok(fs.existsSync(path.join(dir, 'mcp.json')))

  session.identity = null
  t.alike((await settled()).rooms, [])
  t.absent(fs.existsSync(path.join(dir, 'mcp.json')), 'signed out, nothing listens')

  await fs.promises.writeFile(
    path.join(dir, 'ai-tools', identity.hex, 'rooms.json'),
    '{"rooms":[5,"x"]}'
  )
  session.identity = identity
  t.alike((await settled()).rooms, ['x'], 'only ids are read back')
})

test('should let in only a client that says the token, and not too much of it', async (t) => {
  const { account, dir, bridge } = await setup(t)
  await bridge.setRoom(await account.roomList.addRoom('Design', { at: 1 }), true)

  const wrong = await connect(t, dir, { hello: false })
  wrong.socket.write('f'.repeat(64) + '\nping\n')
  await wrong.closed
  t.pass('a wrong token is cut off')
  const quitter = await connect(t, dir, { hello: false })
  quitter.socket.end()
  await quitter.closed
  t.pass('one that ends before its token is cut off')
  const silent = await connect(t, dir, { hello: false })
  await silent.closed
  t.pass('so is one that says nothing')
  const huge = await connect(t, dir)
  huge.socket.write(b4a.alloc(1024 * 1024 + 1, 'x'))
  await huge.closed
  t.pass('and one line over a megabyte')
  const flood = await connect(t, dir)
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { _meta: MODERN } })
  flood.socket.write('\n' + (ping + '\n').repeat(40))
  await flood.closed
  t.pass('and one that asks too much at once')
  t.alike(bridge.state().clients, [])

  const many = []
  for (let i = 0; i < 8; i++) {
    many.push(await connect(t, dir))
    await many[i].request('ping', { _meta: MODERN })
  }
  const ninth = await connect(t, dir)
  await ninth.closed
  t.pass('eight clients at most')
  t.is(bridge.state().clients.length, 8)
})

test('should relay an MCP client to the running Capy, or say Capy is not there', async (t) => {
  const { account, dir, bridge } = await setup(t)
  const run = () => {
    const stdin = new PassThrough()
    stdin.on('error', noop)
    const said = []
    const warned = []
    const stdout = sink((text) => said.push(...text.split('\n').filter(Boolean)))
    const stderr = { write: (text) => warned.push(text) }
    const exited = new Promise((resolve) =>
      relay(dir, { stdin, stdout, stderr, exit: resolve })
    ).then(async (code) => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      return code
    })
    return { stdin, said, warned, exited }
  }
  const absent = run()
  t.is(await absent.exited, 1)
  t.ok(
    absent.warned[0].startsWith('Capy is not open'),
    'no address: Capy is closed or shares nothing'
  )

  await bridge.setRoom(await account.roomList.addRoom('Design', { at: 1 }), true)
  const live = run()
  live.stdin.write(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { _meta: MODERN } }) + '\n'
  )
  while (live.said.length === 0) await new Promise((resolve) => setTimeout(resolve, 20))
  t.is(JSON.parse(live.said[0]).id, 1, 'its requests reach Capy and the answers come back')
  const done = run()
  done.stdin.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'list_rooms', _meta: MODERN }
    }) + '\n'
  )
  t.is(await done.exited, 0, 'a client that says all and closes its input')
  t.is(JSON.parse(done.said[0]).id, 7, 'still hears its answer')
  await bridge.off()
  t.is(await live.exited, 1, 'it ends when Capy stops serving')
  t.ok(live.warned[0].startsWith('Capy stopped sharing'), 'and says so')

  const address = path.join(dir, 'mcp.json')
  await fs.promises.writeFile(
    address,
    JSON.stringify({ path: path.join(dir, 'gone.sock'), token: 'x' })
  )
  const stale = run()
  t.is(await stale.exited, 1, 'an address nobody answers is Capy closed too')
})

test('should listen on a named pipe without file modes, by a new name each time', async (t) => {
  // a short folder of its own, as a pipe's name is short
  const pipes = '/tmp'
  const { account, dir, bridge } = await setup(t, { pipes })
  const made = []
  t.teardown(async () => {
    for (const address of made) await fs.promises.rm(address, { force: true })
  })
  const roomId = await account.roomList.addRoom('Design', { at: 1 })
  await bridge.setRoom(roomId, true)
  const first = JSON.parse(await fs.promises.readFile(path.join(dir, 'mcp.json'), 'utf8')).path
  made.push(first)
  t.is(path.dirname(first), pipes)
  const client = await connect(t, dir)
  t.alike((await client.call('list_rooms')).rooms, [{ roomId, name: 'Design' }])
  await bridge.off()
  await bridge.setRoom(roomId, true)
  const second = JSON.parse(await fs.promises.readFile(path.join(dir, 'mcp.json'), 'utf8')).path
  made.push(second)
  t.not(second, first, 'nobody can hold its name before it')
})

test('should keep a room off when the socket cannot open', async (t) => {
  const deep = path.join(await t.tmp(), 'x'.repeat(100))
  const { account, bridge } = await setup(t, { dir: deep })
  const roomId = await account.roomList.addRoom('Design', { at: 1 })
  await t.exception(bridge.setRoom(roomId, true), /too deep for AI tools/)
  t.alike(bridge.state().rooms, [], 'not shared, as the switch says')
  const { session } = bridge
  const me = session.identity
  await fs.promises.writeFile(
    path.join(bridge.data, me.hex, 'rooms.json'),
    JSON.stringify({ rooms: [roomId] })
  )
  session.identity = null
  session.emit('identity')
  await bridge.queue
  session.identity = me
  session.emit('identity')
  await bridge.queue
  t.alike(bridge.state().rooms, [], 'a list it cannot serve at start shows as not shared')

  const file = path.join(await t.tmp(), 'a-file')
  await fs.promises.writeFile(file, '')
  const blocked = await setup(t, { dir: file, pipes: '/tmp' })
  const other = await blocked.account.roomList.addRoom('Design', { at: 1 })
  await t.exception(blocked.bridge.setRoom(other, true))
  t.alike(blocked.bridge.state().rooms, [])
  t.is(blocked.bridge.server, null, 'and nothing listens without its address')
})

test('should change only the list of whoever asked', async (t) => {
  const { account, session, bridge } = await setup(t)
  const roomId = await account.roomList.addRoom('Design', { at: 1 })
  const other = await newIdentity()
  const asked = bridge.setRoom(roomId, true)
  session.identity = other
  session.emit('identity')
  await asked
  await bridge.queue
  t.alike(bridge.state().rooms, [], "a switch from before the sign-in is not the new identity's")
  session.identity = null
  session.emit('identity')
  await bridge.off()
  t.alike(bridge.state().rooms, [], 'signed out, there is no list to change')
  session.emit('update')
})

test('should let the window see, share and stop sharing, on a computer only', async (t) => {
  const handler = (mcp) => {
    const written = []
    const handle = createIPCHandler({
      session: {},
      write: (data) => written.push(JSON.parse(data)),
      mcp
    })
    return { written, handle: (message) => handle(JSON.stringify(message)) }
  }
  const phone = handler(null)
  await phone.handle({ type: 'get-ai-tools' })
  t.alike(phone.written, [
    { type: 'error', request: 'get-ai-tools', message: 'AI tools are in Capy for computers' }
  ])
  const calls = []
  const desktop = handler({
    state: () => ({ rooms: ['a'], clients: [], reads: [] }),
    setRoom: (roomId, on) => calls.push(['setRoom', roomId, on]),
    off: () => calls.push(['off'])
  })
  await desktop.handle({ type: 'get-ai-tools' })
  await desktop.handle({ type: 'set-ai-tools-room', roomId: 'a', on: false })
  await desktop.handle({ type: 'ai-tools-off' })
  t.alike(desktop.written, [{ type: 'ai-tools', rooms: ['a'], clients: [], reads: [] }])
  t.alike(calls, [['setRoom', 'a', false], ['off']])
})

function sink(onwrite) {
  return new Writable({
    write(data, cb) {
      onwrite(b4a.toString(data))
      cb(null)
    }
  })
}

function noop() {}
