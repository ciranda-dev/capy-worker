const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const RoomMedia = require('./room-media')
const { signable } = require('./identity')
const {
  isCommentRecord,
  isAnchor,
  isRecording,
  newCommentId,
  PER_CALL,
  PER_PERSON
} = require('./comments')
const { PER_PERSON: EACH } = require('./limits')
const { may, roleIn } = require('./roles')
const { mutedIn, deviceMutedIn, writersIn, isSecure, counted, bump } = require('./room-view')

const MUTED = 'You’re muted in this room'
const CLIP = 'comment-clip/'

module.exports = class RoomComments {
  constructor(room) {
    this.room = room
  }

  _addCommentRoutes() {
    this.room.router.add('@capy/set-call-comment', async (data, context) => {
      if (
        !isCommentRecord(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.callComment))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      const view = context.view
      const current = await view.get('@capy/call-comments', { callId: data.callId, id: data.id })
      if (data.deleted) {
        if (!current || current.deleted) return
        if (!b4a.equals(current.key, data.key) && !may.delete(await roleIn(view, data.key))) return
        await view.insert('@capy/call-comments', tombstoneOf(current))
        return
      }
      if (current || (await this._refusal(view, data, context.from)) !== null) return
      // the refusal held it to its share in all calls
      await bump(view, 'person/comments/' + b4a.toString(data.key, 'hex'), 1)
      const all = 'comments/' + data.callId
      const seq = await counted(view, all)
      await bump(view, all, 1)
      await bump(view, all + '/' + b4a.toString(data.key, 'hex'), 1)
      if (data.voice !== '') await bump(view, CLIP + data.voice, 1)
      await view.insert('@capy/call-comments', { ...data, seq, writer: context.from })
    })
  }

  // asked of this device's own view before it appends, so what it writes counts
  async _refusal(view, data, from) {
    if ((await mutedIn(view, data.key)) || (await deviceMutedIn(view, from))) return MUTED
    const query = { gte: { callId: data.callId }, lte: { callId: data.callId } }
    let end = -1
    for await (const attendance of view.find('@capy/attendance', query)) {
      end = Math.max(end, attendance.leftMs)
    }
    if (end === -1) return 'That call isn’t in this room'
    if (data.momentMs > end) return 'That moment is after the call ended'
    const all = 'comments/' + data.callId
    const own = all + '/' + b4a.toString(data.key, 'hex')
    const person = 'person/comments/' + b4a.toString(data.key, 'hex')
    if ((await counted(view, all)) >= PER_CALL || (await counted(view, own)) >= PER_PERSON) {
      return 'This call has all the comments it can keep'
    }
    if ((await counted(view, person)) >= EACH.comments) {
      return 'You have all the comments you can keep'
    }
    if (data.voice !== '' && !(await voiceTakes(view, data, from))) {
      return 'That voice comment can’t be kept'
    }
    return null
  }

  async _noteMessage(view, message) {
    const { recording, media, big, comment, clip, kind } = message.info
    if (isRecording(recording) && (media !== undefined || big !== undefined)) {
      await view.insert('@capy/call-recordings', { callId: recording.callId, id: message.id })
    }
    if (clip === true && kind === 'voice' && isAnchor(comment)) {
      await bump(view, CLIP + message.id, 1)
    }
  }

  async _purge(view, target) {
    const writers = new Set((await writersIn(view, target)).map((key) => b4a.toString(key, 'hex')))
    const theirs = []
    for await (const comment of view.find('@capy/call-comments', {})) {
      if (comment.deleted) continue
      if (b4a.equals(comment.key, target) || writers.has(b4a.toString(comment.writer, 'hex'))) {
        theirs.push(comment)
      }
    }
    for (const comment of theirs) await view.insert('@capy/call-comments', tombstoneOf(comment))
  }

  async _unheld(id) {
    return (await counted(this.room.base.view, CLIP + id)) === 1
  }

  async _strays() {
    const view = this.room.base.view
    const own = b4a.toString(this.room.base.local.key, 'hex')
    const range = { gte: { name: CLIP }, lt: { name: CLIP.slice(0, -1) + '0' } }
    const ids = []
    for await (const { name, count } of view.find('@capy/counters', range)) {
      const id = name.slice(CLIP.length)
      if (count !== 1 || this.room._clips.has(id)) continue
      const message = await view.get('@capy/messages', { id })
      if (!message.deleted && message.info.from === own) ids.push(id)
    }
    return ids
  }

  async addComment({ callId, momentMs, text = '', voice = '' }) {
    const comment = { callId, id: newCommentId(), momentMs, text, voice, deleted: false }
    const record = this.room.meetings._sign(comment, 'callComment')
    await this.room._append(Dispatch.encode('@capy/set-call-comment', record))
    return record.id
  }

  async deleteComment({ callId, id, momentMs }) {
    const record = this.room.meetings._sign(
      { callId, id, momentMs, text: '', voice: '', deleted: true },
      'callComment'
    )
    await this.room._append(Dispatch.encode('@capy/set-call-comment', record))
  }

  async getComment(callId, id) {
    return await this.room.base.view.get('@capy/call-comments', { callId, id })
  }

  async getComments(callId = null) {
    const query = callId === null ? {} : { gte: { callId }, lte: { callId } }
    return await this.room.base.view.find('@capy/call-comments', query).toArray()
  }

  async getShown(callId = null) {
    const view = this.room.base.view
    const shown = []
    for (const record of await this.getComments(callId)) {
      if (record.deleted) continue
      if (record.voice !== '') {
        const message = await view.get('@capy/messages', { id: record.voice })
        if (message.deleted || (await RoomMedia.voiceRefusedIn(view, record.voice))) continue
      }
      shown.push(record)
    }
    return shown
  }

  async getRecordings(callId) {
    const query = { gte: { callId }, lte: { callId } }
    return await this.room.base.view.find('@capy/call-recordings', query).toArray()
  }
}

function tombstoneOf(comment) {
  return { ...comment, text: '', voice: '', deleted: true }
}

async function voiceTakes(view, data, from) {
  const message = await view.get('@capy/messages', { id: data.voice })
  if (!message || message.deleted) return false
  const { info } = message
  if (info.from !== b4a.toString(from, 'hex')) return false
  if (!isAnchor(info.comment) || info.comment.callId !== data.callId) return false
  if (info.comment.momentMs !== data.momentMs) return false
  if ((await counted(view, CLIP + data.voice)) !== 1) return false
  const range = { gte: { id: data.voice + '/' }, lt: { id: data.voice + '0' } }
  const [last] = await view.find('@capy/videos', range, { reverse: true, limit: 1 }).toArray()
  if (!last?.info.end) return false
  return !(await RoomMedia.voiceRefusedIn(view, data.voice))
}
