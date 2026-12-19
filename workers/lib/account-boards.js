// Account's methods for a call's canvas, saved boards and shared notes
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

// What unlocking a board someone else locked answers (the view says it too)
const ONLY_UNLOCK = 'Only whoever locked the board, the room’s owner or an admin can unlock it'

module.exports = class AccountBoards {
  constructor(account) {
    this.account = account
  }

  // The call's canvas: live edits or a cursor to the people in the call
  sendCanvas(roomId, fields) {
    this.account.roomOpen._keeping(roomId) // a secure room has no canvas
    const live = canvasLiveOf(fields)
    return this.account.roomOpen._liveOf(roomId).presence.messages.sendCanvas(live)
  }

  // Elements whose edit settled, kept in the room on the call's board
  async saveCanvas(roomId, { boardId, elements }) {
    if (!isCallId(boardId)) throw new Error('boardId must be a call id')
    const ops = canvasOpsOf(elements)
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('The canvas needs an identity')
    await room.calls.setCanvas(boardId, ops)
  }

  // A call's board locked or unlocked for everyone. While it's locked, every
  // device's apply takes its changes only from whoever locked it, the room's owner and its admins,
  // and only they unlock it
  async lockCanvas(roomId, { boardId, locked } = {}) {
    if (!isCallId(boardId)) throw new Error('boardId must be a call id')
    if (typeof locked !== 'boolean') throw new Error('locked must be true or false')
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('The canvas needs an identity')
    const lock = await room.calls.getCanvasLock(boardId)
    if (!!lock === locked) return // it already is
    if (lock && !(await room.calls.mayChangeBoard(boardId))) throw new Error(ONLY_UNLOCK)
    await room.calls.setCanvasLock(boardId, locked)
  }

  // A board's lock: null while it isn't locked, or { by (who locked it, hex), at, may (whether
  // this identity may change it and unlock it) }
  async getCanvasLock(roomId, boardId) {
    if (!isCallId(boardId)) throw new Error('boardId must be a call id')
    const room = this.account.roomOpen._room(roomId)
    const lock = await room.calls.getCanvasLock(boardId)
    if (!lock) return null
    const may = await room.calls.mayChangeBoard(boardId)
    return { by: b4a.toString(lock.key, 'hex'), at: lock.at, may }
  }

  // A board's kept elements: [{ id, data, at, deleted, by }]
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

  // A board saved to the room's library: its elements under an id of their own (shaped
  // like a call's, so the room keeps them as any board), then the record that names it.
  // { name, template?, from?, elements } → the saved board's id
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

  // The room's library, newest first: [{ id, name, template, from, count, at, by }]
  async getBoards(roomId) {
    return libraryOf(await this.account.roomOpen._keeping(roomId).calls.getBoards())
  }

  // A saved board out of the library, by whoever saved it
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

  // The view shows a board: it gets `canvas` again whenever the room changes it
  watchCanvas(roomId, boardId) {
    if (!isCallId(boardId)) throw new Error('boardId must be a call id')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.boards.has(boardId)) live.boards.set(boardId, null)
    live.push()
  }

  unwatchCanvas(roomId, boardId) {
    this.account.roomOpen._liveOf(roomId).boards.delete(boardId)
  }

  // The shared notes of a call, a document of blocks that everyone in the call edits.
  // Where you are typing goes to the people in the call as it happens (presence), the block
  // once it settles into the room; a secure room keeps no notes
  sendNote(roomId, { callId, note }) {
    this.account.roomOpen._keeping(roomId)
    const live = canvasLiveOf({ boardId: callId, note })
    return this.account.roomOpen._liveOf(roomId).presence.messages.sendCanvas(live)
  }

  // Blocks you changed: { callId, ops: [{ id, kind, text, done, owner, task, pos, deleted,
  // base }] }. A person has MAX_NOTE_EDITS changes to a call's notes, and a document
  // MAX_NOTE_BLOCKS lines to see, so a save past those says so here instead of being skipped
  // by every peer's apply without a word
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

  // A call's blocks in order, removed ones included (as `deleted`): [{ id, kind, text, done,
  // owner, task, pos, deleted, base, at, by }]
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

  // The view shows a call's notes: it gets `note` again whenever the room changes them
  watchNote(roomId, callId) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.notes.has(callId)) live.notes.set(callId, null)
    live.push()
  }

  unwatchNote(roomId, callId) {
    this.account.roomOpen._liveOf(roomId).notes.delete(callId)
  }

  // A checkbox of the notes becomes a task of the room, its owner the one an @name made
  // it, once: the task's id comes from the block, so asking again finds it. Resolves to the id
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
