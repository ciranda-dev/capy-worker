// Presence's message keys, for members only (presence.js holds it as this.keys)
const b4a = require('b4a')
const { keyEntryOf, isMessageId } = require('./shred')
const { keyCapOf, provenKey } = require('./presence-proofs')
const { recent } = require('./presence-inbound')

const KEY_BATCH = 128 // ids or keys in one message
// Messages from one connection per KEY_WINDOW; a want dropped is asked again (keyrounds.js)
const KEY_MESSAGES = 64
const KEY_WINDOW = 10000

module.exports = class PresenceKeys {
  constructor(presence) {
    this.presence = presence
  }

  askKeys(ids, peer = null) {
    return this._sendKeyed(peer, ids, (want) => ({ want }))
  }

  sendKeys(entries, peer = null) {
    return this._sendKeyed(peer, entries, (batch) => ({
      keys: batch.map(({ id, secret }) => ({ id, key: b4a.toString(secret, 'hex') }))
    }))
  }

  _sendKeyed(peer, list, message) {
    if (list.length === 0) return 0
    const channels = peer ? [peer] : [...this.presence._keyed]
    let sent = 0
    for (const channel of channels) {
      if (!this.presence._keyed.has(channel) || !this.presence._tells(channel)) continue
      for (let at = 0; at < list.length; at += KEY_BATCH) {
        const batch = list.slice(at, at + KEY_BATCH)
        // a want dropped here is asked again in the next round (keyrounds.js)
        if (!this.presence.messages._sendLarge(channel, 9, message(batch), batch.length * 160)) {
          break
        }
      }
      sent++
    }
    return sent
  }

  _onkeys(message, channel) {
    if (!this.presence.keySecret || !message || typeof message !== 'object') return
    if (!this.presence._trusts(channel)) return
    const socket = channel.userData
    // proofs count too: each costs a signature check
    const now = Date.now()
    const times = recent(this.presence._keyTimes.get(channel), now, KEY_WINDOW)
    this.presence._keyTimes.set(channel, times)
    if (times.length >= KEY_MESSAGES) return
    times.push(now)
    if (typeof message.cap === 'string') {
      if (this.presence._keyed.has(channel)) return
      if (message.cap !== keyCapOf(this.presence.keySecret, socket, !socket.isInitiator)) return
      this.presence._keyed.add(channel)
      this.presence._name(channel, this.presence._nameable(channel))
      if (this.presence.identity) {
        const proof = b4a.toString(this.presence.identity.sign(socket.handshakeHash), 'hex')
        channel.messages[9].send({ key: this.presence.identity.hex, proof })
      }
      if (this.presence._tells(channel)) this.presence.emit('keys-peer', channel)
      return
    }
    if (!this.presence._keyed.has(channel)) return
    if (typeof message.key === 'string') {
      const key = this.presence._identified.has(channel)
        ? null
        : provenKey(message, socket, this.presence.revoked)
      if (key === null) return
      this.presence._remember(channel, 'member', message)
      this.presence._identified.set(channel, key)
      if (!this.presence.budgets._claim(channel)) return
      this.presence._retell(channel)
      if (this.presence._asking !== null) this.presence.callState._sendVoice(channel) // a hidden host hears the ask
      if (this.presence._tells(channel)) this.presence.emit('member', channel, key)
      return
    }
    if (!this.presence._tells(channel)) return
    if (Array.isArray(message.want)) {
      const ids = message.want.slice(0, KEY_BATCH).filter(isMessageId)
      if (ids.length > 0) this.presence.emit('keys-want', ids, channel)
      return
    }
    if (!Array.isArray(message.keys)) return
    const entries = message.keys.slice(0, KEY_BATCH).map(keyEntryOf).filter(Boolean)
    if (entries.length > 0) this.presence.emit('keys', entries, channel)
  }
}
