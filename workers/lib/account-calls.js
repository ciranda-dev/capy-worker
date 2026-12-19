// Account's methods for joining a call and what you do in it
const logged = require('./logged')
const b4a = require('b4a')
const { ignoresLimit, CALL_LIMIT } = require('./seats')
const { Missing } = require('./discovery')
const { Tally } = require('./talk')
const { worthRecap, recapDataOf, moveOnOf, MAX_PEOPLE } = require('./recap')
const { may, runs } = require('./roles')
const { isKeyHex } = require('./trust')
const { isReactionEmoji: isCallReaction, isCallControl, meetingRefOf } = require('./rules')
const {
  KEEPS_NOTHING,
  MAX_CALL_MS,
  REMOVED,
  TAKEN_OUT,
  callStates,
  currentCall,
  newCallId
} = require('./account-call')
const { noop } = require('./account-store')

const INSIGHTS_EVERY = 1000 // ms between live insights while in a call
// What starting a secure room's call with nobody else online answers (the view says it too)
const START_ALONE = 'Start the call when someone else is here'
// Ask to join: what joining a call before being let in answers, what asking again too soon
// after a denial answers (one ask a minute), and what the switch and the answers answer to
// someone who isn't the room's owner or an admin (the view says them too)
const ASK_FIRST = 'Ask to join first: an owner or admin lets you into this call'

