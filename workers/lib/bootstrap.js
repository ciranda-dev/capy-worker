const fs = require('fs')
const HyperDHT = require('hyperdht')
const { WholeFile } = require('@ciranda/tombstone')
const { redact } = require('./redact')

const MAX_NODES = 16
const MODES = ['public', 'private', 'nearby']
const NODE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/
const CODES = ['invalid-node', 'too-many-nodes', 'no-nodes']

class BootstrapNodes {
  constructor(file, { ping = pingNode } = {}) {
    this.file = file
    this.ping = ping
    this.saved = read(file)
    // HyperDHT takes its bootstrap nodes only when it is made, so a change waits for the next start
    this.active = this.saved
    this._next = this.saved
    this._file = new WholeFile(file, () => JSON.stringify(this._next))
    this._changing = Promise.resolve()
  }

  get bootstrap() {
    return bootstrapOf(this.active)
  }

  status() {
    const { saved, active } = this
    const restart = saved.mode !== active.mode || sorted(saved.nodes) !== sorted(active.nodes)
    return { nodes: saved.nodes, mode: saved.mode, active, restart }
  }

  async add(text) {
    const { mode, nodes } = parse(text)
    await this._change((saved) => {
      const added = [...saved.nodes]
      for (const node of nodes) if (!added.includes(node)) added.push(node)
      if (added.length > MAX_NODES) {
        throw refused('too-many-nodes', `Capy takes up to ${MAX_NODES} bootstrap nodes`)
      }
      return { nodes: added, mode: mode ?? saved.mode }
    })
  }

  async remove(text) {
    const node = nodeOf(text)
    if (!node) throw invalid()
    await this._change((saved) => {
      const nodes = saved.nodes.filter((listed) => listed !== node)
      return { nodes, mode: nodes.length || saved.mode === 'nearby' ? saved.mode : 'public' }
    })
  }

  async test(text) {
    const node = nodeOf(text)
    if (!node) throw invalid()
    return { node, ...(await this.ping(node)) }
  }

  async setMode(mode) {
    if (!MODES.includes(mode)) throw new Error('mode is public, private or nearby')
    await this._change((saved) => {
      if (mode === 'private' && saved.nodes.length === 0) {
        throw refused('no-nodes', 'Add a bootstrap node before you use the private DHT only')
      }
      return { nodes: saved.nodes, mode }
    })
  }

  _change(change) {
    const changed = this._changing.then(async () => {
      this._next = change(this.saved)
      await this._file.save()
      this.saved = this._next
    })
    this._changing = changed.catch(noop)
    return changed
  }
}

// its own DHT: a node that answers joins the routing table of the DHT that asked
async function pingNode(node) {
  const [host, port] = node.split(':')
  const dht = new HyperDHT({ bootstrap: [], ephemeral: true })
  const answer = await dht
    .ready()
    .then(() => dht.ping({ host, port: Number(port) }))
    .then(
      ({ rtt }) => ({ reachable: true, ms: Math.round(rtt) }),
      () => ({ reachable: false, ms: null })
    )
  await dht.destroy()
  return answer
}

function bootstrapOf({ nodes, mode }) {
  // nearby: the nodes found on the local network are added as they are heard
  if (mode === 'nearby') return [...nodes]
  if (nodes.length === 0) return undefined
  return mode === 'private' ? nodes : [...HyperDHT.BOOTSTRAP, ...nodes]
}

function parse(text) {
  const words = typeof text === 'string' ? text.split(/[\s,]+/).filter(Boolean) : []
  const mode = MODES.includes(words[0]) ? words.shift() : null
  const nodes = words.map(nodeOf)
  if (nodes.length === 0 || nodes.includes(null)) throw invalid()
  return { mode, nodes }
}

function nodeOf(text) {
  const parts = NODE.exec(text)?.slice(1).map(Number)
  // 0.x.x.x is no host, and 224 and up are multicast, reserved and broadcast
  if (!parts || parts[0] === 0 || parts[0] >= 224 || parts.slice(1, 4).some((n) => n > 255)) {
    return null
  }
  const port = parts[4]
  if (port < 1 || port > 65535) return null
  return parts.slice(0, 4).join('.') + ':' + port
}

function read(file) {
  const none = { nodes: [], mode: 'public' }
  if (!file) return none
  let data = null
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('bootstrap nodes:', redact(String(err.message)))
    return none
  }
  const nodes = Array.isArray(data?.nodes) ? data.nodes.map(nodeOf) : null
  if (!nodes || nodes.includes(null) || nodes.length > MAX_NODES || !MODES.includes(data.mode)) {
    console.error('bootstrap nodes: the file isn’t what Capy writes, so none are used')
    return none
  }
  return nodes.length || data.mode === 'nearby' ? { nodes, mode: data.mode } : none
}

function sorted(nodes) {
  return [...nodes].sort().join()
}

function invalid() {
  return refused('invalid-node', 'A bootstrap node is IPv4:port, such as 203.0.113.10:49742')
}

function refused(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function noop() {}

module.exports = { BootstrapNodes, bootstrapOf, parse, nodeOf, pingNode, CODES, MAX_NODES }
