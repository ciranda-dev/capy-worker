// A model download's patience. QVAC's registry waits for peers with no timeout of its
// own that Capy can reach (loadModel takes no signal and no peer timeout), so a download behind
// a firewall sat at 0% forever with no reason on screen. This is the part of the answer that
// can be read and tested without the SDK: after a while with no byte, say it's still looking
// for a source; after longer, give up (the worker cancels the SDK's request and tells the
// window why). Time is passed in, so a brittle test runs it in a millisecond.
//
// progress marks a byte seen; tick says what to tell the window now.
const LOOKING_FOR = 20 * 1000 // ms without a byte before "Still looking for the model's source…"
const GIVE_UP = 120 * 1000 // ms without a byte before giving up

class DownloadWatch {
  constructor({ lookingFor = LOOKING_FOR, giveUp = GIVE_UP } = {}) {
    this.lookingFor = lookingFor
    this.giveUp = giveUp
    this.startedAt = 0
    this.lastByteAt = 0
    this.looking = false
    this.gaveUp = false
  }

  // A download begins: the first byte is expected from now
  start(now) {
    this.startedAt = now
    this.lastByteAt = now
    this.looking = false
    this.gaveUp = false
  }

  // A byte (or a percent) arrived; resolves with whether it lifts a "still looking"
  progress(now) {
    if (this.gaveUp) return false
    this.lastByteAt = now
    if (!this.looking) return false
    this.looking = false
    return true
  }

  // 'waiting' the first time it has been quiet that long, 'giveup' the first time it has been
  // quiet too long, null otherwise. Both are said once: the window isn't told again and again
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

  // Whether anything has come at all since it began
  get any() {
    return this.lastByteAt > this.startedAt
  }
}

// The reason a download is given up for, as the window shows it: the step's words
const NO_SOURCE =
  "Couldn't reach QVAC's network from here. Check the firewall or try another network."

module.exports = { DownloadWatch, LOOKING_FOR, GIVE_UP, NO_SOURCE }
