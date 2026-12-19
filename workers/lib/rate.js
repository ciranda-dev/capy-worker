// How fast a transfer goes, and how long it has left: measured, never guessed. `add` takes
// the bytes done so far each time they change; the speed is the bytes of the last `window` ms over
// the time they took (it falls to nothing when blocks stop coming, as `now` moves on), and the time
// left is only said when the speed has been steady: the window's second half goes at about the
// speed of its first (within `steady`, a ratio), and the window has run for at least `least` ms.
// Everything else is null, which the view leaves out.
const WINDOW = 3000 // ms of samples the speed is worked out from
const LEAST = 1000 // ms of samples before there is a speed at all
const STEADY = 0.5 // the halves' speeds within this ratio of each other (and 1 / this)
const LONGEST = 24 * 60 * 60 // s: a time left of more than a day is not said

class Rate {
  constructor({ window = WINDOW, least = LEAST, steady = STEADY } = {}) {
    this.window = window
    this.least = least
    this.ratio = steady
    this.samples = [] // [at, bytes], oldest first
  }

  add(bytes, now = Date.now()) {
    const last = this.samples[this.samples.length - 1]
    if (last && last[1] === bytes) return
    this.samples.push([now, bytes])
    this._trim(now)
  }

  reset() {
    this.samples.length = 0
  }

  _trim(now) {
    // one sample before the window stays, so the window is covered from its start
    while (this.samples.length > 2 && now - this.samples[1][0] >= this.window) this.samples.shift()
  }

  // Bytes per second over the window, or null when there is not enough to say
  speed(now = Date.now()) {
    this._trim(now)
    const first = this._first(now)
    const last = this.samples[this.samples.length - 1]
    if (!first || !last || now - first[0] < this.least) return null
    const bytes = last[1] - first[1]
    return bytes > 0 ? Math.round((bytes * 1000) / (now - first[0])) : null
  }

  // The oldest sample inside the window (or the one that covers its start)
  _first(now) {
    const start = now - this.window
    let first = null
    for (const sample of this.samples) {
      if (sample[0] <= start) first = sample
      else return first || sample
    }
    return first
  }

  // The bytes done so far added, and what is measured from them: { speed, left } with the bytes
  // `size` has left, each null when unknown. For a transfer's status
  read(bytes, size, now = Date.now()) {
    this.add(bytes, now)
    return { speed: this.speed(now), left: this.left(size - bytes, now) }
  }

  // Seconds left for `remaining` bytes: only at a steady speed, else null
  left(remaining, now = Date.now()) {
    const speed = this.speed(now)
    if (speed === null || remaining <= 0 || !this.steady(now)) return null
    const seconds = Math.ceil(remaining / speed)
    return seconds <= LONGEST ? seconds : null
  }

  // Whether the speed has been steady: the window ran for 2 `least`, and its halves went at about
  // the same speed
  steady(now = Date.now()) {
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
