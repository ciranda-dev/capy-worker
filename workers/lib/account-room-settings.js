const { performance } = require('perf_hooks')
const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const { may, mayRecord } = require('./roles')
const { isRoomName, RECORDING_RULES } = require('./checks')
const { unmarked } = require('./limits')
const { photoUrl, isKeyHex } = require('./trust')
const { purgeStore } = require('./secure')
const { MAX_NAME, isValidName, TAKE_SOURCES } = require('./rules')
const { REMOVED, TAKEN_OUT } = require('./account-call')
const { LEAVE_WAIT, removeDir } = require('./account-store')

const ERASE_WAIT = 3000
const ASK_AGAIN = 'You can ask again in a minute'
const ASK_WAIT = 60 * 1000
const ONLY_HOSTS = "Only the room's owner or an admin can do that"
const NO_ASKING = 'A secure room has no Ask to join'
const NO_RECORDING = 'A secure room is never recorded'
const NOT_RECORDER = "The room's rule doesn't let you record its calls"
const NO_STUDIO = 'This studio recording is over'
const NO_SOURCE = 'source must be call, camera or screen'

module.exports = class AccountRoomSettings {
  constructor(account) {
    this.account = account
  }

  async leaveRoom(roomId) {
    if (this.account._spaces.has(roomId)) {
      throw new Error('A secure room ends with its call: erase it instead')
    }
    const item =
      typeof roomId === 'string' && (await this.account.view.get('@capy/rooms', { id: roomId }))
    if (!item || (await this.account._forgotten()).has(roomId)) throw new Error('Room not found')
    const live = this.account._live.get(roomId)
    if (
      live &&
      this.account.identity &&
      live.room.base.canWrite &&
      !live.banned.has(this.account.me)
    ) {
      live.leaving = true
      await this.account.calls.leaveCall(roomId)
      await live.room.people.leave()
      await live.room.flushed(LEAVE_WAIT)
    }
    await this.account.base.append(
      Dispatch.encode('@capy/forget-room', { id: roomId, at: Date.now() })
    )
    await this.account.roomList._forgetRoom(roomId)
  }

  async renameRoom(roomId, name) {
    name = unmarked(name)
    if (!isValidName(name) || !isRoomName(name)) {
      throw new Error(`name must be 1 to ${MAX_NAME} characters`)
    }
    const live = this.account.roomOpen._liveOf(roomId)
    const room = live.room
    if (!this.account.identity) throw new Error('Renaming needs an identity')
    if (!(await room.details.mayRename())) {
      throw new Error(
        room.secure
          ? 'Only the room’s owner can rename it'
          : 'Only the room’s owner or an admin can rename it'
      )
    }
    if (name === room.name) return
    await room.details.rename(name)
    await live.push()
  }

  async setRoomPhoto(roomId, photo) {
    const live = this.account.roomOpen._liveOf(roomId)
    const room = live.room
    if (!this.account.identity) throw new Error('Changing the picture needs an identity')
    if (!(await room.details.mayPicture())) {
      throw new Error(
        room.secure
          ? 'Only the room’s owner can change its picture'
          : 'Only the room’s owner or an admin can change its picture'
      )
    }
    const current = await room.details.getPhoto()
    if (current === null ? photo === null : photo !== null && b4a.equals(current, photo)) return
    await room.details.setPhoto(photo)
    await this._syncPhoto(live)
  }

  async _syncPhoto(live) {
    const photo = photoUrl(await live.room.details.getPhoto())
    if (photo === live.photo) return
    live.photo = photo
    this.account.emit('update')
  }

  async setAskToJoin(roomId, on) {
    if (typeof on !== 'boolean') throw new Error('on must be true or false')
    const live = this.account.roomOpen._liveOf(roomId)
    const room = live.room
    if (!this.account.identity) throw new Error('Ask to join needs an identity')
    if (room.secure) throw new Error(NO_ASKING)
    if (!(await room.details.mayAdmit())) throw new Error(ONLY_HOSTS)
    if (on === (await room.details.getAskToJoin())) return
    const call = this.account.callState._callIdOf(live)
    if (on && call !== null) {
      await this.account.callState._refreshRoles(live)
      for (const key of [...live.presence.call.keys(), ...live.presence.unlinked]) {
        if (!may.admit(this.account.callState._roleOf(live, key))) {
          live.presence.joinAsks.answer(key, true, call)
        }
      }
    }
    await room.details.setAskToJoin(on)
    await this._syncAskToJoin(roomId, live)
  }

  async _syncAskToJoin(id, live) {
    const on = !live.room.secure && (await live.room.details.getAskToJoin())
    live.presence.joinAsks.setAskToJoin(on)
    if (on === live.askToJoin) return
    live.askToJoin = on
    this.account.emit('update')
  }

  askToJoin(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!this.account.identity) throw new Error('Calls need an identity')
    if (live.room.secure) throw new Error(NO_ASKING)
    if (live.banned.has(this.account.me)) throw new Error(REMOVED)
    if (live.call) return
    if (live.presence.removals.isOut(this.account.me)) throw new Error(TAKEN_OUT)
    if (performance.now() - (live.deniedAt ?? -Infinity) < ASK_WAIT) throw new Error(ASK_AGAIN)
    const call = this.account.callState._callIdOf(live)
    if (call !== null && live.presence.joinAsks.letIn(this.account.me, call)) {
      this._emitAsk(roomId, live, 'admit', call)
      return
    }
    live.presence.joinAsks.ask(call)
    this._emitAsk(roomId, live, null, live.presence.asking)
  }

  cancelAsk(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    live.presence.joinAsks.cancelAsk()
    this._emitAsk(roomId, live, null, null)
  }

  async answerAsks(roomId, keys, admit) {
    if (!Array.isArray(keys) || !keys.every(isKeyHex)) throw new Error('keys must be identity keys')
    const live = this.account.roomOpen._liveOf(roomId)
    if (live.room.secure) throw new Error(NO_ASKING)
    await this.account.callState._refreshRoles(live)
    if (
      !this.account.identity ||
      !may.admit(this.account.callState._roleOf(live, this.account.me))
    ) {
      throw new Error(ONLY_HOSTS)
    }
    const call = this.account.callState._callIdOf(live)
    if (call === null) throw new Error('Nobody is in the call')
    let sent = 0
    for (const key of keys) sent += live.presence.joinAsks.answer(key, admit === true, call) ?? 0
    return sent
  }

  _emitAsks(id, live) {
    const now = performance.now()
    const hosts =
      !live.room.secure && may.admit(this.account.callState._roleOf(live, this.account.me))
    const asks = hosts ? [...live.presence.asks] : []
    const view = asks.map(([key, { call, at, older }]) => ({
      key,
      call,
      ms: Math.max(0, Math.round(now - at)),
      older
    }))
    const said = JSON.stringify(view.map(({ key, call, older }) => [key, call, older]))
    if (said === live.asksSent) return
    live.asksSent = said
    this.account.emit('call-asks', id, view)
  }

  _emitAsk(id, live, answer, call) {
    const asking = live.presence.asking
    this.account.emit('call-ask', id, { asking, heard: live.presence.askHeard, answer, call })
  }

  _onAsk(id, live, { answer, call }) {
    if (answer === 'deny') live.deniedAt = performance.now()
    this._emitAsk(id, live, answer, call)
  }

  async getRecordingRule(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    await this.account.callState._refreshRoles(live)
    return await this._recordingRuleOf(live)
  }

  async setRecordingRule(roomId, who) {
    if (!RECORDING_RULES.includes(who)) throw new Error('who must be everyone, admins or owner')
    const live = this.account.roomOpen._liveOf(roomId)
    if (live.room.secure) throw new Error(NO_RECORDING)
    const rule = await this.getRecordingRule(roomId)
    if (!rule.mayChange) throw new Error(ONLY_HOSTS)
    if (who !== rule.who) await live.room.details.setRecordingRule(who)
    return await this.getRecordingRule(roomId)
  }

  async _recordingRuleOf(live) {
    if (live.room.secure) return { who: null, mayRecord: false, mayChange: false }
    const who = await live.room.details.getRecordingRule()
    const role = this.account.callState._roleOf(live, this.account.me)
    return { who, mayRecord: mayRecord(who, role), mayChange: may.ruleRecording(role) }
  }

  async _emitRecordingRule(id, live) {
    const rule = await this._recordingRuleOf(live)
    const said = JSON.stringify(rule)
    if (said === live.recordingRuleSent) return
    live.recordingRuleSent = said
    this.account.emit('recording-rule', id, rule)
  }

  async startRecording(roomId, name, { source = 'call', host = null } = {}) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    if (live.room.secure) throw new Error(NO_RECORDING)
    if (source !== 'call' && !TAKE_SOURCES.includes(source)) throw new Error(NO_SOURCE)
    if (source === 'call') {
      if (!(await this.getRecordingRule(roomId)).mayRecord) throw new Error(NOT_RECORDER)
    } else if (!(await this._studioOn(live, host))) {
      throw new Error(NO_STUDIO)
    }
    if (!live.call) throw new Error('Join the call first') // left while it checked
    if (source !== 'call' && !this._studioFlag(live, host)) throw new Error(NO_STUDIO)
    const recording = await this._recordings().start({
      roomId,
      callId: live.call.id,
      offset: Date.now() - live.call.start,
      name,
      source,
      host: source === 'call' ? null : host
    })
    this._syncRecording(roomId)
    return recording
  }

  async startStudio(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    if (live.room.secure) throw new Error(NO_RECORDING)
    if (!(await this.getRecordingRule(roomId)).mayRecord) throw new Error(NOT_RECORDER)
    if (!live.call) throw new Error('Join the call first') // left while it checked
    live.presence.callState.setStudio(true)
    this.account.callState._emitCall(roomId, live)
  }

  stopStudio(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    live.presence.callState.setStudio(false)
    this.account.callState._emitCall(roomId, live)
  }

  _studioFlag(live, host) {
    if (host === this.account.me) return live.presence.studio
    const theirs = live.presence.call.get(host)
    return theirs?.studio && theirs.callId === live.call.id
  }

  async _studioOn(live, host) {
    if (!this._studioFlag(live, host)) return false
    await this.account.callState._refreshRoles(live)
    return mayRecord(
      await live.room.details.getRecordingRule(),
      this.account.callState._roleOf(live, host)
    )
  }

  addRecordingChunk(roomId, id, data) {
    return this._recordings().append(roomId, id, data)
  }

  async endRecording(roomId, id) {
    const recording = await this._recordings().end(roomId, id)
    this._syncRecording(roomId)
    return recording
  }

  async saveRecording(roomId, id, to) {
    await this._recordings().save(roomId, id, to)
  }

  async discardRecording(roomId, id) {
    await this._recordings().discard(roomId, id)
    this._syncRecording(roomId)
  }

  async endRecordings() {
    for (const [roomId, live] of this.account._live) {
      if (!live.presence.studio) continue
      live.presence.callState.setStudio(false)
      this.account.callState._emitCall(roomId, live)
    }
    if (!this.account.recordings) return
    const { rooms, failed } = await this.account.recordings.endAll()
    for (const roomId of rooms) this._syncRecording(roomId)
    if (failed.length) throw new Error('Could not end recording ' + failed.join(', '))
  }

  async getRecordings() {
    return this.account.recordings ? await this.account.recordings.list() : []
  }

  _recordings() {
    if (!this.account.recordings) throw new Error('Calls are not recorded on this device')
    return this.account.recordings
  }

  _syncRecording(roomId) {
    const live = this.account._live.get(roomId)
    if (!live) return
    live.presence.callState.setRecording(this.account.recordings.recordingIn(roomId))
    this.account.callState._emitCall(roomId, live)
  }

  async eraseRoom(roomId, { everyone = false } = {}) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.room.secure) throw new Error('Only a secure room can be erased')
    if (everyone && (await live.room.getOwner()) !== this.account.me) {
      throw new Error("Only the room's owner can erase it for everyone")
    }
    await this._erase(roomId, everyone ? { everyone, reason: 'owner' } : { reason: 'you' })
  }

  _erase(id, opts) {
    if (!this.account._erasing.has(id)) {
      const erasing = this._eraseNow(id, opts).finally(() => this.account._erasing.delete(id))
      this.account._erasing.set(id, erasing)
    }
    return this.account._erasing.get(id)
  }

  async _eraseNow(id, { everyone = false, reason }) {
    const live = this.account._live.get(id)
    const room = live.room
    live.erasing = true
    clearTimeout(live.readTimer)
    clearTimeout(live.deliverTimer)
    clearTimeout(live.unlockTimer)
    if (live.call) {
      clearInterval(live.call.timer)
      live.call = null
      live.presence.callState.leaveCall()
      this.account.readState._meetingChanged()
    }
    this.account.callTools._closeRound(id, live)
    this.account.callTools._closeBreakout(id, live)
    if (everyone) {
      live.presence.messages.sendErase(reason)
      await room.details.erase(reason)
      await room.flushed(ERASE_WAIT)
    }
    if (live.push.running) await live.push.running
    this.account._live.delete(id)
    await live.presence.close()
    await this._wipe(id)
    this.account.emit('erased', id, reason)
    this.account.emit('update')
  }

  async _wipe(id) {
    const space = this.account._spaces.get(id)
    if (!space) return
    const room = this.account.rooms.get(id)
    this.account._spaces.delete(id)
    this.account.rooms.delete(id)
    clearTimeout(space.timer)
    if (room) await room.close()
    await space.net.close()
    await purgeStore(space.store)
    await space.file.close()
    await removeDir(space.dir)
  }

  async _shut(id) {
    const space = this.account._spaces.get(id)
    this.account._spaces.delete(id)
    clearTimeout(space.timer)
    await space.net.close()
    await space.file.close()
    await space.store.close()
  }
}
