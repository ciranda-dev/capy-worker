// Presence's per-identity budgets of what peers send (presence.js holds it as this.budgets)
const { Budget } = require('./budget')
const inbound = require('./presence-inbound')
const { MEDIA_IN, POOL, POOL_CHANNELS, POOLED, scaled, inboundBudgets } = inbound

// A peer reopening the channel would make this side sign a hello each time
const OPENS = { count: 8, window: 10000 }

module.exports = class PresenceBudgets {
  constructor(presence) {
    this.presence = presence
  }

  _identityOf(channel) {
    return this.presence._proven.get(channel) || this.presence._identified.get(channel) || null
  }

  // an identity's budgets are shared by all its channels, so more connections get no more
  _inboundOf(channel, anonymous) {
    const identity = this._identityOf(channel)
    if (identity === null) return anonymous
    const key = this._spenderOf(identity)
    let shared = this.presence._shared.get(key)
    if (!shared) {
      shared = { inbound: inboundBudgets(key === POOLED ? 1 / POOL : 1) }
      this.presence._shared.set(key, shared)
    }
    return shared.inbound
  }

  // past PER_IDENTITY channels of one identity, the next is closed
  _claim(channel) {
    const identity = this._identityOf(channel)
    if (identity === null) return true
    const key = this._spenderOf(identity)
    for (const [other, set] of this.presence._byIdentity) {
      if (other !== key && set.delete(channel) && set.size === 0) this._forgetIdentity(other)
    }
    let set = this.presence._byIdentity.get(key)
    if (!set) this.presence._byIdentity.set(key, (set = new Set()))
    const cap = key === POOLED ? POOL_CHANNELS : this.presence.perIdentity
    if (!set.has(channel) && set.size >= cap) {
      channel.close()
      return false
    }
    set.add(channel)
    clearTimeout(this.presence._identifyTimers.get(channel))
    this.presence._identifyTimers.delete(channel)
    return true
  }

  _unclaim(channel) {
    clearTimeout(this.presence._identifyTimers.get(channel))
    this.presence._identifyTimers.delete(channel)
    for (const [key, set] of this.presence._byIdentity) {
      if (set.delete(channel) && set.size === 0) this._forgetIdentity(key)
    }
  }

  _forgetIdentity(key) {
    this.presence._byIdentity.delete(key)
    this.presence._shared.delete(key)
    this.presence._mediaIn.delete(key)
    // the tests they asked of this side stay counted: leaving resets nothing
  }

  // in a room with a key to prove, a channel that says nobody in identifyFor is closed
  _awaitIdentity(channel) {
    if (this.presence.keySecret === null || !this.presence.identifyFor) return
    const timer = setTimeout(() => {
      this.presence._identifyTimers.delete(channel)
      if (this._identityOf(channel) === null && this.presence.channels.has(channel)) {
        channel.close()
      }
    }, this.presence.identifyFor)
    if (timer.unref) timer.unref()
    this.presence._identifyTimers.set(channel, timer)
  }

  _mediaBudget(channel) {
    const key = this._spenderOf(this.presence._who.get(channel))
    let budget = this.presence._mediaIn.get(key)
    if (!budget) {
      const times = key === POOLED ? POOL : 1
      budget = {
        audio: new Budget(scaled(MEDIA_IN.audio, times)),
        fragments: new Budget(scaled(MEDIA_IN.fragments, times)),
        partials: new Budget(scaled(MEDIA_IN.partials, times)),
        camera: new Budget(scaled(MEDIA_IN.frames, times)),
        screen: new Budget(scaled(MEDIA_IN.frames, times))
      }
      this.presence._mediaIn.set(key, budget)
    }
    return budget
  }

  _spenderOf(key) {
    if (this.presence.admitted === null || this.presence.admitted.has(key)) return key
    return POOLED
  }

  setAdmitted(admitted) {
    this.presence.admitted = admitted
    for (const channel of [...this.presence.channels]) this._claim(channel)
  }

  _opensOf(socket) {
    let budget = this.presence._opens.get(socket)
    if (!budget) this.presence._opens.set(socket, (budget = new Budget(OPENS)))
    return budget
  }
}
