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

const SEARCH_MESSAGES = 5000
const TASKS_SHOWN = 1000

module.exports = class AccountTasks {
  constructor(account) {
    this.account = account
  }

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

  async setMinutes(roomId, fields) {
    const record = minutesOf(fields)
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Minutes need an identity')
    await room.calls.setMinutes(record)
  }

  async setTask(roomId, fields) {
    if (fields === null || typeof fields !== 'object') throw new Error('a task must be an object')
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Tasks need an identity')
    const now = Date.now()
    const current = fields.id === undefined ? null : await room.calls.getTask(fields.id)
    const base = current
      ? { ...current, momentMs: current.momentMs || null }
      : { id: newCallId(now) }
    const task = taskOf({ ...base, ...fields })
    if (fields.due !== undefined && fields.dueAt === undefined) task.dueAt = dueAtOf(task.due)
    const at = Math.min(MAX_AT, current ? Math.max(now, current.at + 1) : now)
    await room.calls.setTasks([{ ...task, at }])
    return task.id
  }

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
        momentMs: record.momentMs || null,
        at: record.at,
        by: b4a.toString(record.key, 'hex')
      }))
    return sortTasks(tasks).slice(0, TASKS_SHOWN)
  }

  async markTask(roomId, fields) {
    const { room, call } = this._marking(roomId)
    await call.linking
    const link = await room.meetings.getCallMeeting(call.id)
    return await this.setTask(roomId, {
      title: fields?.title,
      callId: call.id,
      meetingId: link ? link.meetingId + '@' + link.occurrence : '',
      momentMs: Math.max(1, this._momentOf(call, fields?.momentMs))
    })
  }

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
    const at = Math.min(MAX_AT, Math.max(Date.now(), current.at + 1))
    await room.calls.setDecision({ ...decision, at })
  }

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

  _marking(roomId) {
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Marking a moment needs an identity')
    const call = this.account.roomOpen._liveOf(roomId).call
    if (!call) throw new Error('Join the call first')
    return { room, call }
  }

  _momentOf(call, asked) {
    const now = Math.max(0, Date.now() - call.start)
    const ms = Number.isFinite(asked) ? Math.min(Math.max(0, Math.round(asked)), now) : now
    return Math.min(MAX_CALL_MS, ms)
  }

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

  async search(roomId, query) {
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

  async getIndexDocs(roomId) {
    const room = this.account.roomOpen._keeping(roomId)
    const names = new Map()
    for (const profile of await room.getProfiles()) {
      names.set(b4a.toString(profile.key, 'hex'), profile.name)
    }
    const nameOf = (key) => names.get(key) || 'Someone'
    const docs = []
    for (const call of await this._callsWithText(room)) docs.push(...chunksOf({ ...call, nameOf }))
    return docs
  }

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
