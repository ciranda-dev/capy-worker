const { performance } = require('perf_hooks')
const Protomux = require('protomux')

const MAX_IN = 8 * 1024 * 1024
const MAX_WAIT = 60 * 1000
const EVERY = 2000

function watchBacklog(
  swarm,
  {
    maxIn = MAX_IN,
    maxWait = MAX_WAIT,
    every = EVERY,
    now = () => performance.now(),
    onclose = () => {}
  } = {}
) {
  const watched = new Map()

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

  function unwatch(socket) {
    const state = watched.get(socket)
    watched.delete(socket)
    state.off()
  }

  function close(socket, state) {
    unwatch(socket)
    onclose(socket, { received: state.received, waited: Math.round(state.waited) })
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
      if (state.at !== null) state.waited += Math.min(at - state.at, every * 2)
      state.at = at
      if (state.waited > maxWait) close(socket, state)
    }
  }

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
