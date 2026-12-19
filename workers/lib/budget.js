// Local budgets for what a peer sends. An app can't stop another one: all it can do is
// refuse what is past its own bounds. Each budget here is this device's: at most so many things,
// and so many bytes, from one peer in a window of time; what is past it is dropped before any work
// is done on it (no parsing, no signature check, no allocation of a size the peer stated).
//
// Fixed windows, not a list of times: a datagram flood is thousands a second, and a list that is
// filtered on each one would cost more than the datagrams themselves.
class Budget {
  constructor({ count = Infinity, bytes = Infinity, window }) {
    this.count = count
    this.bytes = bytes
    this.window = window
    this.start = -Infinity
    this.used = 0
    this.size = 0
  }

  // Whether one more thing of `size` bytes fits now; counted if it does
  take(size = 0, now = Date.now()) {
    if (now - this.start >= this.window) {
      this.start = now
      this.used = 0
      this.size = 0
    }
    if (this.used >= this.count || this.size + size > this.bytes) return false
    this.used++
    this.size += size
    return true
  }
}

// Work that comes from a peer and runs in the background (a lookup of message keys, keys to
// check): one at a time per peer, and at most `max` waiting. Past that it is dropped, so a peer
// that asks faster than this device answers makes no queue grow. run(fn) → false when dropped
class Serial {
  constructor(max = 4) {
    this.max = max
    this.pending = 0
    this.tail = Promise.resolve()
  }

  run(fn) {
    if (this.pending >= this.max) return false
    this.pending++
    const done = () => {
      this.pending--
    }
    this.tail = this.tail.then(fn).then(done, done)
    return true
  }
}

module.exports = { Budget, Serial }
