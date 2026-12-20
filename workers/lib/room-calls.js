const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const { signable } = require('./identity')
const {
  MAX_TALK_BATCHES,
  MAX_NOTE_RECORDS,
  MAX_NOTE_EDITS,
  canvasDataOf,
  MAX_CANVAS_ELEMENTS,
  MAX_CANVAS_PER_AUTHOR,
  MAX_CALL_SEGMENTS,
  MAX_CALL_CHARS,
  MAX_PERSON_SEGMENTS,
  MAX_PERSON_CHARS,
  MAX_READ_SEGMENTS
} = require('./rules')
const { isTaskRecord } = require('./tasks')
const { MAX_POLLS, MAX_POLLS_PER_WRITER } = require('./poll')
const {
  isDecisionRecord,
  mayReplace,
  PER_CALL,
  isReviewRecord,
  isDissentRecord
} = require('./decisions')
const library = require('./library')
const { record, replaces, nextAt } = require('./checks')
const { may, roleIn } = require('./roles')
const { mutedIn, isSecure, counted, bump, another } = require('./room-view')

module.exports = class RoomCalls {
  constructor(room) {
    this.room = room
  }

  _addCallRoutes() {
    this.room.router.add('@capy/add-segment', async (data, context) => {
      if (
        !record.segment(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.segment))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      const at = { callId: data.callId, startMs: data.startMs, key: data.key }
      if (await context.view.get('@capy/segments', at)) return
      const who = b4a.toString(data.key, 'hex')
      const call = 'segments/' + data.callId + '/' + who
      const all = 'segments/' + who
      const chars = data.text.length
      const [n, c, total, totalChars] = await Promise.all([
        counted(context.view, call),
        counted(context.view, call + '/chars'),
        counted(context.view, all),
        counted(context.view, all + '/chars')
      ])
      if (
        n >= MAX_CALL_SEGMENTS ||
        c + chars > MAX_CALL_CHARS ||
        total >= MAX_PERSON_SEGMENTS ||
        totalChars + chars > MAX_PERSON_CHARS
      ) {
        return
      }
      await bump(context.view, call, 1)
      await bump(context.view, call + '/chars', chars)
      await bump(context.view, all, 1)
      await bump(context.view, all + '/chars', chars)
      await context.view.insert('@capy/segments', data)
    })
    this.room.router.add('@capy/add-talk', async (data, context) => {
      if (
        !record.talk(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.talk))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      const at = { callId: data.callId, key: data.key, startMs: data.startMs }
      if (await context.view.get('@capy/talks', at)) return
      const own = {
        gte: { callId: data.callId, key: data.key },
        lte: { callId: data.callId, key: data.key }
      }
      const batches = await context.view
        .find('@capy/talks', { ...own, limit: MAX_TALK_BATCHES })
        .toArray()
      if (batches.length >= MAX_TALK_BATCHES) return
      if (!(await another(context.view, 'talks', data.key))) return
      await context.view.insert('@capy/talks', data)
    })
    this.room.router.add('@capy/set-note', async (data, context) => {
      if (
        !record.note(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.note))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      if (await mutedIn(context.view, data.key)) return
      const at = { callId: data.callId, id: data.id }
      const current = await context.view.get('@capy/notes', at)
      if (current) {
        if (data.base === 0 || current.deleted) return
        if (!data.deleted && !replaces(current, data, { keyTie: true })) return
      } else if (data.base !== 0) {
        return
      } else {
        const own = { gte: { callId: data.callId }, lte: { callId: data.callId } }
        const blocks = await context.view
          .find('@capy/notes', { ...own, limit: MAX_NOTE_RECORDS })
          .toArray()
        if (blocks.length >= MAX_NOTE_RECORDS) return
      }
      const edits = 'note-edits:' + data.callId + ':' + b4a.toString(data.key, 'hex')
      if ((await counted(context.view, edits)) >= MAX_NOTE_EDITS) return
      if (!(await another(context.view, 'noteEdits', data.key))) return
      await bump(context.view, edits, 1)
      await context.view.insert('@capy/notes', data)
    })
    this.room.router.add('@capy/set-poll', async (data, context) => {
      if (
        !record.poll(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.poll))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      if (await mutedIn(context.view, data.key)) return
      if (await context.view.get('@capy/polls', { callId: data.callId, id: data.id })) return
      const all = 'polls:' + data.callId
      const own = all + ':' + b4a.toString(data.key, 'hex')
      if ((await counted(context.view, all)) >= MAX_POLLS) return
      if ((await counted(context.view, own)) >= MAX_POLLS_PER_WRITER) return
      if (!(await another(context.view, 'polls', data.key))) return
      await bump(context.view, all, 1)
      await bump(context.view, own, 1)
      await context.view.insert('@capy/polls', data)
    })
    this.room.router.add('@capy/set-attendance', async (data, context) => {
      if (
        !record.attendance(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.attendance))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      const current = await context.view.get('@capy/attendance', {
        callId: data.callId,
        key: data.key
      })
      if (current) {
        data.joinedMs = Math.min(current.joinedMs, data.joinedMs)
        data.leftMs = Math.max(current.leftMs, data.leftMs)
      } else if (!(await another(context.view, 'calls', data.key))) {
        return
      }
      await context.view.insert('@capy/attendance', data)
    })
    this.room.router.add('@capy/set-minutes', async (data, context) => {
      if (
        !record.minutes(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.minutes))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      const current = await context.view.get('@capy/call-minutes', { callId: data.callId })
      if (!replaces(current, data)) return
      if (!current && !(await another(context.view, 'minutes', data.key, 'calls'))) return
      await context.view.insert('@capy/call-minutes', data)
    })
    this.room.router.add('@capy/set-canvas', async (data, context) => {
      if (
        !record.canvas(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.canvas))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      const lock = await lockOf(context.view, data.boardId)
      if (lock && !(await mayChangeLocked(context.view, lock, data.key))) return
      const current = await context.view.get('@capy/canvas', { boardId: data.boardId, id: data.id })
      if (current) {
        if (!replaces(current, data, { keyTie: true })) return
      } else {
        const all = 'canvas:' + data.boardId
        const own = all + ':' + b4a.toString(data.key, 'hex')
        if ((await counted(context.view, all)) >= MAX_CANVAS_ELEMENTS) return
        if ((await counted(context.view, own)) >= MAX_CANVAS_PER_AUTHOR) return
        if (!(await another(context.view, 'canvas', data.key))) return
        await bump(context.view, all, 1)
        await bump(context.view, own, 1)
      }
      await context.view.insert('@capy/canvas', { ...data, data: canvasDataOf(data.data) })
    })
    this.room.router.add('@capy/lock-canvas', async (data, context) => {
      if (
        !record.canvasLock(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.canvasLock))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      const current = await context.view.get('@capy/canvas-locks', { boardId: data.boardId })
      if (!replaces(current, data)) return
      const locked = !!(current && current.locked)
      if (data.locked === locked) return
      if (locked && !(await mayChangeLocked(context.view, current, data.key))) return
      if (!current && !(await another(context.view, 'canvas', data.key))) return
      await context.view.insert('@capy/canvas-locks', data)
    })
    this.room.router.add('@capy/set-task', async (data, context) => {
      if (
        !isTaskRecord(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.task))
      ) {
        return
      }
      const current = await context.view.get('@capy/tasks', { id: data.id })
      if (current && current.at > data.at) return
      if (!current && !(await another(context.view, 'tasks', data.key))) return
      await context.view.insert('@capy/tasks', {
        ...data,
        ...(await this._assignment(context.view, current, data))
      })
    })
    this.room.router.add('@capy/set-decision', async (data, context) => {
      if (
        !isDecisionRecord(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.decision))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      const current = await context.view.get('@capy/decisions', {
        callId: data.callId,
        id: data.id
      })
      if (!mayReplace(current, data)) return
      if (!current) {
        const own = { gte: { callId: data.callId }, lte: { callId: data.callId } }
        const marked = await context.view.find('@capy/decisions', own).toArray()
        if (marked.filter((item) => b4a.equals(item.key, data.key)).length >= PER_CALL) return
        if (!(await another(context.view, 'decisions', data.key))) return
      }
      await context.view.insert('@capy/decisions', data)
    })
    this.room.router.add('@capy/set-decision-review', async (data, context) => {
      if (
        !isReviewRecord(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.decisionReview))
      ) {
        return
      }
      const { callId, id, replacedBy } = data
      if (!(await standing(context.view, callId, id))) return
      if (replacedBy !== '' && !(await standing(context.view, ...replacedBy.split('/')))) return
      const current = await context.view.get('@capy/decision-reviews', { callId, id })
      if (!replaces(current, data, { keyTie: true })) return
      await context.view.insert('@capy/decision-reviews', data)
    })
    this.room.router.add('@capy/set-dissent', async (data, context) => {
      if (
        !isDissentRecord(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.dissent))
      ) {
        return
      }
      const decision = await standing(context.view, data.callId, data.id)
      if (!decision || b4a.equals(decision.key, data.key)) return
      const { callId, id, key } = data
      const current = await context.view.get('@capy/dissents', { callId, id, key })
      if (!replaces(current, data)) return
      await context.view.insert('@capy/dissents', data)
    })
    this.room.router.add('@capy/set-board', async (data, context) => {
      if (
        !library.isBoardRecord(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.board))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      const current = await context.view.get('@capy/boards', { id: data.id })
      if (!library.mayReplace(current, data)) return
      if (!current) {
        const all = await context.view.find('@capy/boards', {}).toArray()
        const own = all.filter((item) => b4a.equals(item.key, data.key))
        if (own.length >= library.PER_PERSON) return
      }
      await context.view.insert('@capy/boards', data)
    })
  }

  async addSegment(segment) {
    await this.room._append(
      Dispatch.encode('@capy/add-segment', this.room.meetings._sign(segment, 'segment'))
    )
  }

  async addTalk({ callId, intervals }) {
    const batch = { callId, startMs: intervals[0][0], intervals }
    await this.room._append(
      Dispatch.encode('@capy/add-talk', this.room.meetings._sign(batch, 'talk'))
    )
  }

  async setNotes(callId, blocks) {
    const records = []
    for (const block of blocks) {
      const current = await this.room.base.view.get('@capy/notes', { callId, id: block.id })
      const signed = this.room.meetings._sign({ callId, ...block, at: nextAt(current) }, 'note')
      records.push(Dispatch.encode('@capy/set-note', signed))
    }
    await this.room._append(records)
  }

  async getNotes(callId) {
    const query = { gte: { callId }, lte: { callId } }
    return await this.room.base.view.find('@capy/notes', query).toArray()
  }

  async countNoteEdits(callId, key) {
    return await counted(
      this.room.base.view,
      'note-edits:' + callId + ':' + b4a.toString(key, 'hex')
    )
  }

  async setAttendance(attendance) {
    await this.room._append(
      Dispatch.encode('@capy/set-attendance', this.room.meetings._sign(attendance, 'attendance'))
    )
  }

  async setMinutes({ callId, minutes, model }) {
    const at = nextAt(await this.getMinutes(callId))
    const record = this.room.meetings._sign({ callId, at, model, minutes }, 'minutes')
    await this.room._append(Dispatch.encode('@capy/set-minutes', record))
    return record
  }

  async setCanvas(boardId, elements) {
    const records = []
    for (const element of elements) {
      const current = await this.room.base.view.get('@capy/canvas', { boardId, id: element.id })
      const ahead = current && current.at >= element.at && current.at > Date.now()
      const at = ahead ? nextAt(current, element.at) : element.at
      const signed = this.room.meetings._sign({ boardId, ...element, at }, 'canvas')
      records.push(Dispatch.encode('@capy/set-canvas', signed))
    }
    await this.room._append(records)
  }

  async setCanvasLock(boardId, locked) {
    const current = await this.room.base.view.get('@capy/canvas-locks', { boardId })
    const record = this.room.meetings._sign({ boardId, locked, at: nextAt(current) }, 'canvasLock')
    await this.room._append(Dispatch.encode('@capy/lock-canvas', record))
  }

  async getCanvasLock(boardId) {
    return await lockOf(this.room.base.view, boardId)
  }

  async mayChangeBoard(boardId, key = this.room.identity ? this.room.identity.key : null) {
    const lock = await lockOf(this.room.base.view, boardId)
    if (!lock) return true
    return key !== null && (await mayChangeLocked(this.room.base.view, lock, key))
  }

  async setTasks(tasks) {
    const records = tasks.map(({ assigned = false, ...task }) => {
      const record = this.room.meetings._sign(task, 'task')
      if (assigned) {
        record.assignProof = this.room.identity.sign(signable.taskAssigned(this.room.hex, record))
      }
      return Dispatch.encode('@capy/set-task', record)
    })
    await this.room._append(records)
  }

  async setPoll(result) {
    const record = this.room.meetings._sign({ ...result, at: Date.now() }, 'poll')
    await this.room._append(Dispatch.encode('@capy/set-poll', record))
  }

  async getPolls(callId = null) {
    const query = callId === null ? {} : { gte: { callId }, lte: { callId } }
    return await this.room.base.view.find('@capy/polls', query).toArray()
  }

  async setDecision(decision) {
    await this.room._append(
      Dispatch.encode('@capy/set-decision', this.room.meetings._sign(decision, 'decision'))
    )
  }

  async getDecisions(callId = null) {
    const query = callId === null ? {} : { gte: { callId }, lte: { callId } }
    return await this.room.base.view.find('@capy/decisions', query).toArray()
  }

  async getDecision(callId, id) {
    return await this.room.base.view.get('@capy/decisions', { callId, id })
  }

  async setDecisionReview(review) {
    const record = this.room.meetings._sign(review, 'decisionReview')
    await this.room._append(Dispatch.encode('@capy/set-decision-review', record))
  }

  async getDecisionReviews() {
    return await this.room.base.view.find('@capy/decision-reviews', {}).toArray()
  }

  async getDecisionReview(callId, id) {
    return await this.room.base.view.get('@capy/decision-reviews', { callId, id })
  }

  async setDissent(dissent) {
    await this.room._append(
      Dispatch.encode('@capy/set-dissent', this.room.meetings._sign(dissent, 'dissent'))
    )
  }

  async getDissents() {
    return await this.room.base.view.find('@capy/dissents', {}).toArray()
  }

  async getDissent(callId, id, key) {
    return await this.room.base.view.get('@capy/dissents', { callId, id, key })
  }

  async getTasks() {
    return await this.room.base.view.find('@capy/tasks', {}).toArray()
  }

  async getTask(id) {
    return await this.room.base.view.get('@capy/tasks', { id })
  }

  // a change that doesn't sign who assigned it, from an older app too, keeps the one before
  async _assignment(view, current, data) {
    const signed =
      data.owner !== '' &&
      !!data.assignProof &&
      (await this.room.messages._signedBy(
        view,
        { ...data, proof: data.assignProof },
        signable.taskAssigned
      ))
    if (signed) return { assignedBy: data.key, assignProof: data.assignProof }
    if (current?.assignedBy && current.owner === data.owner) {
      return { assignedBy: current.assignedBy, assignProof: current.assignProof }
    }
    return { assignedBy: null, assignProof: null }
  }

  async setBoard(board) {
    await this.room._append(
      Dispatch.encode('@capy/set-board', this.room.meetings._sign(board, 'board'))
    )
  }

  async getBoards() {
    return await this.room.base.view.find('@capy/boards', {}).toArray()
  }

  async getBoard(id) {
    return await this.room.base.view.get('@capy/boards', { id })
  }

  async getCanvas(boardId) {
    return await this.room.base.view
      .find('@capy/canvas', { gte: { boardId }, lte: { boardId } })
      .toArray()
  }

  async getSegments(callId = null, { limit = MAX_READ_SEGMENTS } = {}) {
    const query = callId === null ? {} : { gte: { callId }, lte: { callId } }
    return await this.room.base.view.find('@capy/segments', { ...query, limit }).toArray()
  }

  async getTalks(callId = null) {
    const query = callId === null ? {} : { gte: { callId }, lte: { callId } }
    return await this.room.base.view.find('@capy/talks', query).toArray()
  }

  async getAttendance(callId = null) {
    const query = callId === null ? {} : { gte: { callId }, lte: { callId } }
    return await this.room.base.view.find('@capy/attendance', query).toArray()
  }

  async getMinutes(callId) {
    return await this.room.base.view.get('@capy/call-minutes', { callId })
  }

  async getAllMinutes() {
    return await this.room.base.view.find('@capy/call-minutes', {}).toArray()
  }
}

async function standing(view, callId, id) {
  const decision = await view.get('@capy/decisions', { callId, id })
  return decision && !decision.deleted ? decision : null
}

async function lockOf(view, boardId) {
  const lock = await view.get('@capy/canvas-locks', { boardId })
  return lock && lock.locked ? lock : null
}

async function mayChangeLocked(view, lock, key) {
  return b4a.equals(lock.key, key) || may.board(await roleIn(view, key))
}
