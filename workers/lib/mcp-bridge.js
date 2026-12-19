const ReadyResource = require('ready-resource')
const fs = require('fs')
const net = require('net')
const path = require('path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const sodium = require('sodium-universal')
const McpSession = require('./mcp')
const logged = require('./logged')
const { noop } = require('./account-store')
const { TOOLS, run } = require('./mcp-tools')

const ADDRESS = 'mcp.json'
const SOCKET_PATH_MAX = 100
const MAX_LINE = 1024 * 1024
const MAX_QUEUED = 32
const MAX_CLIENTS = 8
const HELLO_WAIT = 5000
const READS_KEPT = 20

// The rooms a person shares with AI tools on this device, and the local socket an MCP client reaches
// them through: it listens only while one room is shared, behind a token it writes for the
// relay (mcp-relay.js), and answers only the read tools of mcp-tools.js
module.exports = class McpBridge extends ReadyResource {
  constructor(session, { dir, data, address, unix = true, helloWait = HELLO_WAIT }) {
    super()
    this.session = session
    this.dir = dir
    this.data = data
    this.address = address
    this.unix = unix
    this.helloWait = helloWait
    this.owner = null
    this.rooms = new Set()
    this.server = null
    this.clients = new Set()
    this.reads = []
    this.queue = Promise.resolve()
    this._onidentity = () => this._serial(() => this._load()).catch(logged('ai tools'))
  }

  async _open() {
    this.session.on('identity', this._onidentity)
    await this._serial(() => this._load())
  }

  async _close() {
    this.session.off('identity', this._onidentity)
    await this._serial(() => this._stop())
  }

  state() {
    return {
      rooms: [...this.rooms],
      clients: [...this.clients].map(({ name, since, calls }) => ({ name, since, calls })),
      reads: this.reads
    }
  }

  async setRoom(roomId, on) {
    if (typeof on !== 'boolean') throw new Error('on must be true or false')
    const room = (await this.session.requireAccount().roomList.getRooms()).find(
      (item) => item.id === roomId
    )
    if (!room) throw new Error('Room not found')
    if (room.secure) throw new Error('A secure room is never shared with AI tools')
    await this._serial(() => this._set([roomId], on))
  }

  async off() {
    await this._serial(() => this._set([...this.rooms], false))
  }

  _serial(fn) {
    const next = this.queue.then(fn)
    this.queue = next.catch(noop)
    return next
  }

  async _load() {
    const owner = this.session.identity?.hex ?? null
    if (owner === this.owner) return
    await this._stop()
    this.owner = owner
    this.rooms = new Set(owner === null ? [] : await readRooms(this._file()))
    await this._sync()
    this._changed()
  }

  async _set(ids, on) {
    for (const id of ids) {
      if (on) this.rooms.add(id)
      else this.rooms.delete(id)
    }
    await writeSecret(this._file(), JSON.stringify({ rooms: [...this.rooms] }))
    await this._sync()
    this._changed()
  }

  _file() {
    return path.join(this.data, this.owner + '.json')
  }

  async _sync() {
    if (this.rooms.size === 0) await this._stop()
    else if (this.server === null) await this._start()
  }

  async _start() {
    const token = b4a.toString(crypto.randomBytes(32), 'hex')
    if (this.unix) await fs.promises.rm(this.address, { force: true })
    const server = net.createServer((socket) => this._accept(socket, token))
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.address, resolve)
    })
    this.server = server
    if (this.unix) await fs.promises.chmod(this.address, 0o600)
    await writeSecret(path.join(this.dir, ADDRESS), JSON.stringify({ path: this.address, token }))
  }

  async _stop() {
    const server = this.server
    if (server === null) return
    this.server = null
    for (const client of this.clients) client.socket.destroy()
    await new Promise((resolve) => server.close(resolve))
    await fs.promises.rm(path.join(this.dir, ADDRESS), { force: true })
    if (this.unix) await fs.promises.rm(this.address, { force: true })
  }

  _accept(socket, token) {
    socket.on('error', noop)
    if (this.clients.size >= MAX_CLIENTS) {
      socket.destroy()
      return
    }
    let pending = b4a.alloc(0)
    let client = null
    const timer = setTimeout(() => socket.destroy(), this.helloWait)
    socket.on('close', () => {
      clearTimeout(timer)
      if (client !== null && this.clients.delete(client)) this._changed()
    })
    socket.on('data', (data) => {
      pending = b4a.concat([pending, data])
      let end = pending.indexOf(10)
      while (end !== -1 && !socket.destroyed) {
        const line = b4a.toString(pending.subarray(0, end)).trim()
        pending = pending.subarray(end + 1)
        if (client === null) {
          clearTimeout(timer)
          if (same(line, token)) client = this._client(socket)
          else socket.destroy()
        } else if (client.queued === MAX_QUEUED) {
          socket.destroy()
        } else if (line) {
          client.queued++
          client.done = client.done
            .then(() => client.session.receive(line))
            .then(() => client.queued--)
        }
        end = pending.indexOf(10)
      }
      if (pending.byteLength > MAX_LINE) socket.destroy()
    })
  }

  _client(socket) {
    const client = { name: '', since: Date.now(), calls: 0, socket, queued: 0 }
    client.done = Promise.resolve()
    client.session = new McpSession({
      tools: TOOLS,
      call: (name, args) => this._call(client, name, args),
      write: (message) => socket.write(JSON.stringify(message) + '\n'),
      named: (name) => {
        client.name = name
        this._changed()
      }
    })
    this.clients.add(client)
    this._changed()
    return client
  }

  async _call(client, name, args) {
    const account = this.session.requireAccount()
    const rooms = await this._shared(account)
    client.calls++
    const roomId = rooms.has(args.roomId) ? args.roomId : null
    this.reads = [{ at: Date.now(), client: client.name, tool: name, roomId }, ...this.reads]
    this.reads.length = Math.min(this.reads.length, READS_KEPT)
    this._changed()
    return await run(account, rooms, name, args)
  }

  // a room left or erased since is no longer shared, so joining it again shares nothing
  async _shared(account) {
    const listed = new Set((await account.roomList.getRooms()).map((room) => room.id))
    const gone = [...this.rooms].filter((id) => !listed.has(id))
    if (gone.length > 0) await this._serial(() => this._set(gone, false))
    return new Set(this.rooms)
  }

  _changed() {
    this.emit('change', this.state())
  }
}

module.exports.addressOf = function addressOf(dir, { tmp, windows }) {
  const id = b4a.toString(crypto.hash(b4a.from(dir)), 'hex').slice(0, 16)
  if (windows) return '\\\\.\\pipe\\capy-mcp-' + id
  const inside = path.join(dir, 'mcp.sock')
  return inside.length <= SOCKET_PATH_MAX ? inside : path.join(tmp, 'capy-mcp-' + id + '.sock')
}

function same(line, token) {
  const given = b4a.from(line)
  const wanted = b4a.from(token)
  return given.byteLength === wanted.byteLength && sodium.sodium_memcmp(given, wanted)
}

async function readRooms(file) {
  try {
    const { rooms } = JSON.parse(await fs.promises.readFile(file, 'utf8'))
    return rooms.filter((id) => typeof id === 'string')
  } catch {
    return []
  }
}

async function writeSecret(file, data) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + '.tmp'
  await fs.promises.writeFile(temp, data, { mode: 0o600 })
  await fs.promises.rename(temp, file)
}
