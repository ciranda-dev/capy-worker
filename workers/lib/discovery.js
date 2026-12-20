const { performance } = require('perf_hooks')

// Hyperswarm looks a topic up on join, then every ~10 min: simultaneous joiners miss
const AGAIN = [5000, 20000, 60000]
const MISSING = [10000, 20000, 30000]

function lookAgain(discovery, delays = AGAIN) {
  const timers = delays.map((ms) => {
    const timer = setTimeout(() => {
      discovery.refresh().catch(noop)
    }, ms)
    timer.unref() // A look never keeps a phone's worker from going idle
    return timer
  })
  return () => {
    for (const timer of timers) clearTimeout(timer)
  }
}

class Missing {
  constructor(look, delays = MISSING) {
    this.look = look
    this.delays = delays
    this.next = null
    this.looks = 0
  }

  tick(missing, now = performance.now()) {
    if (!missing) {
      this.next = null
      this.looks = 0
      return
    }
    if (this.next === null) this.next = now + this.delays[0]
    if (now < this.next) return
    this.looks++
    this.next = now + this.delays[Math.min(this.looks, this.delays.length - 1)]
    this.look()
  }
}

function noop() {}

module.exports = { lookAgain, AGAIN, Missing, MISSING }
