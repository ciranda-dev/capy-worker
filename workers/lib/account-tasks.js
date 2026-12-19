// Account's methods for a call's minutes, tasks, decisions and findings, and search
const b4a = require('b4a')
const { speakingOf } = require('./notes')
const { MAX_AT, taskOf, sortTasks, normalTitle, ownerFor } = require('./tasks')
const { dueDayOf, isoDayOf, dueAtOf } = require('./tasks')
const { decisionOf, decisionsLog, byMoment } = require('./decisions')
const { foundDecisionId, foundTaskId, keptQuestionId } = require('./found')
const { searchRoom } = require('./search')
const { chunksOf } = require('./ask')
const { record } = require('./checks')
const { TEXT } = require('./limits')
const { isCallId, segmentOf, minutesOf } = require('./rules')
const { occurrences, isTimeZone } = require('./schedule')
const { MAX_CALL_MS, newCallId, startOf } = require('./account-call')
const { toView } = require('./account-view')

const SEARCH_MESSAGES = 5000 // the newest messages a search looks through
const TASKS_SHOWN = 1000 // tasks the view gets, open ones first

module.exports = class AccountTasks {
  constructor(account) {
    this.account = account
  }

  // One utterance of yours in a call you're in, or were in (its transcript lands a moment
  // after you leave): { callId, startMs, endMs, text, lang }, signed into the room
  async addSegment(roomId, fields) {
    const segment = segmentOf(fields)
    this.account.roomOpen._keeping(roomId)
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.calls.has(segment.callId)) throw new Error('Not a call you were in')
    await live.room.calls.addSegment(segment)
    const call = live.call
    if (call?.id === segment.callId && segment.text) {
      call.mine.push(segment)
      call.you = speakingOf(call.mine)
    }
  }

  // The minutes of a call, written by this device's model: { callId, minutes, model }.
  // They are the AI's words, and nothing in them becomes a task or a decision by itself: until
  // their action items were made the room's tasks with no click, their owners guessed from
  // a name and their dates from words, checked against nothing. What the AI finds in the call's
  // talk now waits on this device, each with the line it comes from (detect.js, ground.js), until
  // a person adds one (addFoundTask, addFoundDecision)
  async setMinutes(roomId, fields) {
    const record = minutesOf(fields)
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Minutes need an identity')
    await room.calls.setMinutes(record)
  }

  // A task added or changed from the view: the fields that change, over what the room
  // has; a new one (no id) gets one. The view sends a due's day (dueAt) with its words; a due
  // with no dueAt gets a day only when it is one (YYYY-MM-DD): words are never read for a day
  // here. Resolves to the task's id
  async setTask(roomId, fields) {
    if (fields === null || typeof fields !== 'object') throw new Error('a task must be an object')
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Tasks need an identity')
    const now = Date.now()
    const current = fields.id === undefined ? null : await room.calls.getTask(fields.id)
    // (a stored task with no moment reads 0)
    const base = current
      ? { ...current, momentMs: current.momentMs || null }
      : { id: newCallId(now) }
    const task = taskOf({ ...base, ...fields })
    if (fields.due !== undefined && fields.dueAt === undefined) task.dueAt = dueAtOf(task.due)
    // newer than the change it replaces, whatever the other clock said (at the limit, a tie
    // goes to the later change)
    const at = Math.min(MAX_AT, current ? Math.max(now, current.at + 1) : now)
    await room.calls.setTasks([{ ...task, at }])
    return task.id
  }

  // The room's tasks, open first (sortTasks): [{ id, title, owner, due, dueAt, done, callId,
  // meetingId, at, by }]; `open` leaves out the done ones. Removed ones are never shown
  async getTasks(roomId, { open = false } = {}) {
    const records = await this.account.roomOpen._room(roomId).calls.getTasks()
    const tasks = records
      .filter((record) => !record.deleted && !(open && record.done))
      .map((record) => ({
        id: record.id,
        title: record.title,
        owner: record.owner,
        due: record.due,
        dueAt: record.dueAt,
        done: record.done,
        callId: record.callId,
        meetingId: record.meetingId,
        momentMs: record.momentMs || null, // marked in a call at this moment, or null
        at: record.at,
        by: b4a.toString(record.key, 'hex')
      }))
    return sortTasks(tasks).slice(0, TASKS_SHOWN)
  }

  // A task marked in the call you're in: its moment on the call's own clock and the
  // meeting it is of (the occurrence the call was), over the room's tasks like any other.
  // { title, momentMs? } → the task's id
  async markTask(roomId, fields) {
    const { room, call } = this._marking(roomId)
    await call.linking // the occurrence the call is, written as it began
    const link = await room.meetings.getCallMeeting(call.id)
    return await this.setTask(roomId, {
      title: fields?.title,
      callId: call.id,
      meetingId: link ? link.meetingId + '@' + link.occurrence : '',
      momentMs: Math.max(1, this._momentOf(call, fields?.momentMs))
    })
  }

  // A decision marked in the call you're in, at a moment of its clock, with a line or
  // none: { text?, momentMs? } → { id, momentMs }. Anyone in the call marks one
  async markDecision(roomId, fields) {
    const { room, call } = this._marking(roomId)
    const now = Date.now()
    const decision = decisionOf({
      id: newCallId(now),
      callId: call.id,
      text: fields?.text ?? '',
      momentMs: this._momentOf(call, fields?.momentMs)
    })
    await room.calls.setDecision({ ...decision, at: now })
    return { id: decision.id, momentMs: decision.momentMs }
  }

  // The words of a decision changed, or the decision withdrawn: { callId, id, text? }, only
  // by its author, who may do it after the call. A withdrawn one is gone for good
  async editDecision(roomId, fields, { withdraw = false } = {}) {
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Decisions need an identity')
    if (fields === null || typeof fields !== 'object') {
      throw new Error('a decision must be an object')
    }
    const current = await room.calls.getDecision(fields.callId, fields.id)
    if (!current || current.deleted) throw new Error('Not a decision of this room')
    if (!b4a.equals(current.key, this.account.identity.key)) {
      throw new Error('Only its author changes a decision')
    }
    const decision = decisionOf({
      id: current.id,
      callId: current.callId,
      text: fields.text ?? current.text,
      momentMs: current.momentMs,
      deleted: withdraw
    })
    // newer than the change it replaces, whatever the other clock said
    const at = Math.min(MAX_AT, Math.max(Date.now(), current.at + 1))
    await room.calls.setDecision({ ...decision, at })
  }

  // What the AI found in a call's talk, added by a click. The AI runs on the
  // person's computer and writes nothing: these are the only ways a finding becomes a record,
  // each one the person's own act, signed by them like a decision or task they typed. Their ids
  // come from the call and the words, so two people who add the same finding make one record
  // (the first copy of an id is kept) and a second click changes nothing. A secure room keeps
  // none of it. The call must be one of this room's
  // A decision: { callId, text, momentMs } → { id, momentMs, existed }, `existed` when the room
  // had it already (someone added the same finding first, or added and withdrew it, which is
  // final): nothing changes then
  async addFoundDecision(roomId, fields) {
    const { room, callId } = await this._foundIn(roomId, fields)
    const text = typeof fields.text === 'string' ? fields.text : ''
    if (text.trim() === '') throw new Error('A decision needs words')
    const momentMs = this._clampMoment(fields.momentMs)
    const decision = decisionOf({
      id: foundDecisionId(momentMs, text, startOf(callId)),
      callId,
      text,
      momentMs
    })
    const current = await room.calls.getDecision(callId, decision.id)
    if (!current) await room.calls.setDecision({ ...decision, at: Date.now() })
    return { id: decision.id, momentMs, existed: !!current }
  }

  // A task: { callId, title, owner?, due?, day?, momentMs? } → { id, existed }. `owner` is a name,
  // as the AI's finding has it; `due` the words said for when and `day` the day the model read in
  // them (YYYY-MM-DD), checked again against those words and the call's day (tasks.dueDayOf): the
  // task is due then only when they can name it, else it keeps the words and no day, for a
  // person to pick. The call it came from and its meeting are attached. A task the call has
  // already with the same words (found twice, typed, or made by an app before 1.0.12 of its
  // minutes) stays as it is, and `existed` says so: "already a task"
  async addFoundTask(roomId, fields) {
    const { room, callId } = await this._foundIn(roomId, fields)
    const title = typeof fields.title === 'string' ? fields.title : ''
    const id = foundTaskId(callId, title)
    const current = await room.calls.getTask(id)
    if (current && !current.deleted) return { id, existed: true }
    const words = normalTitle(title)
    const same = (await room.calls.getTasks()).find(
      (task) =>
        !task.deleted && task.callId === callId && words && normalTitle(task.title) === words
    )
    if (same) return { id: same.id, existed: true }
    const link = await room.meetings.getCallMeeting(callId)
    const due = typeof fields.due === 'string' ? fields.due : ''
    const day = dueDayOf(due, fields.day, isoDayOf(startOf(callId)))
    const moment = fields.momentMs === undefined ? 0 : this._clampMoment(fields.momentMs)
    const task = taskOf({
      id,
      title,
      owner: ownerFor(fields.owner, await this.account.members.getMembers(roomId)),
      due,
      dueAt: dueAtOf(day),
      callId,
      meetingId: link ? link.meetingId + '@' + link.occurrence : '',
      ...(moment > 0 && { momentMs: moment })
    })
    const now = Date.now()
    await room.calls.setTasks([
      { ...task, at: Math.min(MAX_AT, current ? Math.max(now, current.at + 1) : now) }
    ])
    return { id, existed: false }
  }

  // A question nobody answered, kept for the meeting's next occurrence: an open task of that
  // meeting with the question as its words and no owner, so it is on the room's tasks and
  // with that meeting. { callId, text } → its id. Only a call that was a scheduled meeting has a
  // next one
  async keepQuestion(roomId, fields) {
    const { room, callId } = await this._foundIn(roomId, fields)
    const text = typeof fields.text === 'string' ? fields.text : ''
    const link = await room.meetings.getCallMeeting(callId)
    if (!link) throw new Error('Only a scheduled meeting has a next meeting to keep it for')
    const meeting = await this.account.meetings._meeting(roomId, link.meetingId)
    const now = Date.now()
    const next = isTimeZone(meeting.tz)
      ? occurrences(meeting, meeting.changes, { from: now, to: now + 400 * 86400000 }).find(
          (item) => !item.cancelled && item.occurrence > link.occurrence
        )
      : null
    if (!next) throw new Error('This meeting has no next meeting to keep it for')
    const id = keptQuestionId(callId, text)
    const current = await room.calls.getTask(id)
    if (current && !current.deleted) return id
    const task = taskOf({ id, title: text, meetingId: link.meetingId + '@' + next.occurrence })
    await room.calls.setTasks([
      { ...task, at: Math.min(MAX_AT, current ? Math.max(now, current.at + 1) : now) }
    ])
    return id
  }

  // The room and call of a finding being added: an open room, an identity, a call of this room
  async _foundIn(roomId, fields) {
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Adding needs an identity')
    if (fields === null || typeof fields !== 'object') {
      throw new Error('a finding must be an object')
    }
    const { callId } = fields
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    if (
      (await room.calls.getAttendance(callId)).length === 0 &&
      (await room.calls.getSegments(callId)).length === 0
    ) {
      throw new Error('Not a call of this room')
    }
    return { room, callId }
  }

  _clampMoment(asked) {
    return Number.isFinite(asked) ? Math.min(MAX_CALL_MS, Math.max(0, Math.round(asked))) : 0
  }

  // You're in a call of an open room: its room and the call
  _marking(roomId) {
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Marking a moment needs an identity')
    const call = this.account.roomOpen._liveOf(roomId).call
    if (!call) throw new Error('Join the call first')
    return { room, call }
  }

  // ms into the call, on its own clock (the one every record of it is in): the moment asked
  // for, never ahead of now nor past the longest call; now when none is
  _momentOf(call, asked) {
    const now = Math.max(0, Date.now() - call.start)
    const ms = Number.isFinite(asked) ? Math.min(Math.max(0, Math.round(asked)), now) : now
    return Math.min(MAX_CALL_MS, ms)
  }

  // The room's decisions, meeting by meeting, as decisions.js decisionsLog says:
  // { groups, meetings }; every call's own, and a scheduled meeting's occurrences together
  // under it for the filter
  async getDecisions(roomId) {
    const room = this.account.roomOpen._keeping(roomId)
    const records = (await room.calls.getDecisions()).map((record) => ({
      id: record.id,
      callId: record.callId,
      text: record.text,
      momentMs: record.momentMs,
      deleted: record.deleted,
      at: record.at,
      by: b4a.toString(record.key, 'hex')
    }))
    const calls = new Map()
    const callOf = (callId) => {
      if (!calls.has(callId)) calls.set(callId, { title: '', link: null })
      return calls.get(callId)
    }
    for (const { callId, minutes } of await room.calls.getAllMinutes()) {
      callOf(callId).title = String(minutes.title ?? '')
    }
    for (const { callId, meetingId, occurrence } of await room.meetings.getCallMeetings()) {
      callOf(callId).link = { meetingId, occurrence }
    }
    const meetings = await this.account.meetings.getMeetings(roomId)
    return decisionsLog(records, { calls, meetings, startOf })
  }

  // Every word of `query` in the room's transcripts, minutes and newest messages, as
  // searchRoom says
  async search(roomId, query) {
    // What the Search & ask box takes, a question's length (limits.TEXT.ask)
    if (typeof query !== 'string' || query.length > TEXT.ask.max) {
      throw new Error(`query must be up to ${TEXT.ask.max} characters`)
    }
    const room = this.account.roomOpen._room(roomId)
    const messages = await room.messages.getMessages({ limit: SEARCH_MESSAGES })
    return searchRoom({
      query,
      calls: await this._callsWithText(room),
      messages: messages.map((message) => toView(message, room, this.account.me))
    })
  }

  // What the AI worker indexes so you can ask about the room's meetings: each call's
  // minutes and transcript in pieces (ask.js), people by the name they have now
  async getIndexDocs(roomId) {
    const room = this.account.roomOpen._keeping(roomId) // nothing of a secure room goes to the AI
    const names = new Map()
    for (const profile of await room.getProfiles()) {
      names.set(b4a.toString(profile.key, 'hex'), profile.name)
    }
    const nameOf = (key) => names.get(key) || 'Someone'
    const docs = []
    for (const call of await this._callsWithText(room)) docs.push(...chunksOf({ ...call, nameOf }))
    return docs
  }

  // Each call with what was said in it (by start), its minutes and the decisions marked in it
  // [{ callId, startedAt, segments: [{ key, startMs, text }], minutes, decisions: [{ id,
  // key, momentMs, text }] }]
  async _callsWithText(room) {
    const calls = new Map()
    const callOf = (callId) => {
      if (!calls.has(callId)) {
        calls.set(callId, {
          callId,
          startedAt: startOf(callId),
          segments: [],
          minutes: null,
          decisions: []
        })
      }
      return calls.get(callId)
    }
    for (const segment of await room.calls.getSegments()) {
      const { key, startMs, text } = segment
      callOf(segment.callId).segments.push({ key: b4a.toString(key, 'hex'), startMs, text })
    }
    for (const record of await room.calls.getAllMinutes()) {
      callOf(record.callId).minutes = record.minutes
    }
    for (const record of await room.calls.getDecisions()) {
      // one with no words is only a moment: nothing to search or to ask about
      if (record.deleted || !record.text) continue
      const { id, momentMs, text } = record
      callOf(record.callId).decisions.push({
        id,
        key: b4a.toString(record.key, 'hex'),
        momentMs,
        text
      })
    }
    for (const call of calls.values()) {
      call.segments.sort((a, b) => a.startMs - b.startMs)
      call.decisions.sort(byMoment)
    }
    return [...calls.values()]
  }
}
