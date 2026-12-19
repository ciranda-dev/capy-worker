// A connection whose other side reads nothing of what this device sends (since 1.0.10
// with documented APIs only). Whatever this device writes to a peer waits until the peer reads
// it: SecretStream's write returns the usual backpressure boolean, and Protomux keeps it as
// `mux.drained` (docs.pears.com/p2p/reference/helpers/protomux/#muxdrained). Hypercore stops
// answering a peer's block requests while the connection is undrained and parks them until it
// drains, so a modified app that keeps asking and never reads would make this side hold more
// and more of its requests. Presence stops sending its large messages to such a connection
// (presence.js, BACKLOG); this is the bound for everything else on it (the rooms' replication,
// the updater), counted in bytes the other side sends, never by reading a library's internals.
//
// The rule, a local refusal: a connection that is undrained here is closed when, since it last
// drained, either the other side has sent this device more than `maxIn` bytes (8 MB), or
// `maxWait` (60 s) of this app running has passed with no drain. An honest peer reads what it
// is sent: a connection drains within seconds even on a slow link, and a download from a peer
// (it sends a lot, this side sends little) leaves this side drained, since it is undrained only
// once it wrote past the stream's buffer. Time asleep doesn't count. This side protects itself
// only: the peer can connect again, and starts over.
//
// Documented APIs only: Hyperswarm's `connections` and 'connection', `Protomux.from(socket)` (the
// mux already on the connection), `mux.drained`, the connection's 'drain', 'data' and 'close'
// events and `destroy()` (SecretStream is a streamx Duplex), and SecretStream's `userData`, the
// field Protomux.from reads, so this never makes a mux nobody asked for.
const Protomux = require('protomux')

const MAX_IN = 8 * 1024 * 1024 // bytes the other side may send while it reads nothing of ours
const MAX_WAIT = 60 * 1000 // ms of the app running a connection may stay undrained
const EVERY = 2000 // ms between looks

// Watches the swarm's connections; returns { check, stop }
function watchBacklog(
  swarm,
  { maxIn = MAX_IN, maxWait = MAX_WAIT, every = EVERY, now = Date.now, onclose = () => {} } = {}
) {
  const watched = new Map() // connection -> { mux, received, waited, at, off }

  // Once a mux is on it (Hypercore, presence and the others take it with Protomux.from in their
  // own 'connection' handlers): the counting listeners come after Protomux's own reader
  function watch(socket) {
    if (watched.has(socket) || socket.destroyed) return
    if (!socket.userData || !Protomux.isProtomux(socket.userData)) return
    const mux = Protomux.from(socket)
    const state = { mux, received: 0, waited: 0, at: null, off: null }
    const ondrain = () => reset(state)
    const ondata = (data) => {
      if (mux.drained) return reset(state)
      if (state.at === null) state.at = now()
      state.received += data.byteLength
      if (state.received > maxIn) close(socket, state)
    }
    const onend = () => unwatch(socket)
    socket.on('data', ondata)
    socket.on('drain', ondrain)
    socket.on('close', onend)
    state.off = () => {
      socket.removeListener('data', ondata)
      socket.removeListener('drain', ondrain)
      socket.removeListener('close', onend)
    }
    watched.set(socket, state)
  }

  // Only ever for a watched connection: its listeners, 'close' with them, go here
  function unwatch(socket) {
    const state = watched.get(socket)
    watched.delete(socket)
    state.off()
  }

  function close(socket, state) {
    unwatch(socket)
    onclose(socket, { received: state.received, waited: state.waited })
    socket.destroy(new Error('The other side reads nothing of what this device sends it'))
  }

  function check() {
    const at = now()
    for (const socket of swarm.connections) watch(socket)
    for (const [socket, state] of watched) {
      if (state.mux.drained) {
        reset(state)
        continue
      }
      // a look that comes late (the computer slept) adds no more than two looks' worth
      if (state.at !== null) state.waited += Math.min(at - state.at, every * 2)
      state.at = at
      if (state.waited > maxWait) close(socket, state)
    }
  }

  // A new connection is watched once its own 'connection' handlers ran (they put the mux on it)
  const onconnection = (socket) => queueMicrotask(() => watch(socket))
  swarm.on('connection', onconnection)
  const timer = setInterval(check, every)
  if (timer.unref) timer.unref()
  return {
    check,
    watched,
    stop() {
      clearInterval(timer)
      swarm.removeListener('connection', onconnection)
      for (const socket of [...watched.keys()]) unwatch(socket)
    }
  }
}

function reset(state) {
  state.received = 0
  state.waited = 0
  state.at = null
}

module.exports = { watchBacklog, MAX_IN, MAX_WAIT, EVERY }
