// Account's methods for a call's rounds, decks, breakout groups and polls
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

  // The call's round: everyone in it speaks in turn, a few minutes each, in a random order
  // that is the same on every device. Its state lives in the call's presence (round.js): no
  // record, nobody hosts it, and a secure room has none
  startRound(roomId, secs) {
    this._roundOf(roomId).start(secs, [
      ...this.account.roomOpen._liveOf(roomId).presence.call.keys()
    ])
  }

  // Anyone in the call: 'next', 'skip', 'pause', 'resume' or 'stop' (end the round)
  actRound(roomId, action) {
    this._roundOf(roomId).act(action)
  }

  _roundOf(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    if (!live.round) throw new Error('A secure room has no round')
    return live.round
  }

  // This device's copy of the round, from the moment it joins the call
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

  // Presenting a PDF: anyone in the call shows a document page by page, and everyone
  // follows their page or looks ahead. Its state lives in the call's presence (deck.js): no
  // record, nobody hosts it, and a secure room has none. The view renders the pages (the PDF
  // never leaves the presenter's computer) and the worker only carries them: `deckWant` asks the
  // presenter for the image of a page, `deckSend` answers one who asked
  startDeck(roomId, { name, pages }) {
    this._deckOf(roomId).start({ name, pages })
  }

  // The presenter turns to a page
  deckGo(roomId, page) {
    this._deckOf(roomId).go(page)
  }

  // The presenter stops
  stopDeck(roomId) {
    this._deckOf(roomId).stop()
  }

  // Someone looking at the presentation wants a page's image: asked of the presenter
  deckWant(roomId, page) {
    const view = this._deckOf(roomId).view
    if (!view || view.mine) throw new Error('Nobody else is presenting')
    return this.account.roomOpen
      ._liveOf(roomId)
      .presence.messages.sendDeckTo(view.by, 'want', { deck: view.deck, page })
  }

  // The presenter answers a page somebody asked for: { deck, page, width, height, data (base64
  // JPEG) } to `to`, who is in the call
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

  // This device's copy of the presentation, from the moment it joins the call
  _openDeck(id, live) {
    live.deck = new Deck({
      me: this.account.me,
      random: () => b4a.toString(crypto.randomBytes(8), 'hex'),
      onSend: (wire) => live.presence.messages.sendDeck(wire),
      onChange: (view) => this.account.emit('deck', id, view)
    })
    live.deck.roster([this.account.me, ...live.presence.call.keys()], {
      yours: live.presence.mine.length // your other devices, which may present too
    })
  }

  _closeDeck(id, live) {
    if (!live.deck) return
    live.deck.close()
    live.deck = null
    this.account.emit('deck', id, null)
  }

  // Breakout rooms: anyone in the call splits it into groups, `n` of them (mode 'count')
  // or of `n` people (mode 'size'), for `secs` seconds. The groups are drawn from a seed the
  // same on every device, audio and video go only within a group, and the timer, or anyone,
  // brings everyone back. It lives in the call's presence (breakout.js): no record, nobody hosts
  // it, and a secure room has none
  startBreakout(roomId, { mode, n, secs } = {}) {
    const keys = [...this.account.roomOpen._liveOf(roomId).presence.call.keys()]
    this._breakoutOf(roomId).start({ mode, n, secs }, keys)
  }

  // Anyone in the call ends the break for everyone
  endBreakout(roomId) {
    this._breakoutOf(roomId).end()
  }

  // You go to another group of the break
  moveBreakout(roomId, group) {
    this._breakoutOf(roomId).move(group)
  }

  // A line to every group at once, while a break is on; returns how many connections it went to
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

  // This device's copy of the break, from the moment it joins the call. Whom audio and video go
  // to follows it (presence's `hears`), and every tile says its person's group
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

  // The others in the call and the group each one's device says it is in
  _saidIn(live) {
    return new Map([...live.presence.call].map(([key, { group }]) => [key, group ?? null]))
  }

  // The call's polls: a quick poll, a planning poker round or a fist of five. Anyone in
  // the call starts one, votes (and changes the vote until it closes) and closes it; nobody
  // hosts it. The live state is in the call's presence (poll.js) and goes with the call; the
  // result is one signed record under the call, written by every device once it closes. A
  // secure room has none. fields: { kind, question, options?, anon?, ref? }
  startPoll(roomId, fields) {
    const poll = this._pollOf(roomId)
    const call = this.account.roomOpen._liveOf(roomId).call
    poll.start(pollFieldsOf(fields), this.account.tasks._momentOf(call))
  }

  // Your vote, the index of an option (or of a card)
  votePoll(roomId, choice) {
    this._pollOf(roomId).vote(choice)
  }

  // Anyone closes the poll: End, or Reveal when its votes are hidden
  endPoll(roomId) {
    this._pollOf(roomId).end()
  }

  _pollOf(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    if (!live.poll) throw new Error('A secure room has no polls')
    return live.poll
  }

  // This device's copy of the call's poll, from the moment it joins the call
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

  // A call's poll results, in the order they were started: [{ id, kind, question, options, anon,
  // ref, starter, momentMs, tally, votes: [{ key, v }], at, by }]
  async getPolls(roomId, callId) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    const room = this.account.roomOpen._room(roomId)
    if (room.secure) return []
    return pollsView(await room.calls.getPolls(callId))
  }
}
