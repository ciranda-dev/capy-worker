const ReadyResource = require('ready-resource')
const debounce = require('debounceify')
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
// bytes, under the 104 of macOS and the 108 of Linux with their terminator
const SOCKET_PATH_MAX = 100
const MAX_LINE = 1024 * 1024
const MAX_QUEUED = 32
const MAX_CONNECTIONS = 8
const HELLO_WAIT = 5000
const READS_KEPT = 20

// listens only while a room is shared, behind the token in mcp.json that mcp-relay.js says first
module.exports = class McpBridge extends ReadyResource {
  constructor(session, { dir, data, pipes = null, helloWait = HELLO_WAIT }) {
    super()
    this.session = session
    this.dir = dir
    this.data = data
    // Windows: a pipe's name is new each start, so nobody else can hold it first
    this.pipes = pipes
    this.helloWait = helloWait
    this.owner = null
    this.rooms = new Set()
    this.server = null
    this.address = null
    this.sockets = new Set()
    this.clients = new Set()
    this.reads = []
    this.queue = Promise.resolve()
    this._onidentity = () => this._serial(() => this._load()).catch(logged('ai tools'))
    this._prune = debounce(() => this._shared(this.session.requireAccount(), this.owner))
    this._onupdate = () => {
      if (this.rooms.size > 0) this._prune().catch(logged('ai tools'))
    }
  }

  async _open() {
    this.session.on('identity', this._onidentity)
    this.session.on('update', this._onupdate)
    await this._serial(() => this._load())
  }

  async _close() {
    this.session.off('identity', this._onidentity)
    this.session.off('update', this._onupdate)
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
    const account = this.session.requireAccount()
    const owner = account.me
    const room = (await account.roomList.getRooms()).find((item) => item.id === roomId)
    if (!room) throw new Error('Room not found')
    if (room.secure) throw new Error('A secure room is never shared with AI tools')
    await this._serial(() => this._set([roomId], on, owner))
  }

  async off() {
    const owner = this.owner
    await this._serial(() => this._set([...this.rooms], false, owner))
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
    this.reads = []
    this.rooms = new Set(owner === null ? [] : await readRooms(this._file()))
    // what can't be reached is shown as not shared; the list on disk stays for the next start
    await this._sync().catch((err) => {
      this.rooms = new Set()
      logged('ai tools')(err)
    })
    this._changed()
  }

  // owner: whose rooms these are, so a change asked before a sign-in or a sign-out touches no other list
  async _set(ids, on, owner) {
    if (owner === null || owner !== this.owner) return
    const before = new Set(this.rooms)
    for (const id of ids) {
      if (on) this.rooms.add(id)
      else this.rooms.delete(id)
    }
    try {
      await this._save()
      await this._sync()
    } catch (err) {
      this.rooms = before
      await this._save()
      throw err
    }
    this._changed()
  }

  // in the identity's own folder, which Log out and erase removes
  _file() {
    return path.join(this.data, this.owner, 'rooms.json')
  }

  _save() {
    return writeSecret(this._file(), JSON.stringify({ rooms: [...this.rooms] }))
  }

  async _sync() {
    if (this.rooms.size === 0) await this._stop()
    else if (this.server === null) await this._start()
  }

  async _start() {
    const token = b4a.toString(crypto.randomBytes(32), 'hex')
    const address =
      this.pipes === null
        ? path.join(this.dir, 'mcp.sock')
        : path.join(this.pipes, 'capy-mcp-' + b4a.toString(crypto.randomBytes(8), 'hex'))
    if (this.pipes === null && b4a.byteLength(address) > SOCKET_PATH_MAX) {
      throw new Error("Capy's folder is too deep for AI tools: start it with a shorter --storage")
    }
    if (this.pipes === null) await fs.promises.rm(address, { force: true })
    const server = net.createServer({ allowHalfOpen: true }, (socket) =>
      this._accept(socket, token)
    )
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(address, resolve)
    })
    try {
      if (this.pipes === null) await fs.promises.chmod(address, 0o600)
      await writeSecret(path.join(this.dir, ADDRESS), JSON.stringify({ path: address, token }))
    } catch (err) {
      await new Promise((resolve) => server.close(resolve))
      throw err
    }
    this.server = server
    this.address = address
  }

  async _stop() {
    const server = this.server
    if (server === null) return
    this.server = null
    for (const socket of this.sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
    await fs.promises.rm(path.join(this.dir, ADDRESS), { force: true })
    if (this.pipes === null) await fs.promises.rm(this.address, { force: true })
  }

  _accept(socket, token) {
    socket.on('error', noop)
    if (this.sockets.size === MAX_CONNECTIONS) {
      socket.destroy()
      return
    }
    this.sockets.add(socket)
    let pending = b4a.alloc(0)
    let client = null
    const timer = setTimeout(() => socket.destroy(), this.helloWait)
    socket.on('close', () => {
      this.sockets.delete(socket)
      clearTimeout(timer)
      if (client !== null && this.clients.delete(client)) this._changed()
    })
    // the client said all it had to say: it hears the answers still owed, then the end
    socket.on('end', () => {
      if (client === null) socket.destroy()
      else client.done.then(() => socket.end())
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
            .then(() => client.queued--, socket.destroy.bind(socket))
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
    const rooms = await this._shared(account, this.owner)
    client.calls++
    const roomId = rooms.has(args.roomId) ? args.roomId : null
    this.reads = [{ at: Date.now(), client: client.name, tool: name, roomId }, ...this.reads]
    this.reads.length = Math.min(this.reads.length, READS_KEPT)
    this._changed()
    return await run(account, rooms, name, args)
  }

  // a room left or erased is no longer shared, so joining it again shares nothing; one still
  // opening is left out until it is open
  async _shared(account, owner) {
    const listed = new Set((await account.roomList.getRooms()).map((room) => room.id))
    const gone = [...this.rooms].filter((id) => !listed.has(id))
    if (gone.length > 0) await this._serial(() => this._set(gone, false, owner))
    return new Set([...this.rooms].filter((id) => account.rooms.get(id)?.opened))
  }

  _changed() {
    this.emit('change', this.state())
  }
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
