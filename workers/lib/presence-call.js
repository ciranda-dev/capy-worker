const { performance } = require('perf_hooks')
const { moveOnOf } = require('./recap')
const { saidOf } = require('./breakout')
const { isCallId } = require('./rules')
const { verdict, seatsOf, holdsOf, ignoresLimit, OLDER_LIMIT } = require('./seats')
const { MEDIA, TRACKS } = require('./presence-datagrams')
const { askOf } = require('./presence-asking')

const MAX_CALL = 7 * 24 * 60 * 60 * 1000

module.exports = class PresenceCall {
  constructor(presence) {
    this.presence = presence
  }

  joinCall({ callId = null, start = Date.now(), knows = false, huddle = false } = {}) {
    if (this.presence.inCall) return
    this.presence._asking = null
    this.presence._echoed.clear()
    this.presence._heardSeen = false
    this.presence._knows = knows === true
    this.presence._huddle = huddle === true
    const shown = this.presence._shown
    this.presence._before = new Set(this.presence.call.keys())
    this.presence._callSince = Date.now()
    this.presence._callId = callId
    this.presence._callIds = new Set(callId === null ? [] : [callId])
    this.presence._callStart = Math.min(start, this.presence._callSince)
    this.presence._settled = !this.presence.identity
    this.presence._takes = { camera: null, screen: null }
    if (shown !== this.presence._shown) {
      for (const channel of this.presence.channels) this.presence.hellos._hello(channel)
    }
    this.presence._seatsSaid = null
    this._callChanged()
  }

  leaveCall() {
    if (!this.presence.inCall) return
    const shown = this.presence._shown
    this.presence._callSince = null
    this.presence._callId = null
    this.presence._callIds = new Set()
    this.presence._callStart = null
    this.presence._speaking = false
    this.presence._video = false
    this.presence._screen = false
    this.presence._recording = false
    this.presence._studio = false
    this.presence._tellsVoices = false
    this.presence._handAt = null
    this.presence._moveOn = null
    this.presence._group = null
    this.presence._settled = true
    this.presence._knows = false
    this.presence._huddle = false
    this.presence._takes = { camera: null, screen: null }
    for (const channel of this.presence.channels) {
      this._sendVoice(channel)
      if (shown !== this.presence._shown) this.presence.hellos._hello(channel)
    }
    this._callChanged()
  }

  // someone else started the same call a moment earlier: everyone goes with the smaller id
  setCall({ callId, start, huddle = this.presence._huddle }) {
    if (!this.presence.inCall) return
    const before = [...this.presence._callIds]
    this.presence._callId = callId
    this.presence._huddle = huddle === true
    this.presence._callIds.add(callId)
    this.presence._callStart = Math.min(start, this.presence._callStart)
    for (const channel of this.presence.channels) this._sendVoice(channel)
    this.presence.joinAsks._carry(before, callId)
  }

  setSpeaking(speaking) {
    if (!this.presence.inCall || this.presence._speaking === speaking) return
    this.presence._speaking = speaking
    for (const channel of this.presence.channels) this._sendVoice(channel)
  }

  setVideo(video) {
    if (!this.presence.inCall || this.presence._video === video) return
    this.presence._video = video
    for (const channel of this.presence.channels) this._sendVoice(channel)
  }

  setScreen(screen) {
    if (!this.presence.inCall || this.presence._screen === screen) return
    this.presence._screen = screen
    for (const channel of this.presence.channels) this._sendVoice(channel)
  }

  setRecording(recording) {
    if (!this.presence.inCall || this.presence._recording === recording) return
    this.presence._recording = recording
    for (const channel of this.presence.channels) this._sendVoice(channel)
  }

  setStudio(studio) {
    if (!this.presence.inCall || this.presence._studio === studio) return
    this.presence._studio = studio
    for (const channel of this.presence.channels) this._sendVoice(channel)
  }

  setVoices(voices) {
    if (!this.presence.inCall || this.presence._tellsVoices === voices) return
    this.presence._tellsVoices = voices
    for (const channel of this.presence.channels) this._sendVoice(channel)
  }

  setHand(up) {
    if (!this.presence.inCall || this.presence.hand === up) return
    this.presence._handAt = up ? Date.now() : null
    for (const channel of this.presence.channels) this._sendVoice(channel)
  }

  setMoveOn(vote) {
    const next = vote === null ? null : moveOnOf(vote)
    if (!this.presence.inCall || (vote !== null && next === null)) return
    if (JSON.stringify(next) === JSON.stringify(this.presence._moveOn)) return
    this.presence._moveOn = next
    for (const channel of this.presence.channels) this._sendVoice(channel)
  }

  setGroup(group) {
    if (!this.presence.inCall || this.presence.secret !== null) return
    this.presence._group = group
    for (const channel of this.presence.channels) this._sendVoice(channel)
  }

  _sendVoice(channel) {
    if (!this.presence._tells(channel)) return
    const now = Date.now()
    const call = this.presence.inCall ? now - this.presence._callSince : null
    const began = this.presence.inCall ? now - this.presence._callStart : null
    const hand = this.presence._handAt === null ? null : now - this.presence._handAt
    const { _speaking: speaking, _video: video, _screen: screen, _callId: callId } = this.presence
    const state = {
      call,
      speaking,
      video,
      screen,
      recording: this.presence._recording,
      callId,
      began,
      hand
    }
    if (this.presence._studio) state.studio = true
    if (this.presence._tellsVoices) state.voices = true
    if (this.presence._huddle) state.huddle = true
    if (this.presence.inCall) state.media = MEDIA
    if (this.presence._group) state.group = this.presence._group
    if (this.presence.inCall && this.presence._moveOn) state.moveOn = this.presence._moveOn
    if (this.presence.inCall) {
      const seated = [...this.presence._seats.seated]
      const holds = this.presence._voice.get(channel)?.holds || OLDER_LIMIT
      if (seated.length <= Math.max(OLDER_LIMIT, holds)) state.seats = seated
      state.holds = this.presence.limit
      const takes = this.presence.streams._saidTakes(
        channel,
        this.presence.streams._takesFor(channel)
      )
      if (!takes.camera || !takes.screen) state.takes = takes
      if (this.presence._knows) state.askToJoin = true
    } else if (
      this.presence._asking !== null &&
      this.presence.isHost(this.presence.budgets._identityOf(channel)) === true
    ) {
      state.asking = this.presence._asking.call
      state.askId = this.presence._asking.id
    }
    const echo = this.presence.joinAsks._echoOf(channel)
    if (echo !== null) state.asks = [echo]
    this.presence._echoSaid.set(channel, echo)
    channel.messages[2].send(state)
  }

  _onvoice(state, channel) {
    if (!isVoice(state)) return
    this.presence.hellos._throttled('voice', channel, state, (latest) =>
      this._applyVoice(latest, channel)
    )
  }

  _applyVoice(state, channel) {
    const before = this.presence._voice.get(channel)
    const echoed =
      this.presence._asking !== null &&
      Array.isArray(state.asks) &&
      state.asks.includes(this.presence._asking.id)
    if (echoed) this.presence._echoed.add(channel)
    else this.presence._echoed.delete(channel)
    if (state.call === null) {
      this.presence._voice.delete(channel)
    } else {
      const now = Date.now()
      const callId = state.callId ?? null
      const same = before && before.callId === callId
      const since = before ? before.since : now - state.call
      const start = same ? before.start : now - (state.began ?? state.call)
      const video = state.video === true
      const screen = state.screen === true
      const recording = state.recording === true
      const studio = state.studio === true
      const voices = state.voices === true
      const huddle = state.huddle === true
      const raised = state.hand !== undefined && state.hand !== null
      const handAt = !raised ? null : (before?.handAt ?? now - state.hand)
      const moveOn = moveOnOf(state.moveOn)
      this.presence._voice.set(channel, {
        since,
        speaking: state.speaking,
        video,
        screen,
        recording,
        studio,
        voices,
        huddle,
        callId,
        start,
        handAt,
        moveOn,
        group: this.presence.secret === null ? saidOf(state.group) : null,
        media: mediaOf(state.media),
        seats: seatsOf(state.seats),
        holds: holdsOf(state.holds, Array.isArray(state.seats)),
        takes: takesOf(state.takes),
        knows: state.askToJoin === true
      })
      const key = this.presence._who.get(channel)
      if (key && (state.speaking || before?.speaking)) {
        this.presence._spokeAt.set(key, performance.now())
      }
    }
    this._callChanged()
    this.presence.joinAsks._noteAsk(channel, state.call === null ? askOf(state) : null)
    if (this.presence.askToJoin) this.presence.joinAsks._asksChanged()
    this.presence.joinAsks._askChanged()
    const after = this.presence._voice.get(channel)?.takes
    for (const track of TRACKS) {
      if (before && after && !before.takes[track] && after[track]) {
        this.presence.messages._onkeyframe(channel, track)
      }
    }
    if (!before && state.call !== null) {
      this.presence.messages._sendRoundTo(channel)
      this.presence.messages._sendDeckTo(channel)
      this.presence.messages._sendPollTo(channel)
      this.presence.removals._sendRemovalsTo(channel)
      this.presence.joinAsks._sendVerdictsTo(channel)
      if (this.presence.inCall) this._sendVoice(channel)
    }
  }

  _callChanged() {
    this.presence.joinAsks._followAsk()
    this.presence.joinAsks._forgetCalls()
    const call = this.presence.call
    this.presence._seated = new Set(this.presence._seats.seated)
    this.presence.streams._pickVoices(call)
    const seats = JSON.stringify([...this.presence._seats.seated])
    if (this.presence.inCall && seats !== this.presence._seatsSaid) {
      this.presence._seatsSaid = seats
      for (const channel of this.presence.channels) this._sendVoice(channel)
    }
    if (this.presence.inCall && !this.presence._settled) this._settle()
    const seen = JSON.stringify([
      [...call.keys()].sort().map((key) => [key, call.get(key)]),
      this.presence.mine
    ])
    if (seen === this.presence._callSeen) return
    this.presence._callSeen = seen
    this.presence.emit('call', call)
  }

  _settle() {
    const said = new Map()
    for (const [channel, state] of this.presence._voice) {
      const key = this.presence._who.get(channel)
      if (
        !key ||
        !state.seats ||
        (!this.presence.capacity && state.holds !== this.presence.limit)
      ) {
        continue
      }
      said.set(key, state.seats)
    }
    const me = this.presence.identity.hex
    const seats = this.presence._seats
    const max = this.presence.limit
    const now = Date.now()
    const before = this.presence._before
    const answer = verdict({
      me,
      joinedAt: this.presence._callSince,
      before,
      seats,
      said,
      max,
      now
    })
    if (answer === 'wait') return
    this.presence._settled = true
    if (answer === 'leave') this.presence.emit('full')
  }

  unheard(key) {
    if (!this.presence.inCall) return false
    for (const [channel, state] of this.presence._voice) {
      if (this.presence._who.get(channel) === key && !this._seatsMe(state)) return true
    }
    return false
  }

  _seatsMe(state) {
    if (!state || state.seats === null || !this.presence.identity || ignoresLimit()) return true
    const bound = this.presence.capacity || state.holds
    return state.seats.includes(this.presence.identity.hex) || state.seats.length < bound
  }

  _inCallOn(channel) {
    if (!this.presence._voice.has(channel) || !this.presence._who.has(channel)) return false
    return this.presence._seated.has(this.presence._who.get(channel))
  }

  _media(channel) {
    if (!this._inCallOn(channel)) return false
    if (!this._seatsMe(this.presence._voice.get(channel))) return false
    return (
      this.presence.hears === null || this.presence.hears(this.presence._who.get(channel)) === true
    )
  }
}

function isVoice(state) {
  if (!state || typeof state.speaking !== 'boolean') return false
  if (state.hand !== undefined && state.hand !== null && !isTime(state.hand)) return false
  if (state.video !== undefined && typeof state.video !== 'boolean') return false
  if (state.screen !== undefined && typeof state.screen !== 'boolean') return false
  if (state.recording !== undefined && typeof state.recording !== 'boolean') return false
  if (state.studio !== undefined && typeof state.studio !== 'boolean') return false
  if (state.voices !== undefined && typeof state.voices !== 'boolean') return false
  if (state.huddle !== undefined && typeof state.huddle !== 'boolean') return false
  if (state.callId !== undefined && state.callId !== null && !isCallId(state.callId)) return false
  if (state.began !== undefined && state.began !== null && !isTime(state.began)) return false
  if (state.call === null) return true
  return isTime(state.call)
}

function isTime(ms) {
  return Number.isFinite(ms) && ms >= 0 && ms <= MAX_CALL
}

function mediaOf(media) {
  return Number.isInteger(media) && media > 1 ? media : 1
}

function takesOf(takes) {
  return { camera: takes?.camera !== false, screen: takes?.screen !== false }
}
