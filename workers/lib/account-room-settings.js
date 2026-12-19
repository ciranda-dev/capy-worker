// Account's methods for a room's name, picture, Ask to join, recording rule, recordings and erase
const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const { may, mayRecord } = require('./roles')
const { isRoomName, RECORDING_RULES } = require('./checks')
const { unmarked } = require('./limits')
const { photoUrl, isKeyHex } = require('./trust')
const { purgeStore } = require('./secure')
const { MAX_NAME, isValidName } = require('./rules')
const { REMOVED, TAKEN_OUT } = require('./account-call')
const { LEAVE_WAIT, removeDir } = require('./account-store')

const ERASE_WAIT = 3000 // ms an erase waits for the members online to get its record
const ASK_AGAIN = 'You can ask again in a minute'
const ASK_WAIT = 60 * 1000 // ms after a denial before this device asks again
const ONLY_HOSTS = "Only the room's owner or an admin can do that"
const NO_ASKING = 'A secure room has no Ask to join'
// Recording a call
const NO_RECORDING = 'A secure room is never recorded'
const NOT_RECORDER = "The room's rule doesn't let you record its calls"

module.exports = class AccountRoomSettings {
  constructor(account) {
    this.account = account
  }

  // Leave a room, any but a secure one (it ends with its call, or is erased). The others
  // see you left and your writers in it go (room.people.leave, written while this device may write
  // there: one that keeps you out hears nothing from you), then the account's list forgets it,
  // so your other devices close it too, and this device closes it and frees what it kept of it
  // (_forgetRoom). Leaving isn't a ban: an invite brings you back, as a new room on the list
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
      live.leaving = true // its own refresh doesn't forget it before the others got the record
      await this.account.calls.leaveCall(roomId)
      await live.room.people.leave()
      await live.room.flushed(LEAVE_WAIT)
    }
    await this.account.base.append(
      Dispatch.encode('@capy/forget-room', { id: roomId, at: Date.now() })
    )
    await this.account.roomList._forgetRoom(roomId)
  }

  // Rename a room: its owner or an admin, in a secure room only its owner, to a name as at its
  // creation. Refused here as apply would refuse it on every peer. Every member's app shows the
  // new name once the record reaches it (roomList._syncName), and the history says who renamed it
  // to what
  async renameRoom(roomId, name) {
    name = unmarked(name) // as addRoom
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

  // Set the room's picture (a WebP trust.photoOf takes, from trust.photoFromView) or take it off
  // (null): its owner or an admin, in a secure room only its owner, as a rename. Refused here as
  // apply would refuse it on every peer. Every member's list shows it once the record reaches
  // them (_syncPhoto), and the history says who changed it. The account's list keeps no
  // picture: its rooms' record has no place for one, and every room on it opens at boot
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

  // The room's picture as its view says now, as a data URL (trust.photoUrl) or null; the view
  // hears it with the list ('update')
  async _syncPhoto(live) {
    const photo = photoUrl(await live.room.details.getPhoto())
    if (photo === live.photo) return
    live.photo = photo
    this.account.emit('update')
  }

  // Turn Ask to join on or off for a room's calls: its owner or an admin, never in a secure room.
  // Refused here as apply would refuse it on every peer. Turned on while a call goes on, everyone
  // in it now is let in first (verdicts go before the record), those this device has no link to
  // that the others seat too (presence.js unlinked), so nobody in it loses their seat.
  // Every member's list says it once the record reaches them (_syncAskToJoin), and the history
  // says who turned it on or off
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

  // Whether the room's calls ask to join, as its view says now: its presence follows, and
  // the view hears it with the list ('update')
  async _syncAskToJoin(id, live) {
    const on = !live.room.secure && (await live.room.details.getAskToJoin())
    live.presence.joinAsks.setAskToJoin(on)
    if (on === live.askToJoin) return
    live.askToJoin = on
    this.account.emit('update')
  }

  // You ask to join the room's call while its Ask to join is on: your device says so to
  // the room's people online, and the owner and the admins see you ask; nothing of the call comes
  // or goes until one of them lets you in ('call-ask'), and then your window joins it. One ask a
  // minute after a denial. A secure room has none of it
  askToJoin(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!this.account.identity) throw new Error('Calls need an identity')
    if (live.room.secure) throw new Error(NO_ASKING)
    if (live.banned.has(this.account.me)) throw new Error(REMOVED)
    if (live.call) return
    if (live.presence.removals.isOut(this.account.me)) throw new Error(TAKEN_OUT)
    if (Date.now() - (live.deniedAt ?? -Infinity) < ASK_WAIT) throw new Error(ASK_AGAIN)
    // let into the call that goes on already (a window that opened again forgot it): it joins
    const call = this.account.callState._callIdOf(live)
    if (call !== null && live.presence.joinAsks.letIn(this.account.me, call)) {
      this._emitAsk(roomId, live, 'admit', call)
      return
    }
    live.presence.joinAsks.ask(call)
    this._emitAsk(roomId, live, null, live.presence.asking)
  }

  // Your ask withdrawn (Cancel, or the lobby left)
  cancelAsk(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    live.presence.joinAsks.cancelAsk()
    this._emitAsk(roomId, live, null, null)
  }

  // The room's owner or an admin lets these people (identity keys) into the call that goes on, or
  // doesn't: each one signed here and passed on by every device. Returns how many
  // connections the verdicts went to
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

  // Who waits to join the room's call, to its owner and admins only: [{ key, call, ms,
  // older }], ms since this device first saw them wait, the first first; older: in the call on an app
  // that can't ask (one before 1.0.20, a phone's), which has no seat until let in all the same
  _emitAsks(id, live) {
    const now = Date.now()
    const hosts =
      !live.room.secure && may.admit(this.account.callState._roleOf(live, this.account.me))
    const asks = hosts ? [...live.presence.asks] : []
    const view = asks.map(([key, { call, at, older }]) => ({
      key,
      call,
      ms: Math.max(0, now - at),
      older
    }))
    const said = JSON.stringify(view.map(({ key, call, older }) => [key, call, older]))
    if (said === live.asksSent) return
    live.asksSent = said
    this.account.emit('call-asks', id, view)
  }

  // Where your own ask stands: { asking (the call it asks, an id or 'new', or null),
  // heard (an owner's or an admin's device said it saw it), answer ('admit', 'deny' or null), call }
  _emitAsk(id, live, answer, call) {
    const asking = live.presence.asking
    this.account.emit('call-ask', id, { asking, heard: live.presence.askHeard, answer, call })
  }

  // Your ask was answered, or seen: a denial waits a minute before you ask again
  _onAsk(id, live, { answer, call }) {
    if (answer === 'deny') live.deniedAt = Date.now()
    this._emitAsk(id, live, answer, call)
  }

  // { who, mayRecord, mayChange } for this identity; a secure room has no rule (who: null)
  async getRecordingRule(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    await this.account.callState._refreshRoles(live)
    return await this._recordingRuleOf(live)
  }

  // The room's owner or an admin says who may record its calls, as for Ask to join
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

  // You record the call you're in, on this device: everyone in it sees you do (presence's
  // `recording`). offset: ms from the call's start, the basis of its transcript's startMs
  async startRecording(roomId, name) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.call) throw new Error('Join the call first')
    if (live.room.secure) throw new Error(NO_RECORDING)
    if (!(await this.getRecordingRule(roomId)).mayRecord) throw new Error(NOT_RECORDER)
    const recording = await this._recordings().start({
      roomId,
      callId: live.call.id,
      offset: Date.now() - live.call.start,
      name
    })
    this._syncRecording(roomId)
    return recording
  }

  // Resolves false once the disk is full: the piece was not kept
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

  // The window that recorded went away: its recordings end, and say so to the calls they were in
  async endRecordings() {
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

  // Erases a secure room: everyone: the owner erases it for all its members (they're
  // told now, and by a record for the ones offline), else only on this device
  async eraseRoom(roomId, { everyone = false } = {}) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.room.secure) throw new Error('Only a secure room can be erased')
    if (everyone && (await live.room.getOwner()) !== this.account.me) {
      throw new Error("Only the room's owner can erase it for everyone")
    }
    await this._erase(roomId, everyone ? { everyone, reason: 'owner' } : { reason: 'you' })
  }

  // One erase per room at a time; asking again while it runs waits for the same one
  _erase(id, opts) {
    if (!this.account._erasing.has(id)) {
      const erasing = this._eraseNow(id, opts).finally(() => this.account._erasing.delete(id))
      this.account._erasing.set(id, erasing)
    }
    return this.account._erasing.get(id)
  }

  // Leave its call without a trace, tell the others (everyone), close the room and its
  // network, then wipe its store and its directory, where its key was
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

  // A secure room's place goes: the room, its network, every core in its store (purged),
  // then its directory, with the file that opened it again and its message keys. Once only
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
    await space.file.close() // a write on its way lands before the directory goes
    await removeDir(space.dir)
  }

  // A secure room's place closes and stays, for the next start (a quit or a restart)
  async _shut(id) {
    const space = this.account._spaces.get(id)
    this.account._spaces.delete(id)
    clearTimeout(space.timer)
    await space.net.close()
    await space.file.close()
    await space.store.close()
  }
}
