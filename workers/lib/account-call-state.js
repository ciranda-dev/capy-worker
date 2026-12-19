// Account's methods that follow the room's calls from presence: who is in, quality, insights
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
const { MAX_CALL_MS, callStates, currentCall } = require('./account-call')
const { noop } = require('./account-store')

const JOIN_EARLY = 10 * 60 * 1000 // ms before a meeting starts that joining a call is joining it
const PRESENCE_SECRET = b4a.from('capy/presence-secret')
const KEYS_SECRET = b4a.from('capy/message-keys') // what proves a member, for message keys

module.exports = class AccountCallState {
  constructor(account) {
    this.account = account
  }

  // A secure room's presence is on its own network, names only its members (members),
  // holds its capacity in the call, and talks only to peers that have its encryption key
  _watchPeers(id, room, live, members = null) {
    const secure = room.secure
    const presence = new Presence(secure ? room.net : this.account.swarm, {
      identity: this.account.identity,
      // Hidden from the first hello while you're Invisible (the account read the status
      // it keeps before any room opened) or your online status is off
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
    // Message keys: this device's go to the members online, what a member's connection asks
    // for and sends is looked up a few batches at a time, and what this device misses is
    // asked for in rounds, the newest first, again until it comes or nobody has it (
    // keyrounds.js); every member's device that connects starts them again
    live.asking = wireKeys(room, presence)
    presence.on('keys-peer', (peer) => {
      // A member's device, which the room's big files may go to (when it's direct)
      if (this.account.bigFiles && !room.secure) {
        this.account.bigFiles.admit(room.hex, peer.userData)
      }
    })
    // A member's device, kept connected from now on (peers.js); never a secure room's,
    // which connects on its own network by its own rules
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
    presence.on('statuses', () => live.push()) // someone's status changed
    presence.hellos.setStatus(this.account.statusSaid) // and what this device says now, from the first hello
    presence.on('typing', (keys) => this.account.emit('typing', id, keys))
    presence.on('audio', (frame) => this.account.emit('audio', id, frame))
    presence.on('video', (frame) => this.account.emit('video', id, frame))
    presence.on('keyframe', (from, track) => this.account.emit('keyframe', id, track))
    presence.on('call', () => this._syncCall(id, live))
    presence.on('end', (key) => this._onEnd(id, live, key))
    // The call filled up just before you joined it (seats.js): you leave it, and the
    // view says so
    presence.on('full', () => {
      // after whatever joined the call has finished joining it
      Promise.resolve().then(() => {
        if (!live.call || ignoresLimit()) return
        this.account.calls.leaveCall(id).then(noop, noop)
        this.account.emit('call-full', id)
      })
    })
    // A canvas message, or where someone is typing in the call's shared notes; a secure
    // room keeps none of either
    presence.on('canvas', (message) => {
      if (room.secure) return // a secure room keeps no canvas and no notes
      if (message.note !== undefined) return this.account.emit('note-live', id, message)
      if (message.ops === undefined) return this.account.emit('canvas-live', id, message)
      // A locked board's live changes only from whoever may change it, as apply
      // takes them in the room
      room.calls.mayChangeBoard(message.boardId, b4a.from(message.from, 'hex')).then((ok) => {
        if (ok) this.account.emit('canvas-live', id, message)
      }, logged('a live canvas change'))
    })
    presence.on('reaction', (reaction) => this.account.emit('reaction', id, reaction))
    presence.on('control', ({ from, action }) => this._onControl(id, live, from, action))
    // A removal from the call is held only from someone who runs the call over that person
    presence.mayRemove = (by, key) => runs(this._roleOf(live, by), this._roleOf(live, key))
    // Ask to join: the room's owner and admins join directly and let people in; who asks,
    // to them, and where your own ask stands
    presence.isHost = (key) => may.admit(this._roleOf(live, key))
    presence.on('asks', () => this.account.roomSettings._emitAsks(id, live))
    presence.on('ask', (said) => this.account.roomSettings._onAsk(id, live, said))
    presence.on('round', ({ round }) => live.round?.receive(round))
    presence.roundSource = () => (live.round ? live.round.wire() : null)
    // The call's presentation: its state, a page somebody wants of ours, and a page's
    // image that came for us. Only what the presentation here says is taken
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
    // Breakout rooms: the break's state, whom audio and video go to, and the lines to
    // every group, heard only while a break is on
    presence.on('breakout', ({ breakout }) => live.breakout?.receive(breakout))
    presence.breakoutSource = () => (live.breakout ? live.breakout.wire() : null)
    presence.hears = (key) => (live.breakout ? live.breakout.hears(key) : true)
    presence.on('line', (line) => {
      if (live.breakout?.on) this.account.emit('breakout-line', id, line)
    })
    presence.on('poll', ({ from, poll }) => live.poll?.receive(from, poll))
    presence.pollSource = () => (live.poll ? live.poll.wire() : null)
    presence.open(room.base.discoveryKey)
    return presence
  }

  // The room's call: its id and how long ago it began (on the call's own clock), or nulls
  _emitCall(id, live) {
    const callId = this._callIdOf(live)
    const start = live.call ? live.call.start : currentCall(callStates(live.presence))?.start
    const callMs = callId === null ? null : Date.now() - start
    // How many the call takes, so the room says when it's full; your other
    // devices in the call, which are you, not more people
    const mine = this._mineOf(live)
    // And how many in it have no link to this device, as the people in it say
    // (presence.js unlinked), so the call never counts as if everyone were connected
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

  // Your other devices in the room's call, as this device sees them: [{ ms, speaking,
  // video, screen }], ms since each joined. They ring nothing here and count once, as you
  _mineOf(live) {
    const now = Date.now()
    return live.presence.mine.map(({ since, speaking, video, screen, recording }) => ({
      ms: Math.round(now - since),
      speaking,
      video,
      screen,
      recording: recording === true
    }))
  }

  // The id of the room's call: yours while you're in it, else the one the people in it share
  _callIdOf(live) {
    if (live.call) return live.call.id
    return currentCall(callStates(live.presence))?.callId ?? null
  }

  _callOf(live) {
    const now = Date.now()
    const people = []
    // Hand: ms since they raised it, or null
    const handOf = (at) => (at === null ? null : Math.max(0, Math.round(now - at)))
    // How good each connection is, as this device measures it. Each side judges its
    // own link to the other, so two people can see each other differently
    const quality = live.presence.quality
    // The group each one is in while a break is on, else null
    const groupOf = (key) => (live.breakout ? live.breakout.groupOf(key) : null)
    for (const [key, state] of live.presence.call) {
      const { since, speaking, video, screen, recording, handAt, moveOn } = state
      const ms = Math.round(now - since)
      people.push({
        key,
        ms,
        speaking,
        video,
        screen,
        recording,
        hand: handOf(handAt),
        moveOn: moveOn ?? null, // a vote to move on from the agenda item that is on
        me: false,
        quality: quality.get(key) || null,
        group: groupOf(key),
        // On an app that seats the call without you (one before 1.0.15 holds 16), so
        // neither of you hears the other
        unheard: live.call ? live.presence.callState.unheard(key) : false
      })
    }
    if (live.call) {
      const { speaking, video, screen, recording, handAt } = live.presence
      const ms = now - live.call.since
      people.push({
        key: this.account.me,
        ms,
        speaking,
        video,
        screen,
        recording,
        hand: handOf(handAt),
        moveOn: live.presence.moveOn,
        me: true,
        // Your own connection: the worst of the links this device has in this call
        quality: worst([...quality.values()]),
        // How late this worker's event loop ran in the last second, ms (calllog.js)
        lag: this.account.lastLag,
        group: groupOf(this.account.me),
        // How many take your camera and your screen, which the window sends each less
        // of as there are more (adapt.js)
        audience: live.presence.audience
      })
    }
    return people.sort((a, b) => b.ms - a.ms)
  }

  // The lobby's connection check: a test that looks like a call to the room's people
  // online now (presence-probe.js, probe.js), or null for a room that isn't open here
  probeRoom(roomId, shape = null) {
    const live = this.account._live.get(roomId)
    return live && live.presence ? live.presence.prober.probe({ shape }) : null
  }

  // A second of the call you're in into its diagnostics (calllog.js): the links'
  // readings, the media bytes sent so far and the event loop's lag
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

  // What the window's AI client has waiting or running ({ asr, llm, nmt }), for the call's
  // diagnostics
  setCallLoad(busy) {
    this.account.callLog.setBusy(busy)
  }

  // What the window says each second of its camera and shared screen (frames
  // read, encoded and dropped) and whether its page and window were out of sight, for the call's
  // diagnostics
  setCallFrames(frames) {
    this.account.callLog.setFrames(frames)
  }

  // (7B): a "Catch me up" card wrote ({ catchUp: { ttftMs, primed } }), for the call's
  // diagnostics
  setCallAi(ai) {
    this.account.callLog.setAi(ai)
  }

  // The room's known devices of people it keeps out or you blocked go (peers.js)
  _keepKnown(id, live) {
    const out = this.account.contactBook._blockedIn(live)
    this.account.knownPeers.keepOnly(id, (who) => !out.has(who))
  }

  // The call's diagnostics for a bug report, while a call is on or just ended, else null
  callDiagnostics() {
    return this.account.callLog.summary()
  }

  // The call connections this device measures, for a bug report: the numbers only,
  // no keys and no names, as the network's summary goes
  qualitySummary() {
    const out = []
    for (const live of this.account._live.values()) {
      // A secure room lets nothing out, not even the numbers of its call's links
      if (!live.presence || live.room.secure) continue
      for (const reading of live.presence.quality.values()) {
        out.push({
          level: reading.level,
          rtt: reading.rtt,
          lost: reading.lost,
          jitter: reading.jitter,
          relayed: reading.relayed,
          video: reading.video ?? null // per track, datagrams lost and frames dropped
        })
      }
    }
    return out
  }

  // The others in the call changed: while you're in it, what they say goes into the talk,
  // and if someone started the same call a moment before you with a smaller id, everyone
  // goes with theirs
  _syncCall(id, live) {
    if (live.call) {
      const { tally, heard } = live.call
      const now = Date.now()
      const call = live.presence.call
      const current = currentCall(callStates(live.presence)) // your other devices' too
      if (current && current.callId < live.call.id) {
        live.call.id = current.callId
        live.call.start = Math.min(live.call.start, current.start)
        live.calls.add(current.callId)
        live.presence.callState.setCall({ callId: current.callId, start: live.call.start })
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

  // A secure room erased when its call ends: once this device has left a call two or
  // more were in, the last one out of it erases the room, whoever that is, and whichever of
  // them sees the call empty first (two leaving at once each see the other still in)
  async _endIfEmpty(id, live) {
    // A call your other device is still in is not empty
    if (live.call || live.presence.call.size > 0 || live.presence.mine.length > 0) return
    live.left = false
    await this.account.roomSettings._erase(id, { everyone: true, reason: 'ended' })
  }

  // The occurrence the call you're in is: the one you joined it from, else one of the
  // room's that is on now (from JOIN_EARLY before it until it ends). Written once per call id,
  // and only if nobody wrote one yet; the first in the room's log wins
  _link(id, live) {
    const call = live.call
    if (call.linked === call.id) return
    call.linked = call.id
    const write = async (callId, meeting) => {
      if (await live.room.meetings.getCallMeeting(callId)) return
      const ref = meeting ?? (await this._meetingOn(id, Date.now()))
      if (ref !== null) await live.room.meetings.setCallMeeting({ callId, ...ref })
    }
    // A write that fails (the room closing as you join) is let go
    call.linking = write(call.id, call.meeting).catch(noop)
  }

  // The room's occurrence that is on at `now`, the earliest first: { meetingId, occurrence }
  // or null
  async _meetingOn(roomId, now) {
    const items = await this.account.meetings._occurrencesIn(roomId, now, now + JOIN_EARLY)
    const on = items.find((item) => !item.cancelled)
    return on ? { meetingId: on.meetingId, occurrence: on.occurrence } : null
  }

  // A room's owner and roles as the room says now, for what a call obeys
  async _refreshRoles(live) {
    live.owner = await live.room.getOwner()
    live.roles = live.room.secure ? new Map() : await live.room.people.getRoles()
  }

  // An identity's (hex) role in a room, as of the last refresh
  _roleOf(live, key) {
    if (key === live.owner) return 'owner'
    return live.roles.get(key) || 'member'
  }

  // Someone ended the call for everyone: only the room's owner is obeyed, or an admin
  _onEnd(id, live, key) {
    if (!live.call || !may.run(this._roleOf(live, key))) return
    // A handler can't await: a write that fails (closing as the owner ends it) is let go
    this.account.calls.leaveCall(id).then(noop, noop)
    this.account.emit('call-ended', id, key)
  }

  // The room's owner muted you, lowered your hand or took you out of the call: obeyed only
  // from the owner, or from an admin when you're neither, while you're in the call.
  // Muting is the view's to do (your mic is there)
  _onControl(id, live, from, action) {
    if (!live.call || !runs(this._roleOf(live, from), this._roleOf(live, this.account.me))) {
      return
    }
    if (action === 'lower') {
      live.presence.callState.setHand(false)
      this._emitCall(id, live)
    }
    if (action === 'remove') this.account.calls.leaveCall(id).then(noop, noop) // as when the owner ends it
    this.account.emit('call-control', id, { by: from, action })
  }

  // Every second in a call: your talking times go to the room every TALK_EVERY, what the room
  // holds of the call is read again when it changed, and the live insights go to the view
  _tick(id, live) {
    const call = live.call
    const now = Date.now()
    call.missing.tick(live.presence.unlinked.size > 0, now) // (discovery.js)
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

  // Your voice detector's new intervals into the room, in batches of up to
  // MAX_TALK_INTERVALS, as ms since the call began. A secure room keeps nothing. A batch
  // that doesn't go (the room closing) comes again with the next one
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
      call.stale = true // the room is closing; the next tick tries again
    }
    call.loading = null
  }

  // The meeting's numbers as they are now: from what each device wrote in the room, the same
  // on every device; a secure room keeps no records, so there it is what this
  // device saw over presence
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
      shared: !live.room.secure // the same on every device, or this device's own
    })
  }

  // A member said over presence that the secure room was erased
  _onErase(id, live, by, reason) {
    if (live.erasing || !this._obeys(id, live, by, reason)) return
    this.account.roomSettings._erase(id, { reason }).catch(noop)
  }

  // Only a secure room is erased: an open room has no space, and an erase said in one (a
  // modified app's) is nothing, where reading its space's time threw inside presence's handler
  _obeys(id, live, by, reason) {
    const space = this.account._spaces.get(id)
    if (!space) return false
    const { eraseAt } = space
    return obeysErase({ by, reason, owner: live.owner, eraseAt, inCall: !!live.call })
  }

  // A secure room's checks on each refresh: its members (only they're named), whether its time
  // is up, and erase records from members who were online when this device wasn't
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
