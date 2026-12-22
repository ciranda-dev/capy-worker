const { performance } = require('perf_hooks')
const { canvasLiveOf, isReactionEmoji, isCallControl } = require('./rules')
const { roundOf } = require('./round')
const { wantOf, pageOf } = require('./deck')
const { breakoutOf, lineOf } = require('./breakout')
const { pollOf } = require('./poll')
const { relayOf } = require('./qa')
const { REASONS } = require('./secure')
const { recent, BACKLOG } = require('./presence-inbound')

const TYPING_FOR = 5000
const EVENTS = 8
const EVENT_WINDOW = 2000
const ROUNDS = 12
const BREAKOUTS = 12
const POLLS = 12
const QUESTIONS = 8
const QUESTION_WINDOW = 10000
const DECKS = 12
const WANTS = 24
const WANT_WINDOW = 5000
const PAGES = { count: 24, bytes: 16 * 1024 * 1024, window: 5000 }
const CANVAS = { count: 100, bytes: 512 * 1024, window: 2000 }
const KEYFRAMES = { count: 4, window: 1000 }

module.exports = class PresenceMessages {
  constructor(presence) {
    this.presence = presence
  }

  sendBreakout(breakout) {
    if (!this.presence.inCall || this.presence.secret !== null) return 0
    let sent = 0
    for (const channel of this.presence.channels) {
      if (!this.presence.callState._inCallOn(channel) || !this.presence._tells(channel)) continue
      channel.messages[14].send(breakout)
      sent++
    }
    return sent
  }

  sendLine(text) {
    if (!this.presence.inCall || this.presence.secret !== null) return 0
    let sent = 0
    for (const channel of this.presence.channels) {
      if (!this.presence.callState._inCallOn(channel)) continue
      channel.messages[7].send({ kind: 'line', text })
      sent++
    }
    return sent
  }

  sendRound(round) {
    if (!this.presence.inCall || this.presence.secret !== null) return 0
    let sent = 0
    for (const channel of this.presence.channels) {
      if (!this.presence.callState._inCallOn(channel) || !this.presence._tells(channel)) continue
      channel.messages[10].send(round)
      sent++
    }
    return sent
  }

  sendPoll(poll) {
    if (!this.presence.inCall || this.presence.secret !== null) return 0
    let sent = 0
    for (const channel of this.presence.channels) {
      if (!this.presence.callState._inCallOn(channel) || !this.presence._tells(channel)) continue
      channel.messages[15].send(poll)
      sent++
    }
    return sent
  }

  sendQuestionTo(key, question) {
    if (!this.presence.inCall || this.presence.secret !== null) return 0
    let sent = 0
    for (const channel of this.presence.channels) {
      if (
        this.presence._who.get(channel) !== key ||
        !this.presence.callState._inCallOn(channel) ||
        !this.presence._tells(channel)
      ) {
        continue
      }
      channel.messages[19].send(question)
      sent++
    }
    return sent
  }

  _sendPollTo(channel) {
    if (
      !this.presence.inCall ||
      this.presence.secret !== null ||
      !this.presence.callState._inCallOn(channel)
    ) {
      return
    }
    if (!this.presence._tells(channel)) return
    const poll = this.presence.pollSource ? this.presence.pollSource() : null
    if (poll) channel.messages[15].send(poll)
  }

  _sendRoundTo(channel) {
    if (
      !this.presence.inCall ||
      this.presence.secret !== null ||
      !this.presence.callState._inCallOn(channel)
    ) {
      return
    }
    if (!this.presence._tells(channel)) return
    const round = this.presence.roundSource ? this.presence.roundSource() : null
    if (round) channel.messages[10].send(round)
    const breakout = this.presence.breakoutSource ? this.presence.breakoutSource() : null
    if (breakout) channel.messages[14].send(breakout)
  }

  sendDeck(deck) {
    if (!this.presence.inCall || this.presence.secret !== null) return 0
    let sent = 0
    for (const channel of this.presence.channels) {
      if (!this.presence.callState._inCallOn(channel) || !this.presence._tells(channel)) continue
      channel.messages[11].send(deck)
      sent++
    }
    return sent
  }

  _sendDeckTo(channel) {
    if (
      !this.presence.inCall ||
      this.presence.secret !== null ||
      !this.presence.callState._inCallOn(channel)
    ) {
      return
    }
    if (!this.presence._tells(channel)) return
    const deck = this.presence.deckSource ? this.presence.deckSource() : null
    if (deck) channel.messages[11].send(deck)
  }

  sendDeckTo(key, kind, message) {
    if (!this.presence.inCall || this.presence.secret !== null) return 0
    let sent = 0
    for (const channel of this.presence.channels) {
      if (
        this.presence._who.get(channel) !== key ||
        !this.presence.callState._inCallOn(channel) ||
        !this.presence._tells(channel)
      ) {
        continue
      }
      if (kind === 'page') {
        if (!this._sendLarge(channel, 13, message, message.data?.length || 0)) continue
      } else {
        channel.messages[12].send(message)
        this.presence._askedAt.set(channel, performance.now())
      }
      sent++
    }
    return sent
  }

  _sendLarge(channel, index, message, size) {
    const queued = this.presence._backlog.get(channel) || 0
    if (!channel.drained && queued >= BACKLOG) return false
    if (!channel.messages[index].send(message)) this.presence._backlog.set(channel, queued + size)
    else this.presence._backlog.delete(channel)
    return true
  }

  sendReaction(emoji) {
    if (!this.presence.inCall) return 0
    let sent = 0
    for (const channel of this.presence.channels) {
      if (!this.presence.callState._media(channel)) continue
      channel.messages[7].send({ kind: 'reaction', emoji })
      sent++
    }
    return sent
  }

  sendControl(key, action) {
    let sent = 0
    for (const channel of this.presence.channels) {
      if (this.presence._who.get(channel) !== key) continue
      channel.messages[7].send({ kind: 'control', action, key })
      sent++
    }
    return sent
  }

  requestKeyframe(key, track = 'camera') {
    const message = track === 'screen' ? 5 : 4
    let sent = 0
    for (const channel of this.presence.channels) {
      if (this.presence._who.get(channel) !== key) continue
      channel.messages[message].send(null)
      sent++
    }
    return sent
  }

  sendCanvas(live) {
    if (!this.presence.inCall) return 0
    let sent = 0
    let size = null
    for (const channel of this.presence.channels) {
      if (!this.presence.callState._inCallOn(channel)) continue
      if (size === null) size = JSON.stringify(live).length
      if (this._sendLarge(channel, 6, live, size)) sent++
    }
    return sent
  }

  endCall() {
    for (const channel of this.presence.channels) {
      if (this.presence._tells(channel)) channel.messages[3].send(null)
    }
  }

  sendErase(reason) {
    for (const channel of this.presence.channels) {
      if (this.presence._trusts(channel)) channel.messages[8].send({ reason })
    }
  }

  sendTyping() {
    if (!this.presence.visible || !this.presence.identity) return
    for (const channel of this.presence.channels) {
      if (this.presence._tells(channel)) channel.messages[1].send(null)
    }
  }

  _onkeyframe(channel, track) {
    if (!this.presence.inCall || !this.presence.callState._media(channel)) return
    let tracks = this.presence._keyframeTimes.get(channel)
    if (!tracks) this.presence._keyframeTimes.set(channel, (tracks = new Map()))
    const now = performance.now()
    const times = recent(tracks.get(track), now, KEYFRAMES.window)
    tracks.set(track, times)
    if (times.length >= KEYFRAMES.count) return
    times.push(now)
    this.presence.emit('keyframe', this.presence._who.get(channel), track)
  }

  _oncanvas(message, channel) {
    if (!this.presence.inCall || !this.presence.callState._inCallOn(channel) || !message) return
    const from = this.presence._who.get(channel)
    const now = performance.now()
    const seen = (this.presence._canvasSeen.get(from) || []).filter(
      (m) => now - m.at < CANVAS.window
    )
    this.presence._canvasSeen.set(from, seen)
    const bytes = seen.reduce((sum, m) => sum + m.size, message.size)
    if (seen.length >= CANVAS.count || bytes > CANVAS.bytes) return
    seen.push({ at: now, size: message.size })
    let live
    try {
      live = canvasLiveOf(message.value)
    } catch {
      return
    }
    this.presence.emit('canvas', { from, ...live })
  }

  _oncallevent(event, channel) {
    if (
      !this.presence.inCall ||
      !this.presence.callState._inCallOn(channel) ||
      !event ||
      typeof event !== 'object'
    ) {
      return
    }
    const reaction =
      event.kind === 'reaction' &&
      isReactionEmoji(event.emoji) &&
      this.presence.callState._media(channel)
    const control =
      event.kind === 'control' &&
      isCallControl(event.action) &&
      event.key === this.presence.identity?.hex
    const line = event.kind === 'line' && this.presence.secret === null ? lineOf(event.text) : null
    if (!reaction && !control && line === null) return
    const from = this.presence._who.get(channel)
    const now = performance.now()
    const times = recent(this.presence._eventTimes.get(from), now, EVENT_WINDOW)
    this.presence._eventTimes.set(from, times)
    if (times.length >= EVENTS) return
    times.push(now)
    if (reaction) this.presence.emit('reaction', { from, emoji: event.emoji })
    else if (control) this.presence.emit('control', { from, action: event.action })
    else this.presence.emit('line', { from, text: line })
  }

  _onround(message, channel) {
    if (
      !this.presence.inCall ||
      this.presence.secret !== null ||
      !this.presence.callState._inCallOn(channel)
    ) {
      return
    }
    const round = roundOf(message)
    if (!round) return
    const from = this.presence._who.get(channel)
    const now = performance.now()
    const times = recent(this.presence._roundTimes.get(from), now, EVENT_WINDOW)
    this.presence._roundTimes.set(from, times)
    if (times.length >= ROUNDS) return
    times.push(now)
    this.presence.emit('round', { from, round })
  }

  _ondeck(message, channel) {
    if (!this._canHearDeck(channel) || !message || typeof message !== 'object') return
    const from = this.presence._who.get(channel)
    if (!this._within(this.presence._deckTimes, from, DECKS, EVENT_WINDOW)) return
    this.presence.emit('deck', { from, deck: message })
  }

  _ondeckwant(message, channel) {
    if (!this._canHearDeck(channel)) return
    const want = wantOf(message)
    if (!want) return
    const from = this.presence._who.get(channel)
    if (!this._within(this.presence._wantTimes, from, WANTS, WANT_WINDOW)) return
    this.presence.emit('deck-want', { from, want })
  }

  _ondeckpage(message, channel) {
    if (!this._canHearDeck(channel) || !message) return
    const from = this.presence._who.get(channel)
    const now = performance.now()
    const seen = (this.presence._pageSeen.get(from) || []).filter((m) => now - m.at < PAGES.window)
    this.presence._pageSeen.set(from, seen)
    const bytes = seen.reduce((sum, m) => sum + m.size, message.size)
    if (seen.length >= PAGES.count || bytes > PAGES.bytes) return
    seen.push({ at: now, size: message.size })
    const page = pageOf(message.value)
    if (page) this.presence.emit('deck-page', { from, page })
  }

  _canHearDeck(channel) {
    return (
      this.presence.inCall &&
      this.presence.secret === null &&
      this.presence.callState._inCallOn(channel)
    )
  }

  _within(times, key, count, window) {
    const now = performance.now()
    const list = recent(times.get(key), now, window)
    times.set(key, list)
    if (list.length >= count) return false
    list.push(now)
    return true
  }

  _onbreakout(message, channel) {
    if (
      !this.presence.inCall ||
      this.presence.secret !== null ||
      !this.presence.callState._inCallOn(channel)
    ) {
      return
    }
    const breakout = breakoutOf(message)
    if (!breakout) return
    const from = this.presence._who.get(channel)
    const now = performance.now()
    const times = recent(this.presence._breakoutTimes.get(from), now, EVENT_WINDOW)
    this.presence._breakoutTimes.set(from, times)
    if (times.length >= BREAKOUTS) return
    times.push(now)
    this.presence.emit('breakout', { from, breakout })
  }

  _onpoll(message, channel) {
    if (
      !this.presence.inCall ||
      this.presence.secret !== null ||
      !this.presence.callState._inCallOn(channel)
    ) {
      return
    }
    const from = this.presence._who.get(channel)
    const poll = pollOf(message)
    if (!poll) return
    const now = performance.now()
    const times = recent(this.presence._pollTimes.get(from), now, EVENT_WINDOW)
    this.presence._pollTimes.set(from, times)
    if (times.length >= POLLS) return
    times.push(now)
    this.presence.emit('poll', { from, poll })
  }

  _onquestion(message, channel) {
    if (!this._canHearDeck(channel)) return
    const question = relayOf(message)
    if (!question) return
    const from = this.presence._who.get(channel)
    if (!this._within(this.presence._questionTimes, from, QUESTIONS, QUESTION_WINDOW)) return
    this.presence.emit('question', { from, question })
  }

  _onend(channel) {
    const key = this.presence._who.get(channel)
    if (key) this.presence.emit('end', key)
  }

  _onerase(message, channel) {
    const key = this.presence._who.get(channel)
    if (key && REASONS.includes(message?.reason)) this.presence.emit('erase', key, message.reason)
  }

  _ontyping(channel) {
    const key = this.presence._who.get(channel)
    if (!key) return
    const fresh = !this.presence._typing.has(key)
    clearTimeout(this.presence._typing.get(key))
    this.presence._typing.set(
      key,
      setTimeout(() => this._stopTyping(key), TYPING_FOR)
    )
    if (fresh) this.presence.emit('typing', [...this.presence._typing.keys()])
  }

  _stopTyping(key) {
    if (!this.presence._typing.has(key)) return
    clearTimeout(this.presence._typing.get(key))
    this.presence._typing.delete(key)
    this.presence.emit('typing', [...this.presence._typing.keys()])
  }
}
