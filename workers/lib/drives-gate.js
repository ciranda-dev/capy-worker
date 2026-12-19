const b4a = require('b4a')

// The discovery keys (hex) of every core of a room's Files this process opened: blind.js keeps
// these off the blind peers whoever hands one to it
const filesKeys = new Set()
// The connections the gate refused, by Files core (discovery key, hex): someone who has the core
// open is connected, but not directly (relayed), which the view says apart from nobody at all
const refused = new Map()
// Which Drives holds each drive's db core (key hex), across the rooms of one Corestore
// (by the store's core tracker, which its namespaces share): its exclusive lock is taken by
// Hyperdrive, so a second Drives asking for the same key is refused at once, decided and claimed
// in one synchronous step before anything waits
const trackers = new WeakMap()
const loose = new Map() // for a Drives with no store's core tracker (a test)
function holdersOf(store) {
  const tracker = store?.cores
  if (!tracker) return loose
  if (!trackers.has(tracker)) trackers.set(tracker, new Map())
  return trackers.get(tracker)
}

function isFilesCore(core) {
  return !!core?.discoveryKey && filesKeys.has(b4a.toString(core.discoveryKey, 'hex'))
}

// The one rule of which connections carry a room's Files: a connection of the swarm's that
// doesn't go through a relay. `relayed(socket)` is network.js's today (Network#relayed); at the
// merge with 13.20 it is that step's check, and nothing else changes
function directOnly({ swarm, relayed = () => false }) {
  return (stream) => swarm.connections.has(stream) && !relayed(stream)
}

// A core of the Files carries nothing on a connection `mayCarry` refuses: its channel there
// closes as it opens. Returns a function that offers the core again to the connections that
// carry it now (a relayed one that went direct), which hands it to the store's replication
function gate(core, mayCarry, connections = () => []) {
  filesKeys.add(b4a.toString(core.discoveryKey, 'hex'))
  const id = b4a.toString(core.discoveryKey, 'hex')
  const check = (peer) => {
    if (mayCarry(peer.stream)) return
    // let go of that connection too, so it can be offered again (Hypercore's replicator keeps a
    // connection it was attached to, and `replicate` skips one it knows)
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
  // A core that turned out not to be a drive's goes back to how the store carries it
  offer.stop = () => {
    core.removeListener('peer-add', check)
    filesKeys.delete(id)
    refused.delete(id)
  }
  return offer
}

// Whether someone with a Files core open is connected to this device only through a relay
// (or another connection the gate refuses) now
function onlyRelayed(core) {
  const streams = refused.get(b4a.toString(core.discoveryKey, 'hex'))
  return !!streams && [...streams].some((stream) => !stream.destroyed)
}

module.exports = { holdersOf, isFilesCore, directOnly, gate, onlyRelayed }
