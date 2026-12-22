const { performance } = require('perf_hooks')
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
  huddleOf,
  newCallId
} = require('./account-call')
const { noop } = require('./account-store')

const INSIGHTS_EVERY = 1000
const START_ALONE = 'Start the call when someone else is here'
const ASK_FIRST = 'Ask to join first: an owner or admin lets you into this call'

module.exports = class AccountCalls {
  constructor(account) {
    this.account = account
  }

  joinCall(roomId, meeting = null, knows = false, huddle = false) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!this.account.identity) throw new Error('Calls need an identity')
    const ref = meeting === null ? null : meetingRefOf(meeting)
    if (live.banned.has(this.account.me)) throw new Error(REMOVED)
    if (live.call) return
    if (live.presence.removals.isOut(this.account.me)) throw new Error(TAKEN_OUT)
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
    if (live.room.secure && live.presence.call.size === 0 && live.presence.mine.length === 0) {
      const others = [...live.presence.online].filter((key) => key !== this.account.me)
      if (others.length === 0) throw new Error(START_ALONE)
    }
    const { call, limit } = live.presence
    if (call.size >= limit && !ignoresLimit()) throw new Error('This call is full')
    const now = Date.now()
    const tally = new Tally()
    tally.join(this.account.me)
    const states = callStates(live.presence)
    const current = currentCall(states)
    const quiet = current === null ? huddle === true : huddleOf(states, current.callId)
    // look the topic up again: a dropped link is only redialed a few times, then 10 min later
    if (current === null) {
      if (!quiet) this.account.roomList._wake(roomId, 'ring').catch(logged('push'))
      live.room.lookAgain()
    }
    const id = current?.callId ?? newCallId(now)
    const start = Math.min(current?.start ?? now, now)
    live.call = {
      id,
      start,
      since: now,
      tally,
      talks: [],
      stale: true,
      loading: null,
      writing: Promise.resolve(),
      heard: new Map(),
      timer: setInterval(() => {
        this.account.callState._tick(roomId, live)
        this.account.callState._logCall(live)
        this.account.callState._emitCall(roomId, live)
      }, INSIGHTS_EVERY),
      tickedAt: performance.now(),
      meeting: ref,
      linked: null,
      linking: null,
      peak: 1,
      mine: [],
      you: null,
      relayed: new Map(),
      missing: new Missing(() => live.room.lookAgain())
    }
    live.calls.add(id)
    live.agendaSent = null
    live.presence.callState.joinCall({ callId: id, start, knows: knows === true, huddle: quiet })
    if (!live.room.secure) this.account.callLog.start()
    this.account.lag.start()
    this.account.lastLag = null
    if (!live.room.secure) {
      this.account.callTools._openRound(roomId, live)
      this.account.callTools._openDeck(roomId, live)
      this.account.callTools._openBreakout(roomId, live)
      this.account.callTools._openPoll(roomId, live, id)
    }
    this.account.callState._syncCall(roomId, live)
    live.push()
    if (!live.room.secure) this.account.readState._meetingChanged()
  }

  async leaveCall(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) return
    const { id, start, since, timer, peak } = live.call
    const call = live.call
    clearInterval(timer)
    live.call = null
    this.account.recordings?.leave(roomId)
    live.presence.callState.leaveCall()
    if (!live.room.secure) this.account.readState._meetingChanged()
    if (!live.room.secure) this.account.callLog.end()
    if (![...this.account._live.values()].some((other) => other.call)) this.account.lag.stop()
    this.account.lastLag = null
    this.account.callTools._closeRound(roomId, live)
    this.account.callTools._closeDeck(roomId, live)
    this.account.callTools._closeBreakout(roomId, live)
    this.account.callTools._closePoll(roomId, live)
    this.account.callState._emitCall(roomId, live)
    if (live.room.secure) {
      live.left = peak >= 2
      await this.account.callState._endIfEmpty(roomId, live)
      return
    }
    call.tally.leave(this.account.me, Date.now())
    await call.writing
    await this.account.callState._writeTalk(live, call)
    await live.room.calls.setAttendance({
      callId: id,
      joinedMs: since - start,
      leftMs: Date.now() - start
    })
    this._watchEnd(roomId, live, id)
  }

  moveOn(roomId, vote) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    if (live.room.secure) throw new Error(KEEPS_NOTHING)
    if (vote !== null && moveOnOf(vote) === null) throw new Error('Not a vote to move on')
    live.presence.callState.setMoveOn(vote)
    this.account.callState._emitCall(roomId, live)
  }

  // devices that left together each think the other is still in, so keep watching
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
      if (live.call?.id === callId) return
      if (this.account.callState._callIdOf(live) === callId) {
        if (--left > 0) {
          wait(every, look)
        } else {
          console.error('a call still shows here after its watch; its recap waits for its end')
          live.recapsDue.add(callId)
        }
        return
      }
      wait(settle + Math.floor(Math.random() * jitter), () => {
        this._writeRecap(roomId, callId).catch(noop)
      })
    }
    look()
  }

  // calls this device was in that have no recap: one whose end it never saw, from an earlier run
  async _recapsMissing(live) {
    const done = new Set((await live.room.meetings.getRecaps()).map((record) => record.callId))
    for (const item of await live.room.calls.getAttendance()) {
      const mine = b4a.toString(item.key, 'hex') === this.account.me
      if (mine && !done.has(item.callId)) live.recapsDue.add(item.callId)
    }
  }

  async _writeDue(roomId, live) {
    for (const callId of [...live.recapsDue]) {
      if (this.account.callState._callIdOf(live) === callId) continue
      live.recapsDue.delete(callId)
      await this._writeRecap(roomId, callId)
    }
  }

  async _writeRecap(roomId, callId) {
    const live = this.account._live.get(roomId)
    if (!live) return false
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

  setSpeaking(roomId, speaking) {
    if (typeof speaking !== 'boolean') throw new Error('speaking must be true or false')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    live.presence.callState.setSpeaking(speaking)
    live.call.tally.speaking(this.account.me, speaking, Date.now())
    this.account.callState._emitCall(roomId, live)
    this.account.callState._emitInsights(roomId, live)
  }

  setCamera(roomId, on) {
    if (typeof on !== 'boolean') throw new Error('on must be true or false')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    live.presence.callState.setVideo(on)
    this.account.callState._emitCall(roomId, live)
  }

  setScreen(roomId, on) {
    if (typeof on !== 'boolean') throw new Error('on must be true or false')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    live.presence.callState.setScreen(on)
    this.account.callState._emitCall(roomId, live)
  }

  setVoices(roomId, on) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live?.call) return
    live.presence.callState.setVoices(on === true)
    this.account.callState._emitCall(roomId, live)
  }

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

  requestKeyframe(roomId, from, track = 'camera') {
    if (typeof from !== 'string') throw new Error('from must be an identity key')
    if (track !== 'camera' && track !== 'screen') throw new Error('track must be camera or screen')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    return live.presence.messages.requestKeyframe(from, track)
  }

  setHand(roomId, up) {
    if (typeof up !== 'boolean') throw new Error('up must be true or false')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    live.presence.callState.setHand(up)
    this.account.callState._emitCall(roomId, live)
  }

  react(roomId, emoji) {
    if (!isCallReaction(emoji)) throw new Error('Not a reaction Capy sends')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    return live.presence.messages.sendReaction(emoji)
  }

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
    const sent = live.presence.messages.sendControl(key, action)
    if (action === 'remove') live.presence.removals.removeFromCall(key)
    return sent
  }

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

  getCall(roomId) {
    return this.account.callState._callOf(this.account.roomOpen._liveOf(roomId))
  }
}
