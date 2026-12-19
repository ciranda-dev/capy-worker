const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const { Round } = require('./round')
const { Deck, pageOf } = require('./deck')
const { Breakout, lineOf } = require('./breakout')
const { Poll, fieldsOf: pollFieldsOf, pollsView } = require('./poll')
const votes = require('./votes')
const { isCallId } = require('./rules')
const { noop } = require('./account-store')

module.exports = class AccountCallTools {
  constructor(account) {
    this.account = account
  }

  startRound(roomId, secs) {
    this._roundOf(roomId).start(secs, [
      ...this.account.roomOpen._liveOf(roomId).presence.call.keys()
    ])
  }

  actRound(roomId, action) {
    this._roundOf(roomId).act(action)
  }

  _roundOf(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    if (!live.round) throw new Error('A secure room has no round')
    return live.round
  }

  _openRound(id, live) {
    live.round = new Round({
      me: this.account.me,
      random: () => b4a.toString(crypto.randomBytes(8), 'hex'),
      onSend: (wire) => live.presence.messages.sendRound(wire),
      onChange: (view) => this.account.emit('round', id, view)
    })
  }

  _closeRound(id, live) {
    if (!live.round) return
    live.round.close()
    live.round = null
    this.account.emit('round', id, null)
  }

  startDeck(roomId, { name, pages }) {
    this._deckOf(roomId).start({ name, pages })
  }

  deckGo(roomId, page) {
    this._deckOf(roomId).go(page)
  }

  stopDeck(roomId) {
    this._deckOf(roomId).stop()
  }

  deckWant(roomId, page) {
    const view = this._deckOf(roomId).view
    if (!view || view.mine) throw new Error('Nobody else is presenting')
    return this.account.roomOpen
      ._liveOf(roomId)
      .presence.messages.sendDeckTo(view.by, 'want', { deck: view.deck, page })
  }

  deckSend(roomId, { to, ...page }) {
    const view = this._deckOf(roomId).view
    if (!view || !view.mine || view.deck !== page.deck) throw new Error('You are not presenting')
    if (typeof to !== 'string') throw new Error('to must be an identity key')
    if (!pageOf(page)) throw new Error('Not a page this app can send')
    return this.account.roomOpen._liveOf(roomId).presence.messages.sendDeckTo(to, 'page', page)
  }

  _deckOf(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    if (!live.deck) throw new Error('A secure room has no presentation')
    return live.deck
  }

  _openDeck(id, live) {
    live.deck = new Deck({
      me: this.account.me,
      random: () => b4a.toString(crypto.randomBytes(8), 'hex'),
      onSend: (wire) => live.presence.messages.sendDeck(wire),
      onChange: (view) => this.account.emit('deck', id, view)
    })
    live.deck.roster([this.account.me, ...live.presence.call.keys()], {
      yours: live.presence.mine.length
    })
  }

  _closeDeck(id, live) {
    if (!live.deck) return
    live.deck.close()
    live.deck = null
    this.account.emit('deck', id, null)
  }

  startBreakout(roomId, { mode, n, secs } = {}) {
    const keys = [...this.account.roomOpen._liveOf(roomId).presence.call.keys()]
    this._breakoutOf(roomId).start({ mode, n, secs }, keys)
  }

  endBreakout(roomId) {
    this._breakoutOf(roomId).end()
  }

  moveBreakout(roomId, group) {
    this._breakoutOf(roomId).move(group)
  }

  breakoutLine(roomId, text) {
    const breakout = this._breakoutOf(roomId)
    const line = lineOf(text)
    if (line === null) throw new Error('A line is 1 to 200 characters')
    if (!breakout.on) throw new Error('There is no break')
    const sent = this.account.roomOpen._liveOf(roomId).presence.messages.sendLine(line)
    this.account.emit('breakout-line', roomId, { from: this.account.me, text: line })
    return sent
  }

  _breakoutOf(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    if (!live.breakout) throw new Error('A secure room has no breakouts')
    return live.breakout
  }

  _openBreakout(id, live) {
    live.breakout = new Breakout({
      me: this.account.me,
      random: () => b4a.toString(crypto.randomBytes(8), 'hex'),
      onSend: (wire) => live.presence.messages.sendBreakout(wire),
      onGroup: (said) => live.presence.callState.setGroup(said),
      onChange: (view) => {
        this.account.emit('breakout', id, view)
        this.account.callState._emitCall(id, live)
      }
    })
    live.breakout.roster(this._saidIn(live))
  }

  _closeBreakout(id, live) {
    if (!live.breakout) return
    live.breakout.close()
    live.breakout = null
    this.account.emit('breakout', id, null)
  }

  _saidIn(live) {
    return new Map([...live.presence.call].map(([key, { group }]) => [key, group ?? null]))
  }

  startPoll(roomId, fields) {
    const poll = this._pollOf(roomId)
    const call = this.account.roomOpen._liveOf(roomId).call
    poll.start(pollFieldsOf(fields), this.account.tasks._momentOf(call))
  }

  votePoll(roomId, choice) {
    this._pollOf(roomId).vote(choice)
  }

  endPoll(roomId) {
    this._pollOf(roomId).end()
  }

  _pollOf(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    if (!live.poll) throw new Error('A secure room has no polls')
    return live.poll
  }

  _openPoll(id, live, callId) {
    live.poll = new Poll({
      me: this.account.me,
      random: () => b4a.toString(crypto.randomBytes(8), 'hex'),
      onSend: (wire) => live.presence.messages.sendPoll(wire),
      onChange: (view) => this.account.emit('poll', id, view),
      onDone: ({ poll, counts, votes }) => {
        const result = {
          callId,
          id: poll.seed,
          kind: poll.kind,
          question: poll.question,
          options: poll.options,
          anon: poll.anon,
          ref: poll.ref,
          starter: poll.by,
          momentMs: poll.ms,
          tally: counts,
          votes
        }
        live.room.calls.setPoll(result).catch(noop)
      }
    })
    live.poll.roster([this.account.me])
  }

  _closePoll(id, live) {
    if (!live.poll) return
    live.poll.close()
    live.poll = null
    this.account.emit('poll', id, null)
  }

  async getPolls(roomId, callId) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    const room = this.account.roomOpen._room(roomId)
    if (room.secure) return []
    return pollsView(await room.calls.getPolls(callId))
  }
}