module.exports = class AccountCalls {
  constructor(account) {
    this.account = account
  }

  // You're in the room's call: the others see you in it (it rings for them), hear you, and
  // insights start counting from now. A call names you, so it needs an identity. Joining a
  // call with people in it takes its id and the moment it began from them (4); an empty one
  // gets a new id, beginning now. Joined from a meeting ({ meetingId, occurrence }), the call
  // is that occurrence
  // knows: the window holds Ask to join; while the room's switch is on, it joins only once
  // let in (an app that doesn't say so, a phone's, joins as before, and no device seats it until
  // an owner or an admin lets it in: presence.js)
  joinCall(roomId, meeting = null, knows = false) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!this.account.identity) throw new Error('Calls need an identity')
    const ref = meeting === null ? null : meetingRefOf(meeting)
    if (live.banned.has(this.account.me)) throw new Error(REMOVED) // and nobody there hears you
    if (live.call) return
    // Taken out of the call that goes on, nobody in it would hear you; the next one is new
    if (live.presence.removals.isOut(this.account.me)) throw new Error(TAKEN_OUT)
    // While the room's Ask to join is on, someone who isn't its owner or an admin joins
    // only the call one of them let them into (every device holds them to it, presence.js)
    if (
      knows === true &&
      live.presence.askToJoin &&
      !may.admit(this.account.callState._roleOf(live, this.account.me))
    ) {
      const going = currentCall(callStates(live.presence))
      if (!going || !live.presence.joinAsks.letIn(this.account.me, going.callId)) {
        throw new Error(ASK_FIRST)
      }
    }
    // A secure room is erased when its call ends, so its call isn't started alone: someone else
    // of the room is online (as the header says), or already in the call, which joining allows
    // (your other device in it is a call that is running too)
    if (live.room.secure && live.presence.call.size === 0 && live.presence.mine.length === 0) {
      const others = [...live.presence.online].filter((key) => key !== this.account.me)
      if (others.length === 0) throw new Error(START_ALONE)
    }
    // A call takes CALL_LIMIT people at once (seats.js), a secure room its capacity
    const { call, limit } = live.presence
    if (call.size >= limit && !ignoresLimit()) throw new Error('This call is full')
    const now = Date.now()
    const tally = new Tally()
    tally.join(this.account.me)
    // A call only your other device is in is that call, not a new one
    const current = currentCall(callStates(live.presence))
    // A call that starts rings the members whose phones are closed (push.js), and the members it
    // has no link to now: the room's topic is looked up again at once (the docs'
    // discovery.refresh(), room.js lookAgain), and the swarm dials each device it finds, its failed
    // dials forgotten. A link that dropped (a phone in the background, a network that changed) is
    // otherwise dialed again only a few times and then 10 minutes later, and the topic looked up
    // every 10 minutes (discovery.js), so the call reached such a member late or not at all (a
    // desktop rang ~30 s after a phone's call, or never; test/ringing.js measures it)
    if (current === null) {
      this.account.roomList._wake(roomId, 'ring').catch(logged('push'))
      live.room.lookAgain()
    }
    const id = current?.callId ?? newCallId(now)
    const start = Math.min(current?.start ?? now, now)
    live.call = {
      id,
      start, // when the call began, on this device's clock
      since: now,
      tally, // when each person in the call was heard talking
      talks: [], // the room's talking batches of this call, as of the last load
      stale: true, // the room changed since they were loaded
      loading: null, // that load, while it goes
      writing: Promise.resolve(), // the batches of your own being written
      heard: new Map(), // identity key -> speaking, what the talk knows of the others
      // The insights every second, and the call with them: the connection quality
      // is measured while the call goes on, so the view hears how it is now
      timer: setInterval(() => {
        this.account.callState._tick(roomId, live)
        this.account.callState._logCall(live)
        this.account.callState._emitCall(roomId, live)
      }, INSIGHTS_EVERY),
      tickedAt: now, // when your talking times last went to the room
      meeting: ref, // the occurrence it was joined from, or null
      linked: null, // the call id the occurrence was last written for
      linking: null, // that write, while it goes
      peak: 1, // the most people in it at once, you included
      mine: [], // your segments in it, from this device, since you joined
      you: null, // how you spoke in them (notes.js speakingOf), for the live insights
      // The room's topic looked up again while someone in it has no link to this device
      missing: new Missing(() => live.room.lookAgain())
    }
    live.calls.add(id)
    live.agendaSent = null // the agenda goes to the view again
    live.presence.callState.joinCall({ callId: id, start, knows: knows === true })
    // The call's diagnostics, never of a secure room's
    if (!live.room.secure) this.account.callLog.start()
    this.account.lag.start()
    this.account.lastLag = null
    if (!live.room.secure) {
      // A secure room's call has no agenda, round, presentation or breakouts
      this.account.callTools._openRound(roomId, live)
      this.account.callTools._openDeck(roomId, live)
      this.account.callTools._openBreakout(roomId, live)
      this.account.callTools._openPoll(roomId, live, id) // and no polls
    }
    this.account.callState._syncCall(roomId, live)
    live.push()
  }

  // Leaves the room's call, and writes when you were in it (signed) to the room. Resolves
  // once that's written. A secure room writes nothing: if it's erased when its call
  // ends and you were the last one in a call two or more had been in, it's erased now
  async leaveCall(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) return
    const { id, start, since, timer, peak } = live.call
    const call = live.call
    clearInterval(timer)
    live.call = null
    this.account.recordings?.leave(roomId)
    live.presence.callState.leaveCall()
    if (!live.room.secure) this.account.callLog.end()
    if (![...this.account._live.values()].some((other) => other.call)) this.account.lag.stop()
    this.account.lastLag = null
    this.account.callTools._closeRound(roomId, live)
    this.account.callTools._closeDeck(roomId, live)
    this.account.callTools._closeBreakout(roomId, live)
    this.account.callTools._closePoll(roomId, live)
    this.account.callState._emitCall(roomId, live)
    if (live.room.secure) {
      live.left = peak >= 2 // erased once the call is empty
      await this.account.callState._endIfEmpty(roomId, live)
      return
    }
    // What your voice detector heard goes in the room first, the last of it included
    call.tally.leave(this.account.me, Date.now())
    await call.writing
    await this.account.callState._writeTalk(live, call)
    await live.room.calls.setAttendance({
      callId: id,
      joinedMs: since - start,
      leftMs: Date.now() - start
    })
    this._watchEnd(roomId, live, id) // the recap, once nobody is in the call
  }

  // Your vote to move on from the agenda item that is on ({ item, since } as the agenda
  // says them), or null to take it back. It rides your call state like a raised hand and goes
  // with the call; every device in the call counts the votes the same way. A secure room has no
  // agenda
  moveOn(roomId, vote) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    if (live.room.secure) throw new Error(KEEPS_NOTHING)
    if (vote !== null && moveOnOf(vote) === null) throw new Error('Not a vote to move on')
    live.presence.callState.setMoveOn(vote)
    this.account.callState._emitCall(roomId, live)
  }

  // Waits for the call you left to be empty, then writes its recap (once: the room keeps
  // the first copy). Devices that left while others stayed keep looking for a while, so a call
  // that two devices left at the same moment, each believing the other still in it, still gets
  // its recap; the ones that wrote it first win, and the others find it there
  _watchEnd(roomId, live, callId) {
    const { every, tries, settle, jitter } = this.account.recapWatch
    let left = tries
    const wait = (ms, fn) => {
      const timer = setTimeout(() => {
        this.account._recapTimers.delete(timer)
        fn()
      }, ms)
      timer.unref()
      this.account._recapTimers.add(timer)
    }
    const look = () => {
      if (live.call?.id === callId) return // back in it: leaving it again watches it again
      if (this.account.callState._callIdOf(live) === callId) {
        if (--left > 0) wait(every, look)
        return
      }
      wait(settle + Math.floor(Math.random() * jitter), () => {
        this._writeRecap(roomId, callId).catch(noop)
      })
    }
    look()
  }

  // The recap of a call that ended, if the room has none and the call left something worth a
  // card: how long it ran against the meeting's length, and who was in it, from the room's
  // records of the call. Resolves with whether this device wrote it
  async _writeRecap(roomId, callId) {
    const live = this.account._live.get(roomId)
    if (!live) return false // the room went while it waited
    const room = live.room
    if (await room.meetings.getRecap(callId)) return false
    const hex = (key) => b4a.toString(key, 'hex')
    const people = new Set()
    let lengthMs = 0
    for (const item of await room.calls.getAttendance(callId)) {
      people.add(hex(item.key))
      lengthMs = Math.max(lengthMs, item.leftMs)
    }
    for (const item of await room.calls.getTalks(callId)) {
      people.add(hex(item.key))
      lengthMs = Math.max(lengthMs, item.intervals[item.intervals.length - 1][1])
    }
    for (const item of await room.calls.getSegments(callId)) {
      people.add(hex(item.key))
      lengthMs = Math.max(lengthMs, item.endMs)
    }
    const marks =
      (await room.calls.getDecisions(callId)).filter((item) => !item.deleted).length +
      (await room.calls.getTasks()).filter((task) => !task.deleted && task.callId === callId)
        .length +
      (await room.calls.getNotes(callId)).filter((block) => !block.deleted && block.text !== '')
        .length
    if (!worthRecap({ people: people.size, lengthMs, marks })) return false
    const meeting = (await this.account.meetings._agendaOf(roomId, callId)).meeting
    const data = recapDataOf({
      lengthMs: Math.min(lengthMs, MAX_CALL_MS),
      plannedMin: meeting ? meeting.minutes : 0,
      people: [...people].sort().slice(0, MAX_PEOPLE)
    })
    await room.meetings.setRecap(callId, data)
    return true
  }

  // Your voice detector started or stopped hearing you
  setSpeaking(roomId, speaking) {
    if (typeof speaking !== 'boolean') throw new Error('speaking must be true or false')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    live.presence.callState.setSpeaking(speaking)
    live.call.tally.speaking(this.account.me, speaking, Date.now())
    this.account.callState._emitCall(roomId, live)
    this.account.callState._emitInsights(roomId, live)
  }

  // Your camera went on or off in the call
  setCamera(roomId, on) {
    if (typeof on !== 'boolean') throw new Error('on must be true or false')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    live.presence.callState.setVideo(on)
    this.account.callState._emitCall(roomId, live)
  }

  // You started or stopped sharing your screen in the call
  setScreen(roomId, on) {
    if (typeof on !== 'boolean') throw new Error('on must be true or false')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    live.presence.callState.setScreen(on)
    this.account.callState._emitCall(roomId, live)
  }

  // Whose camera and whose shared screen your window takes now (identity keys, or null:
  // everyone's): the tiles its stage shows. The others are told, and send you no more of theirs
  takeVideo(roomId, { camera = null, screen = null } = {}) {
    const keys = (list, what) => {
      if (list === null) return null
      if (!Array.isArray(list) || list.length > CALL_LIMIT || !list.every(isKeyHex)) {
        throw new Error(what + ' must be identity keys')
      }
      return list
    }
    const views = { camera: keys(camera, 'camera'), screen: keys(screen, 'screen') }
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    live.presence.streams.takeVideo(views)
  }

  // Your decoder lost a frame of someone's video (their camera or their screen): ask them for
  // a keyframe of that track
  requestKeyframe(roomId, from, track = 'camera') {
    if (typeof from !== 'string') throw new Error('from must be an identity key')
    if (track !== 'camera' && track !== 'screen') throw new Error('track must be camera or screen')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    return live.presence.messages.requestKeyframe(from, track)
  }

  // Raise or lower your hand in the call
  setHand(roomId, up) {
    if (typeof up !== 'boolean') throw new Error('up must be true or false')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    live.presence.callState.setHand(up)
    this.account.callState._emitCall(roomId, live)
  }

  // A reaction to everyone in the call; returns how many connections it went to
  react(roomId, emoji) {
    if (!isCallReaction(emoji)) throw new Error('Not a reaction Capy sends')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    return live.presence.messages.sendReaction(emoji)
  }

  // The room's owner mutes someone in the call, lowers their hand or takes them out of it,
  // and an admin too, for anyone but the owner and the admins. Their app obeys
  // only them (callState._onControl). taken out, they are out of this call on every device that
  // holds the signed removal (this one at once, presence-removals.js removeFromCall): no seat, no
  // tile, no media with them, until the call is over; a new call is a new call
  async controlCall(roomId, key, action) {
    if (typeof key !== 'string') throw new Error('key must be an identity key')
    if (!isCallControl(action)) throw new Error('action must be mute, lower or remove')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    await this.account.callState._refreshRoles(live)
    const mine = this.account.callState._roleOf(live, this.account.me)
    if (!may.run(mine)) throw new Error("Only the room's owner or an admin can do that")
    if (!runs(mine, this.account.callState._roleOf(live, key))) {
      throw new Error('Only the room’s owner can do that to an admin')
    }
    const sent = live.presence.messages.sendControl(key, action) // their app obeys it, 1.the too
    if (action === 'remove') live.presence.removals.removeFromCall(key)
    return sent
  }

  // The room's owner hangs up for everyone, or an admin: each app in the call leaves
  // it. A secure room erased when its call ends is erased for everyone too (it has no
  // admins: only its owner ends its call)
  async endCall(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    await this.account.callState._refreshRoles(live)
    if (!this.account.identity || !may.run(this.account.callState._roleOf(live, this.account.me))) {
      throw new Error("Only the room's owner or an admin can end the call for everyone")
    }
    live.presence.messages.endCall()
    await this.leaveCall(roomId)
    if (live.room.secure) {
      await this.account.roomSettings._erase(roomId, { everyone: true, reason: 'owner' })
    }
  }

  // Who is in the room's call: [{ key, ms, speaking, video, me }], whoever has been in it
  // longest first
  getCall(roomId) {
    return this.account.callState._callOf(this.account.roomOpen._liveOf(roomId))
  }
}
