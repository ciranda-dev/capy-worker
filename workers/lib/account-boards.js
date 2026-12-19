const b4a = require('b4a')
const { tagOf } = require('./tasks')
const { savedOf, libraryOf } = require('./library')
const { may } = require('./roles')
const { record } = require('./checks')
const {
  isCallId,
  canvasOpsOf,
  canvasLiveOf,
  noteOpsOf,
  MAX_NOTE_BLOCKS,
  MAX_NOTE_RECORDS,
  MAX_NOTE_EDITS,
  byPlace
} = require('./rules')
const { newCallId } = require('./account-call')

const ONLY_UNLOCK = 'Only whoever locked the board, the room’s owner or an admin can unlock it'

module.exports = class AccountBoards {
  constructor(account) {
    this.account = account
  }

  sendCanvas(roomId, fields) {
    this.account.roomOpen._keeping(roomId)
    const live = canvasLiveOf(fields)
    return this.account.roomOpen._liveOf(roomId).presence.messages.sendCanvas(live)
  }

  async saveCanvas(roomId, { boardId, elements }) {
    if (!isCallId(boardId)) throw new Error('boardId must be a call id')
    const ops = canvasOpsOf(elements)
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('The canvas needs an identity')
    await room.calls.setCanvas(boardId, ops)
  }

  async lockCanvas(roomId, { boardId, locked } = {}) {
    if (!isCallId(boardId)) throw new Error('boardId must be a call id')
    if (typeof locked !== 'boolean') throw new Error('locked must be true or false')
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('The canvas needs an identity')
    const lock = await room.calls.getCanvasLock(boardId)
    if (!!lock === locked) return
    if (lock && !(await room.calls.mayChangeBoard(boardId))) throw new Error(ONLY_UNLOCK)
    await room.calls.setCanvasLock(boardId, locked)
  }

  async getCanvasLock(roomId, boardId) {
    if (!isCallId(boardId)) throw new Error('boardId must be a call id')
    const room = this.account.roomOpen._room(roomId)
    const lock = await room.calls.getCanvasLock(boardId)
    if (!lock) return null
    const may = await room.calls.mayChangeBoard(boardId)
    return { by: b4a.toString(lock.key, 'hex'), at: lock.at, may }
  }

  async getCanvas(roomId, boardId) {
    if (!isCallId(boardId)) throw new Error('boardId must be a call id')
    const records = await this.account.roomOpen._room(roomId).calls.getCanvas(boardId)
    return records.map((record) => ({
      id: record.id,
      data: record.data,
      at: record.at,
      deleted: record.deleted,
      by: b4a.toString(record.key, 'hex')
    }))
  }

  async saveBoard(roomId, fields) {
    const { name, template, from, elements } = savedOf(fields)
    const ops = elements.map((element) => canvasOpsOf([element])[0])
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('The canvas needs an identity')
    const at = Date.now()
    const id = newCallId(at)
    for (let i = 0; i < ops.length; i += 200) await room.calls.setCanvas(id, ops.slice(i, i + 200))
    await room.calls.setBoard({ id, name, template, from, count: ops.length, deleted: false, at })
    return id
  }

  async getBoards(roomId) {
    return libraryOf(await this.account.roomOpen._keeping(roomId).calls.getBoards())
  }

  async removeBoard(roomId, id) {
    const room = this.account.roomOpen._keeping(roomId)
    const current = await room.calls.getBoard(id)
    if (!current || current.deleted) throw new Error('This board isn’t in the library')
    if (!this.account.identity || !b4a.equals(current.key, this.account.identity.key)) {
      throw new Error('Only whoever saved a board removes it')
    }
    const { template, from, count } = current
    const at = Math.max(Date.now(), current.at + 1)
    await room.calls.setBoard({ id, name: '', template, from, count, deleted: true, at })
  }

  watchCanvas(roomId, boardId) {
    if (!isCallId(boardId)) throw new Error('boardId must be a call id')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.boards.has(boardId)) live.boards.set(boardId, null)
    live.push()
  }

  unwatchCanvas(roomId, boardId) {
    this.account.roomOpen._liveOf(roomId).boards.delete(boardId)
  }

  sendNote(roomId, { callId, note }) {
    this.account.roomOpen._keeping(roomId)
    const live = canvasLiveOf({ boardId: callId, note })
    return this.account.roomOpen._liveOf(roomId).presence.messages.sendCanvas(live)
  }

  async saveNote(roomId, { callId, ops }) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    const blocks = noteOpsOf(ops)
    const room = await this.account.roomOpen._posting(roomId)
    this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Notes need an identity')
    if (
      (await room.calls.countNoteEdits(callId, this.account.identity.key)) + blocks.length >
      MAX_NOTE_EDITS
    ) {
      throw new Error('You made as many changes to these notes as a call allows')
    }
    const kept = new Map((await room.calls.getNotes(callId)).map((block) => [block.id, block]))
    let lines = [...kept.values()].filter((block) => !block.deleted).length
    let records = kept.size
    for (const block of blocks) {
      const current = kept.get(block.id)
      if (!current) {
        records++
        if (!block.deleted) lines++
      } else if (!current.deleted && block.deleted) {
        lines--
      }
    }
    if (records > MAX_NOTE_RECORDS || lines > MAX_NOTE_BLOCKS) {
      throw new Error(`A note holds up to ${MAX_NOTE_BLOCKS} lines`)
    }
    await room.calls.setNotes(callId, blocks)
  }

  async getNote(roomId, callId) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    const room = this.account.roomOpen._room(roomId)
    if (room.secure) return []
    const records = await room.calls.getNotes(callId)
    return records
      .map((block) => ({
        id: block.id,
        kind: block.kind,
        text: block.text,
        done: block.done,
        owner: block.owner,
        task: block.task,
        pos: block.pos,
        deleted: block.deleted,
        base: block.base,
        at: block.at,
        by: b4a.toString(block.key, 'hex')
      }))
      .sort(byPlace)
  }

  watchNote(roomId, callId) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.notes.has(callId)) live.notes.set(callId, null)
    live.push()
  }

  unwatchNote(roomId, callId) {
    this.account.roomOpen._liveOf(roomId).notes.delete(callId)
  }

  async noteTask(roomId, { callId, id }) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Notes need an identity')
    const block = (await room.calls.getNotes(callId)).find((item) => item.id === id)
    if (!block || block.deleted || block.kind !== 'check' || block.text.trim() === '') {
      throw new Error('Only a checkbox with words in it becomes a task')
    }
    const taskId = callId + '.' + tagOf('note:' + id)
    const link = await room.meetings.getCallMeeting(callId)
    const task = {
      id: taskId,
      title: block.text.trim().slice(0, 300),
      owner: block.owner,
      done: block.done,
      callId,
      ...(link && { meetingId: link.meetingId + '@' + link.occurrence })
    }
    if (!(await room.calls.getTask(taskId))) await this.account.tasks.setTask(roomId, task)
    if (block.task !== taskId) {
      const { id: blockId, kind, text, done, owner, pos, deleted } = block
      await room.calls.setNotes(callId, [
        { id: blockId, kind, text, done, owner, task: taskId, pos, deleted, base: block.at }
      ])
    }
    return taskId
  }
}
