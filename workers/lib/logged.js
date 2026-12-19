// Work the worker starts and nobody waits for (a refresh on a peer's event, a timer's write, a
// retry) still fails now and then: a room closing under it, a disk that is full. Bare stops the
// whole worker on an uncaught exception or an unhandled rejection, so such work ends here
// instead: said on stderr with what it was (main keeps the tail for a report), never thrown.
// logged('room refresh') is a rejection handler; logged('room refresh', log) says it elsewhere
function logged(label, log = null) {
  return (err) => (log || console.error)(label + ':', err?.message ?? String(err))
}

module.exports = logged
