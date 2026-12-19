const fs = require('fs')
const net = require('net')
const path = require('path')

const CLOSED =
  'Capy is not open, or no room is shared with AI tools. Open Capy, then turn on AI tools in a room’s menu.'

// What `Capy --mcp` runs: the MCP client's stdin and stdout, joined to the running Capy's socket
// (mcp-bridge.js) once the token it wrote has been said
module.exports = function relay(dir, { stdin, stdout, stderr, exit }) {
  let address = null
  try {
    address = JSON.parse(fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8'))
  } catch {
    closed()
    return
  }
  let open = false
  const socket = net.connect(address.path)
  socket.on('connect', () => {
    open = true
    socket.write(address.token + '\n')
    stdin.pipe(socket)
    socket.pipe(stdout)
  })
  socket.on('error', noop)
  socket.on('close', () => {
    if (open) exit(0)
    else closed()
  })

  function closed() {
    stderr.write(CLOSED + '\n')
    exit(1)
  }
}

function noop() {}
