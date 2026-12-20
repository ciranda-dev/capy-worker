const { performance } = require('perf_hooks')

const WINDOW = 3000
const LEAST = 1000
const STEADY = 0.5
const LONGEST = 24 * 60 * 60

class Rate {
  constructor({ window = WINDOW, least = LEAST, steady = STEADY } = {}) {
    this.window = window
    this.least = least
    this.ratio = steady
    this.samples = []
  }

  add(bytes, now = performance.now()) {
    const last = this.samples[this.samples.length - 1]
    if (last && last[1] === bytes) return
    this.samples.push([now, bytes])
    this._trim(now)
  }

  reset() {
    this.samples.length = 0
  }

  _trim(now) {
    while (this.samples.length > 2 && now - this.samples[1][0] >= this.window) this.samples.shift()
  }

  speed(now = performance.now()) {
    this._trim(now)
    const first = this._first(now)
    const last = this.samples[this.samples.length - 1]
    if (!first || !last || now - first[0] < this.least) return null
    const bytes = last[1] - first[1]
    return bytes > 0 ? Math.round((bytes * 1000) / (now - first[0])) : null
  }

  _first(now) {
    const start = now - this.window
    let first = null
    for (const sample of this.samples) {
      if (sample[0] <= start) first = sample
      else return first || sample
    }
    return first
  }

  read(bytes, size, now = performance.now()) {
    this.add(bytes, now)
    return { speed: this.speed(now), left: this.left(size - bytes, now) }
  }

  left(remaining, now = performance.now()) {
    const speed = this.speed(now)
    if (speed === null || remaining <= 0 || !this.steady(now)) return null
    const seconds = Math.ceil(remaining / speed)
    return seconds <= LONGEST ? seconds : null
  }

  steady(now = performance.now()) {
    this._trim(now)
    const first = this._first(now)
    const last = this.samples[this.samples.length - 1]
    if (!first || !last) return false
    const span = now - first[0]
    if (span < this.least * 2) return false
    const middle = first[0] + span / 2
    let at = first
    for (const sample of this.samples) {
      if (sample[0] > middle) break
      at = sample
    }
    const early = ((at[1] - first[1]) * 1000) / Math.max(1, at[0] - first[0])
    const late = ((last[1] - at[1]) * 1000) / Math.max(1, now - at[0])
    if (early <= 0 || late <= 0) return false
    const value = late / early
    return value >= this.ratio && value <= 1 / this.ratio
  }
}

module.exports = { Rate, WINDOW, LEAST, STEADY, LONGEST }
