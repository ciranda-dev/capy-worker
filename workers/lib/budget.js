const { performance } = require('perf_hooks')

class Budget {
  constructor({ count = Infinity, bytes = Infinity, window }) {
    this.count = count
    this.bytes = bytes
    this.window = window
    this.start = -Infinity
    this.used = 0
    this.size = 0
  }

  take(size = 0, now = performance.now()) {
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
