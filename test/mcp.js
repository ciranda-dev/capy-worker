const test = require('brittle')
const McpSession = require('../workers/lib/mcp')

const META = 'io.modelcontextprotocol/'
const MODERN = { [META + 'protocolVersion']: '2026-07-28', [META + 'clientCapabilities']: {} }
const TOOLS = [{ name: 'echo', inputSchema: { type: 'object' } }]

function session(call = (name, args) => ({ name, args })) {
  const out = []
  const names = []
  const mcp = new McpSession({
    tools: TOOLS,
    call,
    write: (message) => out.push(message),
    named: (name) => names.push(name)
  })
  const send = async (message) => {
    out.length = 0
    await mcp.receive(typeof message === 'string' ? message : JSON.stringify(message))
    return out.slice()
  }
  return { mcp, send, names }
}

const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params })

test('should answer what is not a request with the errors JSON-RPC names', async (t) => {
  const { send } = session()
  for (const line of ['{', '[]', 'null']) {
    const [reply] = await send(line)
    t.is(reply.error.code, -32700, line + ' does not parse as a message')
    t.is(reply.id, null)
  }
  t.alike(await send({ jsonrpc: '2.0', id: 1, result: {} }), [], "a client's response is let be")
  const [wrong] = await send({ jsonrpc: '1.0', id: 2, method: 'ping' })
  t.is(wrong.error.code, -32600)
  t.is(wrong.id, 2)
  const [nameless] = await send({ method: 5 })
  t.is(nameless.error.code, -32600)
  t.is(nameless.id, null)
  t.alike(
    await send({ jsonrpc: '2.0', method: 'notifications/cancelled' }),
    [],
    'no reply to a notification'
  )
})

test('should serve a modern client by the version each request names', async (t) => {
  const { send, names } = session()
  const [early] = await send(request(1, 'tools/list', ['not', 'an', 'object']))
  t.is(early.error.code, -32602, 'no version and no initialize')
  const [before] = await send(request(9, 'ping'))
  t.alike(before.result.resultType, 'complete', 'a ping needs neither')
  t.alike(early.error.data.supported, McpSession.VERSIONS)
  const [old] = await send(
    request(2, 'ping', { _meta: { [META + 'protocolVersion']: '1900-01-01' } })
  )
  t.is(old.error.code, -32022)
  t.alike(old.error.data, { supported: McpSession.VERSIONS, requested: '1900-01-01' })
  const [bare] = await send(
    request(3, 'ping', { _meta: { [META + 'protocolVersion']: '2026-07-28' } })
  )
  t.is(bare.error.code, -32602, 'the latest version needs the client capabilities')

  const meta = { ...MODERN, [META + 'clientInfo']: { name: 'Claude\x07 Code' } }
  const [discover] = await send(request(4, 'server/discover', { _meta: meta }))
  t.alike(discover.result.supportedVersions, McpSession.VERSIONS)
  t.alike(discover.result.capabilities, { tools: {} })
  t.is(discover.result.resultType, 'complete')
  t.is(discover.result._meta[META + 'serverInfo'].name, 'capy')
  t.ok(discover.result.instructions.includes('list_rooms'))
  t.alike(names, ['Claude Code'], 'its name, without control characters')
  await send(request(5, 'ping', { _meta: { ...MODERN, [META + 'clientInfo']: { name: 'Other' } } }))
  t.alike(names, ['Claude Code'], 'and only its first name')

  const [pong] = await send(request(6, 'ping', { _meta: MODERN }))
  t.alike(Object.keys(pong.result).sort(), ['_meta', 'resultType'])
  const [listed] = await send(request(7, 'tools/list', { _meta: MODERN }))
  t.alike(listed.result.tools, TOOLS)
  const [missing] = await send(request(8, 'resources/list', { _meta: MODERN }))
  t.is(missing.error.code, -32601)
})

test('should call a tool and say its errors as the tool result', async (t) => {
  const { send } = session((name, args) => {
    if (args.fail) throw new Error('That room is not shared')
    return { name, args }
  })
  const call = (id, params) => send(request(id, 'tools/call', { ...params, _meta: MODERN }))
  const [ok] = await call(1, { name: 'echo', arguments: { roomId: 'a' } })
  t.alike(ok.result.structuredContent, { name: 'echo', args: { roomId: 'a' } })
  t.alike(JSON.parse(ok.result.content[0].text), ok.result.structuredContent)
  t.is(ok.result.isError, false)
  const [plain] = await call(2, { name: 'echo', arguments: 'x' })
  t.alike(plain.result.structuredContent.args, {}, 'arguments that are no object are none')
  const [failed] = await call(3, { name: 'echo', arguments: { fail: true } })
  t.is(failed.result.isError, true)
  t.alike(failed.result.content, [{ type: 'text', text: 'That room is not shared' }])
  const [unknown] = await call(4, { name: 'write_message' })
  t.is(unknown.error.code, -32602)
  const [odd] = await call(5, { name: { toString: 1, valueOf: 1 } })
  t.is(odd.error.code, -32602, 'a name that is no string')
})

test('should serve a legacy client after initialize', async (t) => {
  const { send, names } = session()
  const [chosen] = await send(
    request(1, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: '\x01' } })
  )
  t.is(chosen.result.protocolVersion, '2025-06-18')
  t.is(chosen.result.serverInfo.name, 'capy')
  t.alike(names, [], 'a name of control characters is no name')
  const [listed] = await send(request(2, 'tools/list'))
  t.ok(listed.result.tools, 'no version needed once initialized')
  for (const asked of ['2026-07-28', '1999-01-01']) {
    const { send: again } = session()
    const [reply] = await again(
      request(1, 'initialize', { protocolVersion: asked, clientInfo: {} })
    )
    t.is(reply.result.protocolVersion, '2025-11-25', asked + ' gets the newest legacy version')
  }
})
