const fs = require('fs')
const net = require('net')
const path = require('path')

const CLOSED =
  'Capy is not open, or no room is shared with AI tools. Open Capy, then turn on AI tools in a room’s menu.'
const STOPPED = 'Capy stopped sharing rooms with AI tools, or let this connection go.'

// what `Capy --mcp` runs: stdin and stdout joined to the bridge socket once its token is said
module.exports = function relay(dir, { stdin, stdout, stderr, exit }) {
  let address = null
  try {
    address = JSON.parse(fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8'))
  } catch {
    closed()
    return
  }
  let open = false
  let said = false
  stdin.on('end', () => (said = true))
  const socket = net.connect(address.path)
  socket.on('connect', () => {
    open = true
    socket.write(address.token + '\n')
    stdin.pipe(socket)
    socket.on('data', (data) => stdout.write(data))
  })
  socket.on('error', noop)
  socket.on('close', () => {
    if (said) exit(0)
    else closed(open ? STOPPED : CLOSED)
  })

  function closed(why = CLOSED) {
    stderr.write(why + '\n')
    exit(1)
  }
}

function noop() {}
