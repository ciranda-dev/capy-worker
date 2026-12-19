const b4a = require('b4a')

const filesKeys = new Set()
const refused = new Map()
const trackers = new WeakMap()
const loose = new Map()
function holdersOf(store) {
  const tracker = store?.cores
  if (!tracker) return loose
  if (!trackers.has(tracker)) trackers.set(tracker, new Map())
  return trackers.get(tracker)
}

function isFilesCore(core) {
  return !!core?.discoveryKey && filesKeys.has(b4a.toString(core.discoveryKey, 'hex'))
}

function directOnly({ swarm, relayed = () => false }) {
  return (stream) => swarm.connections.has(stream) && !relayed(stream)
}

function gate(core, mayCarry, connections = () => []) {
  filesKeys.add(b4a.toString(core.discoveryKey, 'hex'))
  const id = b4a.toString(core.discoveryKey, 'hex')
  const check = (peer) => {
    if (mayCarry(peer.stream)) return
    // the replicator skips connections it already knows: detach to re-offer
    core.core?.replicator?.detachFrom(peer.protomux)
    peer.channel.close()
    if (!refused.has(id)) refused.set(id, new Set())
    const streams = refused.get(id)
    if (streams.has(peer.stream)) return
    streams.add(peer.stream)
    peer.stream.once?.('close', () => streams.delete(peer.stream))
  }
  core.on('peer-add', check)
  for (const peer of core.peers) check(peer)
  const offer = () => {
    for (const stream of connections()) {
      if (mayCarry(stream) && !core.peers.some((peer) => peer.stream === stream)) {
        refused.get(id)?.delete(stream)
        core.replicate(stream)
      }
    }
  }
  offer.stop = () => {
    core.removeListener('peer-add', check)
    filesKeys.delete(id)
    refused.delete(id)
  }
  return offer
}

function onlyRelayed(core) {
  const streams = refused.get(b4a.toString(core.discoveryKey, 'hex'))
  return !!streams && [...streams].some((stream) => !stream.destroyed)
}

module.exports = { holdersOf, isFilesCore, directOnly, gate, onlyRelayed }
