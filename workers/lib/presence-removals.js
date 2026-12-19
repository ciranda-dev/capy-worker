// Presence's removals from a call (presence.js holds it as this.removals)
const b4a = require('b4a')
const { verify } = require('./identity')
const { isCallId } = require('./rules')
const { isHex, isIdentityKey } = require('./presence-proofs')

const REMOVALS = 16 // in one message
const MAX_REMOVALS = 64 // kept here
const REMOVAL = 'capy/call-remove'

module.exports = class PresenceRemovals {
  constructor(presence) {
    this.presence = presence
  }

  // what the person taken out says of their own call never counts
  _out() {
    const out = new Set()
    if (this.presence._removals.size === 0) return out
    const going = this._going()
    for (const { call, key } of this.presence._removals.values()) if (going.has(call)) out.add(key)
    return out
  }

  _going() {
    if (this.presence.inCall) return this.presence._callIds
    const going = new Set()
    for (const [channel, state] of this.presence._voice) {
      const key = this.presence._who.get(channel)
      if (!key || state.callId === null || this.presence._removals.has(state.callId + ' ' + key)) {
        continue
      }
      going.add(state.callId)
    }
    return going
  }

  isOut(key) {
    return this._out().has(key)
  }

  removeFromCall(key) {
    if (
      !this.presence.inCall ||
      !this.presence.identity ||
      this.presence._callId === null ||
      !isIdentityKey(key)
    ) {
      return null
    }
    const call = this.presence._callId
    const data = removalOf(this.presence.topic, call, key)
    const proof = b4a.toString(this.presence.identity.sign(data), 'hex')
    const removal = { call, key, by: this.presence.identity.hex, proof }
    this._keepRemoval(removal)
    this.presence.callState._callChanged()
    return this._sendRemovals([removal], null)
  }

  _sendRemovals(removals, except) {
    let sent = 0
    for (const channel of this.presence.channels) {
      if (channel === except || !this.presence._tells(channel)) continue
      channel.messages[17].send({ removals })
      sent++
    }
    return sent
  }

  _sendRemovalsTo(channel) {
    if (this.presence._removals.size === 0 || !this.presence._tells(channel)) return
    const out = this._out()
    const live = [...this.presence._removals.values()].filter(({ key }) => out.has(key))
    if (live.length > 0) channel.messages[17].send({ removals: live.slice(-REMOVALS) })
  }

  _keepRemoval(removal) {
    this.presence._removals.set(removal.call + ' ' + removal.key, removal)
    if (this.presence._removals.size > MAX_REMOVALS) {
      this.presence._removals.delete(this.presence._removals.keys().next().value)
    }
  }

  // each removal is signed, so it is passed on once from wherever it comes
  _onremovals(message, channel) {
    if (!message || !Array.isArray(message.removals)) return
    const taken = []
    for (const one of message.removals.slice(0, REMOVALS)) {
      if (!one || !isCallId(one.call) || !isIdentityKey(one.key) || !isIdentityKey(one.by)) continue
      if (!isHex(one.proof) || this.presence._removals.has(one.call + ' ' + one.key)) continue
      if (this.presence.mayRemove(one.by, one.key) !== true) continue
      const data = removalOf(this.presence.topic, one.call, one.key)
      if (verify(b4a.from(one.proof, 'hex'), data, this.presence.revoked.get(one.by)) !== one.by) {
        continue
      }
      const removal = { call: one.call, key: one.key, by: one.by, proof: one.proof }
      this._keepRemoval(removal)
      taken.push(removal)
    }
    if (taken.length === 0) return
    this._sendRemovals(taken, channel)
    this.presence.callState._callChanged()
    const me = this.presence.identity?.hex
    for (const { call, key, by } of taken) {
      if (key !== me || !this.presence._callIds.has(call)) continue
      this.presence.emit('control', { from: by, action: 'remove' })
    }
  }
}

// Signed over the room, the call and the person, so it can't be moved to another
function removalOf(topic, call, key) {
  return b4a.from(`${REMOVAL}\n${b4a.toString(topic, 'hex')}\n${call}\n${key}`)
}
