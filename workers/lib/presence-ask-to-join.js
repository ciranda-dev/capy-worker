// Presence's Ask to join (presence.js holds it as this.joinAsks)
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { verify } = require('./identity')
const { isCallId } = require('./rules')
const { isHex, isIdentityKey } = require('./presence-proofs')
const {
  VERDICTS,
  MAX_VERDICTS,
  NEW_CALL,
  DENY_IDS,
  waitingOf,
  isAskId
} = require('./presence-asking')

const ADMIT = 'capy/call-admit'
const DENY = 'capy/call-deny'

module.exports = class PresenceAskToJoin {
  constructor(presence) {
    this.presence = presence
  }

  setAskToJoin(on) {
    this.presence.askToJoin = on === true && this.presence.secret === null
    this.presence.callState._callChanged()
    this._asksChanged()
  }

  // while Ask to join is on, only hosts and who a host let in, whatever their app says
  _lets(key, state) {
    if (!this.presence.askToJoin) return true
    return this.presence.isHost(key) === true || this.letIn(key, state.callId)
  }

  letIn(key, callId) {
    if (this.presence._admits.has(callId + ' ' + key)) return true
    if (!this.presence.inCall) return false
    for (const call of this.presence._callIds) {
      if (this.presence._admits.has(call + ' ' + key)) return true
    }
    return false
  }

  _admittedTo(key, calls) {
    for (const call of calls) if (this.presence._admits.has(call + ' ' + key)) return true
    return false
  }

  // its hello names it while it asks, so the hosts see who asks
  ask(call = null) {
    if (this.presence.inCall || !this.presence.identity || this.presence.secret !== null) {
      return false
    }
    const asking = call === null ? NEW_CALL : call
    if (!isCallId(asking) && asking !== NEW_CALL) return false
    const shown = this.presence._shown
    this.presence._asking = { call: asking, id: b4a.toString(crypto.randomBytes(8), 'hex') }
    this.presence._echoed.clear()
    for (const channel of this.presence.channels) {
      if (shown !== this.presence._shown) this.presence.hellos._hello(channel)
      this.presence.callState._sendVoice(channel)
    }
    this._askChanged()
    return true
  }

  cancelAsk() {
    if (this.presence._asking === null) return
    const shown = this.presence._shown
    this.presence._asking = null
    this.presence._echoed.clear()
    for (const channel of this.presence.channels) {
      this.presence.callState._sendVoice(channel)
      if (shown !== this.presence._shown) this.presence.hellos._hello(channel)
    }
    this._askChanged()
  }

  // merged calls go with the smaller id: the ask follows it
  _followAsk() {
    const ask = this.presence._asking
    if (ask === null || ask.call === NEW_CALL) return
    const going = this.presence.removals._going()
    if (going.size === 0 || going.has(ask.call)) return
    ask.call = [...going].sort()[0]
    for (const channel of this.presence.channels) this.presence.callState._sendVoice(channel)
  }

  // a denial ends every ask of that person this side sees and their waiting in that call
  answer(key, admit, call = this.presence._callId) {
    if (!this.presence.identity || this.presence.secret !== null || !isCallId(call)) return null
    if (!isIdentityKey(key) || key === this.presence.identity.hex) return null
    const deny = admit ? undefined : this._denyOf(key, call)
    const data = verdictOf(this.presence.topic, call, key, deny)
    const proof = b4a.toString(this.presence.identity.sign(data), 'hex')
    const verdict = { call, key, by: this.presence.identity.hex, proof }
    if (admit) this._keepAdmit(verdict)
    else this._keepDeny({ ...verdict, deny })
    this._answered()
    return this._sendVerdicts(admit ? [verdict] : [], admit ? [] : [{ ...verdict, deny }], null)
  }

  _denyOf(key, call) {
    const ids = this._asksOf(key)
    for (const [channel, state] of this.presence._voice) {
      if (this.presence._who.get(channel) === key && state.callId === call) {
        ids.push(waitingOf(call))
      }
    }
    return denyOf(ids.length > 0 ? ids : [waitingOf(call)])
  }

  _asksOf(key) {
    const ids = []
    for (const [channel, ask] of this.presence._askers) {
      if (this.presence._who.get(channel) === key) ids.push(ask.id)
    }
    return ids
  }

  // a host re-signs its admits for a merged call, for the devices that only know the new id
  _carry(calls, into) {
    if (!this.presence.identity || this.presence.isHost(this.presence.identity.hex) !== true) return
    const carried = []
    for (const one of [...this.presence._admits.values()]) {
      if (!calls.includes(one.call) || this.presence._admits.has(into + ' ' + one.key)) continue
      const proof = this.presence.identity.sign(verdictOf(this.presence.topic, into, one.key))
      const verdict = {
        call: into,
        key: one.key,
        by: this.presence.identity.hex,
        proof: b4a.toString(proof, 'hex')
      }
      this._keepAdmit(verdict)
      carried.push(verdict)
    }
    if (carried.length === 0) return
    this._sendVerdicts(carried, [], null)
    this._answered()
  }

  _keepAdmit(verdict) {
    this.presence._admits.set(verdict.call + ' ' + verdict.key, verdict)
    if (this.presence._admits.size > MAX_VERDICTS) {
      this.presence._admits.delete(this.presence._admits.keys().next().value)
    }
  }

  _keepDeny(verdict) {
    this.presence._denies.delete(verdict.key)
    this.presence._denies.set(verdict.key, { ...verdict, seen: Date.now() })
    if (this.presence._denies.size > MAX_VERDICTS) {
      this.presence._denies.delete(this.presence._denies.keys().next().value)
    }
    // each denial is taken once, so two of them can't go round between devices for ever
    this.presence._denied.add(verdict.call + ' ' + verdict.key + ' ' + verdict.deny.join(','))
    if (this.presence._denied.size > MAX_VERDICTS) {
      this.presence._denied.delete(this.presence._denied.keys().next().value)
    }
    const timer = setTimeout(() => {
      this.presence._denyTimers.delete(timer)
      this._asksChanged()
    }, this.presence.denyFor)
    this.presence._denyTimers.add(timer)
  }

  // a denial goes only to the hosts and to the person it denies
  _sendVerdicts(admits, denies, except) {
    let sent = 0
    for (const channel of this.presence.channels) {
      if (channel === except || !this.presence._tells(channel)) continue
      const key = this.presence._who.get(channel)
      const host = this.presence.isHost(key) === true
      const verdicts = [...admits, ...denies.filter((one) => host || one.key === key)]
      if (verdicts.length === 0) continue
      for (let at = 0; at < verdicts.length; at += VERDICTS) {
        channel.messages[18].send({ verdicts: verdicts.slice(at, at + VERDICTS) })
      }
      sent++
    }
    return sent
  }

  _sendVerdictsTo(channel) {
    if (this.presence._admits.size === 0 && this.presence._denies.size === 0) return
    if (!this.presence._tells(channel)) return
    const going = this.presence.removals._going()
    const key = this.presence._who.get(channel)
    const host = this.presence.isHost(key) === true
    const now = Date.now()
    const live = [
      ...[...this.presence._admits.values()].filter(({ call }) => going.has(call)),
      ...[...this.presence._denies.values()]
        .filter((one) => (host || one.key === key) && now - one.seen < this.presence.denyFor)
        .map(({ seen, ...verdict }) => verdict)
    ]
    for (let at = 0; at < live.length; at += VERDICTS) {
      channel.messages[18].send({ verdicts: live.slice(at, at + VERDICTS) })
    }
  }

  _onverdicts(message, channel) {
    if (!message || !Array.isArray(message.verdicts) || this.presence.secret !== null) return
    const admits = []
    const denies = []
    for (const one of message.verdicts.slice(0, VERDICTS)) {
      if (!one || !isCallId(one.call) || !isIdentityKey(one.key) || !isIdentityKey(one.by)) continue
      if (!isHex(one.proof) || one.by === one.key || this.presence.isHost(one.by) !== true) continue
      const deny = one.deny === undefined ? undefined : one.deny
      if (deny !== undefined && !isDeny(deny)) continue
      if (deny === undefined && this.presence._admits.has(one.call + ' ' + one.key)) continue
      if (
        deny !== undefined &&
        this.presence._denied.has(one.call + ' ' + one.key + ' ' + deny.join(','))
      ) {
        continue
      }
      const data = verdictOf(this.presence.topic, one.call, one.key, deny)
      if (verify(b4a.from(one.proof, 'hex'), data, this.presence.revoked.get(one.by)) !== one.by) {
        continue
      }
      const verdict = { call: one.call, key: one.key, by: one.by, proof: one.proof }
      if (deny === undefined) {
        this._keepAdmit(verdict)
        admits.push(verdict)
      } else {
        this._keepDeny({ ...verdict, deny })
        denies.push({ ...verdict, deny })
      }
    }
    if (admits.length + denies.length === 0) return
    this._sendVerdicts(admits, denies, channel)
    this._answered()
    const ask = this.presence._asking
    if (ask === null) return
    const me = this.presence.identity.hex
    const denied = denies.find((one) => one.key === me && one.deny.includes(ask.id))
    if (denied) {
      this.cancelAsk()
      this.presence.emit('ask', { answer: 'deny', call: denied.call })
      return
    }
    // whether it is the call that goes on is the account's to check (joinCall)
    const admit = admits.find((one) => one.key === me)
    if (admit) this.presence.emit('ask', { answer: 'admit', call: admit.call })
  }

  _answered() {
    this.presence.callState._callChanged()
    this._asksChanged()
  }

  _forgetCalls() {
    if (this.presence._admits.size === 0 && this.presence._denies.size === 0) return
    const going = this.presence.removals._going()
    const now = Date.now()
    const calls = new Set(
      [...this.presence._admits.values(), ...this.presence._denies.values()].map((v) => v.call)
    )
    for (const call of calls) {
      if (going.has(call) || this.presence._asking?.call === call) {
        this.presence._endedAt.delete(call)
        continue
      }
      const since = this.presence._endedAt.get(call)
      if (since === undefined) this.presence._endedAt.set(call, now)
      if (since === undefined || now - since < this.presence.callOver) {
        this._forgetSoon()
        continue
      }
      this.presence._endedAt.delete(call)
      for (const [id, one] of this.presence._admits) {
        if (one.call === call) this.presence._admits.delete(id)
      }
      for (const [key, one] of this.presence._denies) {
        if (one.call === call) this.presence._denies.delete(key)
      }
      for (const id of this.presence._denied) {
        if (id.startsWith(call + ' ')) this.presence._denied.delete(id)
      }
    }
  }

  _forgetSoon() {
    if (this.presence._forgetTimer !== null) return
    this.presence._forgetTimer = setTimeout(() => {
      this.presence._forgetTimer = null
      this._forgetCalls()
    }, this.presence.callOver)
  }

  // someone who waits no more keeps their place in line for ASK_KEPT
  _asksChanged() {
    const asks = this.presence.asks
    const seen = JSON.stringify([...asks])
    if (seen !== this.presence._asksSeen) {
      this.presence._asksSeen = seen
      this.presence.emit('asks', asks)
    }
    const now = Date.now()
    for (const [key, since] of this.presence._askSeen) {
      if (asks.has(key) || this._asksOf(key).length > 0) continue
      if (since.gone === null) since.gone = now
      else if (now - since.gone > this.presence.askKept) this.presence._askSeen.delete(key)
    }
    for (const channel of this.presence.channels) {
      if (this._echoOf(channel, asks) !== (this.presence._echoSaid.get(channel) ?? null)) {
        this.presence.callState._sendVoice(channel)
      }
    }
  }

  _echoOf(channel, asks = this.presence.asks) {
    if (!this.presence.identity || this.presence.isHost(this.presence.identity.hex) !== true) {
      return null
    }
    const ask = this.presence._askers.get(channel)
    const key = this.presence._who.get(channel)
    if (!ask || !key || !asks.has(key)) return null
    return ask.id
  }

  _noteAsk(channel, ask) {
    const before = this.presence._askers.get(channel) || null
    if (ask === null) this.presence._askers.delete(channel)
    else this.presence._askers.set(channel, ask)
    const key = this.presence._who.get(channel)
    if (key) this._seeAsk(key)
    if (JSON.stringify(before) !== JSON.stringify(ask)) this._asksChanged()
  }

  _seeAsk(key) {
    const now = Date.now()
    const seen = this.presence._askSeen.get(key)
    if (this._asksOf(key).length > 0) {
      if (!seen || (seen.gone !== null && now - seen.gone > this.presence.askKept)) {
        this.presence._askSeen.set(key, { at: now, gone: null })
      } else {
        seen.gone = null
      }
    } else if (seen && seen.gone === null) {
      seen.gone = now
    }
  }

  _askChanged() {
    const heard = this.presence._asking !== null && this.presence.askHeard
    if (heard === this.presence._heardSeen) return
    this.presence._heardSeen = heard
    if (this.presence._asking !== null) {
      this.presence.emit('ask', { answer: null, call: this.presence._asking.call })
    }
  }
}

// Signed over the room, the call and the person (and a denial's asks), so it can't be moved
function verdictOf(topic, call, key, deny) {
  const room = b4a.toString(topic, 'hex')
  if (deny === undefined) return b4a.from(`${ADMIT}\n${room}\n${call}\n${key}`)
  return b4a.from(`${DENY}\n${room}\n${call}\n${key}\n${deny.join(',')}`)
}

function denyOf(ids) {
  return [...new Set(ids)].sort().slice(0, DENY_IDS)
}

function isDeny(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > DENY_IDS) return false
  return value.every((id, i) => isAskId(id) && (i === 0 || value[i - 1] < id))
}
