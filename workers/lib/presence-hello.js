// Presence's hello and status (presence.js holds it as this.hellos)
const b4a = require('b4a')
const { capOf, keyCapOf, provenKey } = require('./presence-proofs')
const { recent } = require('./presence-inbound')

// Never for how long, which would say when someone left; invisible is a hello that names nobody
const STATUSES = ['active', 'away', 'busy']
// Past these a hello or a voice state waits: each hello costs a signature check
const LIMITS = {
  hello: { count: 8, window: 4000 },
  voice: { count: 10, window: 1000 }
}

module.exports = class PresenceHello {
  constructor(presence) {
    this.presence = presence
  }

  setVisible(visible) {
    this.presence.visible = visible
    for (const channel of this.presence.channels) this._greet(channel)
  }

  setStatus(status) {
    if (!STATUSES.includes(status)) return
    if (status === this.presence.status) return
    this.presence.status = status
    for (const channel of this.presence.channels) this._greet(channel)
  }

  // one hello for both, so going Invisible never says the status it leaves for a moment
  setShown({ visible = this.presence.visible, status = this.presence.status } = {}) {
    const word = STATUSES.includes(status) ? status : this.presence.status
    if (visible === this.presence.visible && word === this.presence.status) return
    this.presence.visible = visible
    this.presence.status = word
    for (const channel of this.presence.channels) this._greet(channel)
  }

  _greet(channel) {
    if (this.presence._tells(channel)) this.presence._told.add(channel)
    this._hello(channel)
    if (this.presence.inCall || this.presence._asking !== null) {
      this.presence.callState._sendVoice(channel)
    }
    this.presence.messages._sendRoundTo(channel)
    this.presence.messages._sendDeckTo(channel)
    this.presence.messages._sendPollTo(channel)
    this.presence.removals._sendRemovalsTo(channel)
    this.presence.joinAsks._sendVerdictsTo(channel)
    if (
      this.presence.keySecret &&
      this.presence._trusts(channel) &&
      !this.presence._keyed.has(channel)
    ) {
      const socket = channel.userData
      channel.messages[9].send({
        cap: keyCapOf(this.presence.keySecret, socket, socket.isInitiator)
      })
    }
  }

  _hello(channel) {
    const socket = channel.userData
    const cap = this.presence.secret
      ? capOf(this.presence.secret, socket, socket.isInitiator)
      : undefined
    if (!this.presence._shown || !this.presence.identity || !this.presence._tells(channel)) {
      channel.messages[0].send({ key: null, proof: null, cap })
      return
    }
    const proof = this.presence.identity.sign(socket.handshakeHash)
    channel.messages[0].send({
      key: this.presence.identity.hex,
      proof: b4a.toString(proof, 'hex'),
      cap,
      // never for how long, which would say when someone left; a secure room says no status
      status: this.presence.secret ? undefined : this.presence.status
    })
  }

  _onhello(hello, channel) {
    this._throttled('hello', channel, hello, (latest) => this._applyHello(latest, channel))
  }

  _applyHello(hello, channel) {
    if (this.presence.secret && !this.presence._trusted.has(channel)) {
      const socket = channel.userData
      if (!hello || hello.cap !== capOf(this.presence.secret, socket, !socket.isInitiator)) return
      this.presence._trusted.add(channel)
      this._greet(channel)
    }
    this.presence._proven.set(channel, provenKey(hello, channel.userData, this.presence.revoked))
    this.presence._remember(channel, 'hello', hello)
    if (!this.presence.budgets._claim(channel)) return
    this.presence._name(channel, this.presence._nameable(channel))
    this._status(channel, hello) // after the name, so it counts
    this.presence._retell(channel)
  }

  _status(channel, hello) {
    const status = hello?.status
    const next = STATUSES.includes(status) ? { status } : null
    const before = this.presence._statuses.get(channel) || null
    if (before && next && before.status === next.status) return
    if (before && !next) {
      this.presence._statuses.delete(channel)
    } else if (next) {
      this.presence._statuses.set(channel, next)
    }
    this._statusesChanged()
  }

  _statusesChanged() {
    const seen = JSON.stringify([...this.presence.statuses.entries()].sort())
    if (seen === this.presence._statusesSeen) return
    this.presence._statusesSeen = seen
    this.presence.emit('statuses', this.presence.statuses)
  }

  // past the limit the latest one waits, applied once the window allows it
  _throttled(kind, channel, value, apply) {
    let slots = this.presence._throttles.get(channel)
    if (!slots) this.presence._throttles.set(channel, (slots = {}))
    const slot = slots[kind] || (slots[kind] = { times: [], held: null })
    const { count, window } = LIMITS[kind]
    const now = Date.now()
    slot.times = recent(slot.times, now, window)
    if (slot.held) {
      slot.held.value = value
      return
    }
    if (slot.times.length >= count) {
      const timer = setTimeout(
        () => {
          const latest = slot.held.value
          slot.held = null
          this._throttled(kind, channel, latest, apply)
        },
        slot.times[0] + window - now
      )
      slot.held = { value, timer }
      return
    }
    slot.times.push(now)
    apply(value)
  }

  _unthrottle(channel) {
    for (const slot of Object.values(this.presence._throttles.get(channel) || {})) {
      if (slot.held) clearTimeout(slot.held.timer)
    }
    this.presence._throttles.delete(channel)
  }
}
