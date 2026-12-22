const { performance } = require('perf_hooks')
const logged = require('./logged')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const Presence = require('./presence')
const { ignoresLimit } = require('./seats')
const { wireKeys } = require('./keyrounds')
const { talkOf } = require('./talk')
const { worst } = require('./quality')
const { may, runs } = require('./roles')
const { obeysErase } = require('./secure')
const { MAX_TALK_INTERVALS } = require('./rules')
const { MAX_CALL_MS, callStates, currentCall, huddleOf } = require('./account-call')
const { noop } = require('./account-store')

const JOIN_EARLY = 10 * 60 * 1000
const PRESENCE_SECRET = b4a.from('capy/presence-secret')
const KEYS_SECRET = b4a.from('capy/message-keys')

module.exports = class AccountCallState {
  constructor(account) {
    this.account = account
  }

  _watchPeers(id, room, live, members = null) {
    const secure = room.secure
    const presence = new Presence(secure ? room.net : this.account.swarm, {
      identity: this.account.identity,
      visible: this.account.showsOnline,
      members,
      capacity: secure ? room.settings.capacity : 0,
      secret: secure ? crypto.hash([PRESENCE_SECRET, room.base.encryptionKey]) : null,
      keySecret: crypto.hash([KEYS_SECRET, room.base.encryptionKey]),
      blocked: this.account.contactBook._blockedIn(live),
      banned: this.account.contactBook._bannedIn(live),
      revoked: live.revoked,
      relayed: this.account.relayed
    })
    live.asking = wireKeys(room, presence)
    presence.on('keys-peer', (peer) => {
      if (this.account.bigFiles && !room.secure) {
        this.account.bigFiles.admit(room.hex, peer.userData)
      }
    })
    if (!secure) {
      presence.on('member', (peer, key) => {
        if (this.account.contactBook._blockedIn(live).has(key)) return
        this.account.knownPeers.seen(id, peer.userData.remotePublicKey, key)
      })
      this.account.knownPeers.openRoom(id)
    }
    presence.on('erase', (by, reason) => this._onErase(id, live, by, reason))
    presence.on('peers', (count) => this.account.emit('peers', id, count))
    presence.on('online', () => live.push())
    presence.on('statuses', () => live.push())
    presence.hellos.setShown({
      status: this.account.statusSaid,
      meeting: !secure && this.account.inMeeting
    })
    presence.on('typing', (keys) => this.account.emit('typing', id, keys))
    presence.on('audio', (frame) => this.account.emit('audio', id, frame))
    presence.on('screen-audio', (frame) => this.account.emit('screen-audio', id, frame))
    presence.on('video', (frame) => this.account.emit('video', id, frame))
    presence.on('keyframe', (from, track) => this.account.emit('keyframe', id, track))
    presence.on('call', () => this._syncCall(id, live))
    presence.on('end', (key) => this._onEnd(id, live, key))
    presence.on('full', () => {
      Promise.resolve().then(() => {
        if (!live.call || ignoresLimit()) return
        this.account.calls.leaveCall(id).then(noop, noop)
        this.account.emit('call-full', id)
      })
    })
    presence.on('canvas', (message) => {
      if (room.secure) return
      if (message.note !== undefined) return this.account.emit('note-live', id, message)
      if (message.ink !== undefined) return this.account.emit('screen-ink', id, message)
      if (message.ops === undefined) return this.account.emit('canvas-live', id, message)
      room.calls.mayChangeBoard(message.boardId, b4a.from(message.from, 'hex')).then((ok) => {
        if (ok) this.account.emit('canvas-live', id, message)
      }, logged('a live canvas change'))
    })
    presence.on('reaction', (reaction) => this.account.emit('reaction', id, reaction))
    presence.on('control', ({ from, action }) => this._onControl(id, live, from, action))
    presence.mayRemove = (by, key) => runs(this._roleOf(live, by), this._roleOf(live, key))
    presence.isHost = (key) => may.admit(this._roleOf(live, key))
    presence.on('asks', () => this.account.roomSettings._emitAsks(id, live))
    presence.on('ask', (said) => this.account.roomSettings._onAsk(id, live, said))
    presence.on('round', ({ round }) => live.round?.receive(round))
    presence.roundSource = () => (live.round ? live.round.wire() : null)
    presence.on('deck', ({ from, deck }) => live.deck?.receive(deck, from))
    presence.on('deck-want', ({ from, want }) => {
      const view = live.deck?.view
      if (view?.mine && view.deck === want.deck && want.page <= view.pages) {
        this.account.emit('deck-want', id, { from, ...want })
      }
    })
    presence.on('deck-page', ({ from, page }) => {
      const view = live.deck?.view
      if (
        view &&
        !view.mine &&
        view.by === from &&
        view.deck === page.deck &&
        page.page <= view.pages
      ) {
        this.account.emit('deck-page', id, {
          from,
          ...page,
          data: b4a.toString(page.data, 'base64')
        })
      }
    })
    presence.deckSource = () => (live.deck ? live.deck.wire() : null)
    presence.on('breakout', ({ breakout }) => live.breakout?.receive(breakout))
    presence.breakoutSource = () => (live.breakout ? live.breakout.wire() : null)
    presence.hears = (key) => (live.breakout ? live.breakout.hears(key) : true)
    presence.on('line', (line) => {
      if (live.breakout?.on) this.account.emit('breakout-line', id, line)
    })
    presence.on('poll', ({ from, poll }) => live.poll?.receive(from, poll))
    presence.pollSource = () => (live.poll ? live.poll.wire() : null)
    presence.on('question', ({ from, question }) => this.account.qa._relayed(live, from, question))
    presence.open(room.base.discoveryKey)
    return presence
  }

  _emitCall(id, live) {
    const callId = this._callIdOf(live)
    const start = live.call ? live.call.start : currentCall(callStates(live.presence))?.start
    const callMs = callId === null ? null : Date.now() - start
    const mine = this._mineOf(live)
    const unlinked = live.presence.unlinked.size
    this.account.emit(
      'call',
      id,
      this._callOf(live),
      callId,
      callMs,
      live.presence.limit,
      mine,
      unlinked
    )
  }

  _mineOf(live) {
    const now = Date.now()
    return live.presence.mine.map(({ since, speaking, video, screen, recording, huddle }) => ({
      ms: Math.round(now - since),
      speaking,
      video,
      screen,
      recording: recording === true,
      huddle: huddle === true
    }))
  }

  _callIdOf(live) {
    if (live.call) return live.call.id
    return currentCall(callStates(live.presence))?.callId ?? null
  }

  _callOf(live) {
    const now = Date.now()
    const people = []
    const handOf = (at) => (at === null ? null : Math.max(0, Math.round(now - at)))
    const quality = live.presence.quality
    const groupOf = (key) => (live.breakout ? live.breakout.groupOf(key) : null)
    for (const [key, state] of live.presence.call) {
      const { since, speaking, video, screen, recording, studio, voices, huddle, handAt, moveOn } =
        state
      const ms = Math.round(now - since)
      people.push({
        key,
        ms,
        speaking,
        video,
        screen,
        recording,
        studio,
        voices,
        huddle,
        hand: handOf(handAt),
        moveOn: moveOn ?? null,
        me: false,
        quality: quality.get(key) || null,
        group: groupOf(key),
        unheard: live.call ? live.presence.callState.unheard(key) : false
      })
    }
    if (live.call) {
      const { speaking, video, screen, recording, studio, tellsVoices, huddle, handAt } =
        live.presence
      const ms = now - live.call.since
      people.push({
        key: this.account.me,
        ms,
        speaking,
        video,
        screen,
        recording,
        studio,
        voices: tellsVoices,
        huddle,
        hand: handOf(handAt),
        moveOn: live.presence.moveOn,
        me: true,
        quality: worst([...quality.values()]),
        lag: this.account.lastLag,
        group: groupOf(this.account.me),
        audience: live.presence.audience
      })
    }
    return people.sort((a, b) => b.ms - a.ms)
  }

  probeRoom(roomId, shape = null) {
    const live = this.account._live.get(roomId)
    return live && live.presence ? live.presence.prober.probe({ shape }) : null
  }

  _logCall(live) {
    this.account.lastLag = this.account.lag.read()
    if (live.room.secure) return
    const readings = [...live.presence.quality.values()]
    this.account.callLog.add({
      readings,
      sentBytes: live.presence.sentBytes,
      lag: this.account.lastLag
    })
  }

  setCallLoad(busy) {
    this.account.callLog.setBusy(busy)
  }

  setCallFrames(frames) {
    this.account.callLog.setFrames(frames)
  }

  setCallAi(ai) {
    this.account.callLog.setAi(ai)
  }

  _keepKnown(id, live) {
    const out = this.account.contactBook._blockedIn(live)
    this.account.knownPeers.keepOnly(id, (who) => !out.has(who))
  }

  callDiagnostics() {
    return this.account.callLog.summary()
  }

  qualitySummary() {
    const out = []
    for (const live of this.account._live.values()) {
      if (!live.presence || live.room.secure) continue
      for (const reading of live.presence.quality.values()) {
        out.push({
          level: reading.level,
          rtt: reading.rtt,
          lost: reading.lost,
          jitter: reading.jitter,
          relayed: reading.relayed,
          video: reading.video ?? null
        })
      }
    }
    return out
  }

  _syncCall(id, live) {
    this.account.calls._writeDue(id, live).catch(logged('recap'))
    if (live.call) {
      const { tally, heard } = live.call
      const now = Date.now()
      const call = live.presence.call
      const states = callStates(live.presence)
      const current = currentCall(states)
      if (current && current.callId < live.call.id) {
        live.call.id = current.callId
        live.call.start = Math.min(live.call.start, current.start)
        live.calls.add(current.callId)
        live.presence.callState.setCall({
          callId: current.callId,
          start: live.call.start,
          huddle: live.presence.huddle && huddleOf(states, current.callId)
        })
      } else if (live.presence.huddle && !huddleOf(states, live.call.id)) {
        // a call stays a huddle only while everyone in it says so: one that rang never is
        live.presence.callState.setCall({
          callId: live.call.id,
          start: live.call.start,
          huddle: false
        })
      }
      for (const [key, { speaking }] of call) {
        if (!heard.has(key)) tally.join(key)
        if (heard.get(key) !== speaking) tally.speaking(key, speaking, now)
        heard.set(key, speaking)
      }
      for (const key of heard.keys()) {
        if (call.has(key)) continue
        tally.leave(key, now)
        heard.delete(key)
      }
      live.call.peak = Math.max(live.call.peak, call.size + 1)
      live.round?.roster([this.account.me, ...call.keys()])
      live.deck?.roster([this.account.me, ...call.keys()], { yours: live.presence.mine.length })
      live.breakout?.roster(this.account.callTools._saidIn(live))
      live.poll?.roster([this.account.me, ...call.keys()])
      this._link(id, live)
    }
    this._emitCall(id, live)
    this._emitInsights(id, live)
    if (live.left) this._endIfEmpty(id, live).catch(noop)
  }

  async _endIfEmpty(id, live) {
    if (live.call || live.presence.call.size > 0 || live.presence.mine.length > 0) return
    live.left = false
    await this.account.roomSettings._erase(id, { everyone: true, reason: 'ended' })
  }

  _link(id, live) {
    const call = live.call
    if (call.linked === call.id) return
    call.linked = call.id
    const write = async (callId, meeting) => {
      if (await live.room.meetings.getCallMeeting(callId)) return
      const ref = meeting ?? (await this._meetingOn(id, Date.now()))
      if (ref !== null) await live.room.meetings.setCallMeeting({ callId, ...ref })
    }
    call.linking = write(call.id, call.meeting).catch(noop)
  }

  async _meetingOn(roomId, now) {
    const items = await this.account.meetings._occurrencesIn(roomId, now, now + JOIN_EARLY)
    const on = items.find((item) => !item.cancelled)
    return on ? { meetingId: on.meetingId, occurrence: on.occurrence } : null
  }

  async _refreshRoles(live) {
    live.owner = await live.room.getOwner()
    live.roles = live.room.secure ? new Map() : await live.room.people.getRoles()
  }

  _roleOf(live, key) {
    if (key === live.owner) return 'owner'
    return live.roles.get(key) || 'member'
  }

  _onEnd(id, live, key) {
    if (!live.call || !may.run(this._roleOf(live, key))) return
    // a handler can't await: a write that fails (room closing) is let go
    this.account.calls.leaveCall(id).then(noop, noop)
    this.account.emit('call-ended', id, key)
  }

  _onControl(id, live, from, action) {
    if (!live.call || !runs(this._roleOf(live, from), this._roleOf(live, this.account.me))) {
      return
    }
    if (action === 'lower') {
      live.presence.callState.setHand(false)
      this._emitCall(id, live)
    }
    if (action === 'remove') this.account.calls.leaveCall(id).then(noop, noop)
    this.account.emit('call-control', id, { by: from, action })
  }

  _tick(id, live) {
    const call = live.call
    const now = performance.now()
    call.missing.tick(live.presence.unlinked.size > 0, now)
    if (!live.room.secure && now - call.tickedAt >= this.account.talkEvery) {
      call.tickedAt = now
      call.writing = call.writing.then(() => this._writeTalk(live, call)).catch(noop)
    }
    if (call.stale && !call.loading) {
      call.loading = this._loadTalks(live, call)
        .then(() => this._emitInsights(id, live))
        .catch(logged('call insights'))
    }
    this._emitInsights(id, live)
  }

  async _writeTalk(live, call) {
    if (live.room.secure || !this.account.identity) return
    const fresh = call.tally.take(this.account.me, Date.now())
    const sinceStart = (ms) => Math.min(MAX_CALL_MS, Math.max(0, ms - call.start))
    for (let i = 0; i < fresh.length; i += MAX_TALK_INTERVALS) {
      const intervals = fresh
        .slice(i, i + MAX_TALK_INTERVALS)
        .map(([start, end]) => [sinceStart(start), sinceStart(end)])
        .filter(([start, end]) => end > start)
      if (intervals.length === 0) continue
      try {
        await live.room.calls.addTalk({ callId: call.id, intervals })
      } catch {
        call.tally.untake(this.account.me, fresh.length - i)
        return
      }
    }
    call.stale = true
  }

  async _loadTalks(live, call) {
    call.stale = false
    try {
      call.talks = await live.room.calls.getTalks(call.id)
    } catch {
      call.stale = true
    }
    call.loading = null
  }

  _emitInsights(id, live) {
    const call = live.call
    if (!call) return
    const now = Date.now()
    const byKey = new Map()
    if (live.room.secure) {
      for (const [key, intervals] of call.tally.all(now)) byKey.set(key, intervals)
    } else {
      for (const key of call.tally.people.keys()) byKey.set(key, [])
      for (const { key, intervals } of call.talks) {
        const hex = b4a.toString(key, 'hex')
        byKey.set(hex, [...(byKey.get(hex) || []), ...intervals])
      }
    }
    const stats = talkOf(byKey)
    const people = stats.people.map((person) => ({
      key: person.key,
      talkMs: person.talkMs,
      share: person.share,
      interruptions: person.interruptions,
      interrupted: person.interrupted,
      speaking: call.tally.speakingNow(person.key),
      here: call.tally.here(person.key)
    }))
    this.account.emit('insights', id, {
      ms: now - call.start,
      balance: stats.balance,
      people,
      you: call.you,
      shared: !live.room.secure
    })
  }

  _onErase(id, live, by, reason) {
    if (live.erasing || !this._obeys(id, live, by, reason)) return
    this.account.roomSettings._erase(id, { reason }).catch(noop)
  }

  // an erase said in an open room is ignored: reading its space time threw in presence
  _obeys(id, live, by, reason) {
    const space = this.account._spaces.get(id)
    if (!space) return false
    const { eraseAt } = space
    return obeysErase({ by, reason, owner: live.owner, eraseAt, inCall: !!live.call })
  }

  async _refreshSecure(id, live) {
    live.presence.setMembers(await live.room.members.getMemberKeys())
    if (Date.now() >= this.account._spaces.get(id).eraseAt) {
      return { everyone: true, reason: 'timer' }
    }
    for (const { by, reason } of await live.room.details.getErasures()) {
      if (by !== this.account.me && this._obeys(id, live, by, reason)) return { reason }
    }
    return null
  }
}
