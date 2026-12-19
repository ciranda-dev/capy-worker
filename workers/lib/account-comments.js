const b4a = require('b4a')
const logged = require('./logged')
const { anchorOf, commentOf, commentsView, isAnchor } = require('./comments')
const { isCallId } = require('./rules')
const { may, roleIn } = require('./roles')
const { toView, askLocked } = require('./account-view')

module.exports = class AccountComments {
  constructor(account) {
    this.account = account
    this._ending = new Set()
  }

  async addComment(roomId, fields) {
    const comment = commentOf(fields)
    const room = await this._commenting(roomId, comment)
    return await room.comments.addComment(comment)
  }

  async _voiceAnchor(roomId, kind, fields) {
    if (kind !== 'voice') throw new Error('A comment is a voice message or a text')
    const anchor = anchorOf(fields)
    await this._commenting(roomId, anchor)
    return anchor
  }

  async _voiceEnded(room, clipId) {
    const message = await room.base.view.get('@capy/messages', { id: clipId })
    if (!isAnchor(message.info.comment) || message.deleted) return
    const comment = { ...message.info.comment, voice: clipId }
    try {
      await room.base.update()
      const why = await room.comments._refusal(
        room.base.view,
        { ...comment, key: room.identity.key },
        room.base.local.key
      )
      if (why !== null) throw new Error(why)
      await room.comments.addComment(comment)
    } catch (err) {
      await this._dropVoice(room, clipId).catch(logged('voice comment'))
      throw err
    }
  }

  async _dropVoice(room, clipId) {
    const message = await room.base.view.get('@capy/messages', { id: clipId })
    if (!isAnchor(message.info.comment) || !(await room.comments._unheld(clipId))) return
    if (await room.edits.mayDelete(clipId)) await room.edits.deleteMessage(clipId)
  }

  async _sweep(room) {
    if (!room.identity || room.secure) return
    await room.base.update()
    for (const id of await room.comments._strays()) {
      if (!this._ending.has(id)) await this._dropVoice(room, id).catch(logged('voice comment'))
    }
  }

  async _commenting(roomId, anchor) {
    this.account.roomOpen._keeping(roomId)
    const room = await this.account.roomOpen._posting(roomId)
    if (!this.account.identity) throw new Error('Comments need an identity')
    const comment = { ...anchor, voice: '', key: this.account.identity.key }
    const why = await room.comments._refusal(room.base.view, comment, room.base.local.key)
    if (why !== null) throw new Error(why)
    return room
  }

  async _knows(roomId, callId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (live.calls.has(callId)) return true
    return (await live.room.calls.getAttendance(callId)).length > 0
  }

  // the message goes first: a comment whose message is gone isn't shown, and deleting it again finishes what failed
  async deleteComment(roomId, callId, id) {
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Comments need an identity')
    const current = isCallId(callId) ? await room.comments.getComment(callId, id) : null
    if (!current || current.deleted) throw new Error('Comment not found')
    const me = this.account.identity.key
    if (!b4a.equals(current.key, me) && !(await this._moderates(room))) {
      throw new Error('Only its author, the room’s owner, an admin or a moderator can delete it')
    }
    if (current.voice !== '' && (await room.edits.mayDelete(current.voice))) {
      await room.edits.deleteMessage(current.voice)
    }
    await room.comments.deleteComment(current)
  }

  async getComments(roomId, callId) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    const room = this.account.roomOpen._room(roomId)
    const moderates = !!this.account.identity && (await this._moderates(room))
    const comments = commentsView(await this.shownIn(room, callId), {
      me: this.account.me,
      moderates
    })
    const blocked = this.account.contactBook._blocked()
    const recordings = []
    const locked = []
    for (const { id } of await room.comments.getRecordings(callId)) {
      const message = await room.getMessage(id)
      if (message.deleted) continue
      if (message.locked) {
        locked.push(message)
        continue
      }
      const view = toView(message, room, this.account.me)
      if (!view.files || blocked.has(view.from)) continue
      recordings.push({
        id,
        offsetMs: message.info.recording.offsetMs,
        from: view.from,
        files: view.files
      })
    }
    askLocked(room, locked)
    return { callId, comments, recordings, waiting: locked.map((message) => message.id) }
  }

  async shownIn(room, callId = null) {
    const blocked = this.account.contactBook._blocked()
    return (await room.comments.getShown(callId)).filter(
      (record) => !blocked.has(b4a.toString(record.key, 'hex'))
    )
  }

  async _moderates(room) {
    return may.delete(await roleIn(room.base.view, this.account.identity.key))
  }
}
