// QVAC's loadModel waits for peers with no timeout, so a blocked download sat at 0%
const LOOKING_FOR = 20 * 1000
const GIVE_UP = 120 * 1000

class DownloadWatch {
  constructor({ lookingFor = LOOKING_FOR, giveUp = GIVE_UP } = {}) {
    this.lookingFor = lookingFor
    this.giveUp = giveUp
    this.startedAt = 0
    this.lastByteAt = 0
    this.looking = false
    this.gaveUp = false
  }

  start(now) {
    this.startedAt = now
    this.lastByteAt = now
    this.looking = false
    this.gaveUp = false
  }

  progress(now) {
    if (this.gaveUp) return false
    this.lastByteAt = now
    if (!this.looking) return false
    this.looking = false
    return true
  }

  tick(now) {
    if (this.gaveUp) return null
    const quiet = now - this.lastByteAt
    if (quiet >= this.giveUp) {
      this.gaveUp = true
      this.looking = false
      return 'giveup'
    }
    if (quiet >= this.lookingFor && !this.looking) {
      this.looking = true
      return 'waiting'
    }
    return null
  }

  get any() {
    return this.lastByteAt > this.startedAt
  }
}

const NO_SOURCE =
  "Couldn't reach QVAC's network from here. Check the firewall or try another network."

module.exports = { DownloadWatch, LOOKING_FOR, GIVE_UP, NO_SOURCE }
