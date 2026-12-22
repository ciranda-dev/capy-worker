const b4a = require('b4a')
const { pollsView } = require('./poll')
const { insightsOf, speakingOf } = require('./notes')
const { meetingsOf, yoursOf, titleOf } = require('./series')
const { recapOf, hostOf, lastTimeOf, undiscussedOf } = require('./recap')
const { byMoment } = require('./decisions')
const { record } = require('./checks')
const votes = require('./votes')
const { momentsOf } = require('./ground')
const { isCallId, meetingRefOf } = require('./rules')
const { startOf } = require('./account-call')
const { may, roleIn } = require('./roles')

const RECAPS_SHOWN = 30

module.exports = class AccountHistory {
  constructor(account) {
    this.account = account
  }

  async getCalls(roomId) {
    const room = this.account.roomOpen._room(roomId)
    const ongoing = this.account.callState._callIdOf(this.account._live.get(roomId))
    const calls = new Map()
    const callOf = (id) => {
      if (!calls.has(id)) {
        calls.set(id, { id, people: new Set(), lastMs: 0, segments: 0, minutes: null })
      }
      return calls.get(id)
    }
    for (const segment of await room.calls.getSegments()) {
      const call = callOf(segment.callId)
      call.people.add(b4a.toString(segment.key, 'hex'))
      call.lastMs = Math.max(call.lastMs, segment.endMs)
      call.segments++
    }
    for (const talk of await room.calls.getTalks()) {
      const call = callOf(talk.callId)
      call.people.add(b4a.toString(talk.key, 'hex'))
      call.lastMs = Math.max(call.lastMs, talk.intervals[talk.intervals.length - 1][1])
    }
    for (const attendance of await room.calls.getAttendance()) {
      const call = callOf(attendance.callId)
      call.people.add(b4a.toString(attendance.key, 'hex'))
      call.lastMs = Math.max(call.lastMs, attendance.leftMs)
    }
    for (const record of await room.calls.getAllMinutes()) {
      callOf(record.callId).minutes = { title: String(record.minutes.title ?? '') }
    }
    const comments = new Map()
    for (const { callId, seq } of await this.account.comments.shownIn(room)) {
      const said = comments.get(callId) || { count: 0, newest: -1 }
      comments.set(callId, { count: said.count + 1, newest: Math.max(said.newest, seq) })
    }
    const list = [...calls.values()]
      .map(({ id, people, lastMs, segments, minutes }) => {
        const startedAt = startOf(id)
        const endedAt = id === ongoing ? null : startedAt + lastMs
        const said = comments.get(id) || { count: 0, newest: -1 }
        return {
          id,
          startedAt,
          endedAt,
          people: [...people],
          segments,
          minutes,
          comments: said.count,
          newestComment: said.newest,
          recap: null
        }
      })
      .sort((a, b) => b.startedAt - a.startedAt)
    if (!room.secure) await this._withRecaps(roomId, room, list)
    return list
  }

  async _withRecaps(roomId, room, list) {
    const records = new Map(
      (await room.meetings.getRecaps()).map((record) => [record.callId, record])
    )
    const shown = list.filter((call) => records.has(call.id)).slice(0, RECAPS_SHOWN)
    if (shown.length === 0) return
    const decisions = await room.calls.getDecisions()
    const tasks = await room.calls.getTasks()
    const links = new Map(
      (await room.meetings.getCallMeetings()).map((link) => [link.callId, link])
    )
    const meetings = await this.account.meetings.getMeetings(roomId)
    const hex = (key) => b4a.toString(key, 'hex')
    for (const call of shown) {
      const link = links.get(call.id) ?? null
      const attendance = (await room.calls.getAttendance(call.id)).map(({ key, joinedMs }) => ({
        key: hex(key),
        joinedMs
      }))
      const agenda = (await this.account.meetings._agendaOf(roomId, call.id, meetings)).agenda
      call.recap = recapOf({
        record: records.get(call.id),
        decisions,
        tasks,
        notes: await room.calls.getNotes(call.id),
        agenda,
        title: titleOf({ link, title: call.minutes?.title ?? '' }, meetings) ?? '',
        link,
        host: hostOf({ link, meetings, attendance }),
        hex
      })
    }
  }

  async getLastTime(roomId, ref) {
    const { meetingId, occurrence } = meetingRefOf(ref)
    const room = this.account.roomOpen._keeping(roomId)
    const meeting = await this.account.meetings._meeting(roomId, meetingId)
    if (meeting.repeat.freq === 'none') return { meetingId, occurrence, last: null }
    const links = (await room.meetings.getCallMeetings()).filter(
      (link) => link.meetingId === meetingId
    )
    const held = new Set()
    for (const item of await room.calls.getAttendance()) held.add(item.callId)
    for (const item of await room.calls.getTalks()) held.add(item.callId)
    for (const item of await room.calls.getSegments()) held.add(item.callId)
    const notes = new Map()
    const minutes = new Map()
    for (const link of links) {
      if (link.occurrence >= occurrence || !held.has(link.callId)) continue
      notes.set(link.callId, await room.calls.getNotes(link.callId))
      const record = await room.calls.getMinutes(link.callId)
      if (record) minutes.set(link.callId, record.minutes)
    }
    const last = lastTimeOf({
      links,
      held,
      meetingId,
      occurrence,
      decisions: await room.calls.getDecisions(),
      tasks: await room.calls.getTasks(),
      notesOf: (callId) => notes.get(callId),
      minutesOf: (callId) => minutes.get(callId) ?? null,
      startOf
    })
    if (last) {
      const { agenda } = await this.account.meetings._agendaOf(roomId, last.callId)
      last.undiscussed = agenda && agenda.by !== null ? undiscussedOf(agenda) : []
    }
    return { meetingId, occurrence, last }
  }

  async getMoments(roomId, callId, minutes) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    const room = this.account.roomOpen._room(roomId)
    const segments = (await room.calls.getSegments(callId))
      .map(({ key, startMs, text, name }) => ({
        key: b4a.toString(key, 'hex'),
        startMs,
        text,
        name
      }))
      .sort((a, b) => a.startMs - b.startMs)
    return momentsOf(minutes, segments, await this._slidesOf(room, callId))
  }

  async getNotes(roomId, callId) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    const room = this.account.roomOpen._room(roomId)
    const hex = (key) => b4a.toString(key, 'hex')
    const segments = (await room.calls.getSegments(callId))
      .map(({ key, startMs, endMs, text, lang, voice, name, original, editedBy }) => ({
        key: hex(key),
        startMs,
        endMs,
        text,
        lang,
        ...(voice && { voice, name }),
        ...(editedBy && { original, editedBy: hex(editedBy) })
      }))
      .sort((a, b) => a.startMs - b.startMs)
    // a named voice is someone else this computer heard; plain lines and unnamed voices are the person's
    const own = segments.filter((segment) => !segment.name)
    const people = (await room.calls.getAttendance(callId)).map(({ key, joinedMs, leftMs }) => {
      return { key: hex(key), joinedMs, leftMs }
    })
    const talks = (await room.calls.getTalks(callId)).map(({ key, intervals }) => {
      return { key: hex(key), intervals }
    })
    const record = await room.calls.getMinutes(callId)
    const minutes = record
      ? { ...record.minutes, by: hex(record.key), at: record.at, model: record.model }
      : null
    if (minutes) {
      minutes.digest = hex(votes.minutesDigest(record))
      const members = await room.votes.getMembersNow()
      const approvals = votes.approvalsView(
        await room.votes.getApprovals(callId),
        minutes.digest,
        members
      )
      minutes.approvedBy = approvals.by
      minutes.approvedEarlier = approvals.earlier
      minutes.mayApprove = !!this.account.me && members.includes(this.account.me)
    }
    const lastMs = Math.max(
      0,
      ...segments.map((s) => s.endMs),
      ...people.map((p) => p.leftMs),
      ...talks.flatMap((talk) => talk.intervals.map(([, end]) => end))
    )
    const startedAt = startOf(callId)
    const ongoing = this.account.callState._callIdOf(this.account._live.get(roomId)) === callId
    const insights = insightsOf({ talks, segments: own, attendance: people, me: this.account.me })
    const you = this.account.me
      ? speakingOf(own.filter((segment) => segment.key === this.account.me))
      : null
    const { meeting, agenda } = await this.account.meetings.getAgenda(roomId, callId)
    return {
      callId,
      startedAt,
      endedAt: ongoing ? null : startedAt + lastMs,
      people,
      segments,
      slides: await this._slidesOf(room, callId),
      insights,
      you,
      minutes,
      meeting,
      agenda,
      marks: await this._marksOf(room, callId),
      ...(await this._corrects(room)),
      polls: room.secure ? [] : pollsView(await room.calls.getPolls(callId)),
      questions: (await this.account.qa.getQuestions(roomId, callId)).questions
    }
  }

  async _corrects(room) {
    const key = this.account.identity?.key
    const mayEdit = !room.secure && !!key && !(await room.people.isMuted(key))
    return { mayEdit, mayCorrect: mayEdit && may.correct(await roleIn(room.base.view, key)) }
  }

  async _slidesOf(room, callId) {
    return (await room.calls.getSlides(callId))
      .map(({ key, startMs, page, text }) => ({
        key: b4a.toString(key, 'hex'),
        startMs,
        page,
        text
      }))
      .sort((a, b) => a.startMs - b.startMs)
  }

  async getSlidePictures(roomId, callId) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    const room = this.account.roomOpen._room(roomId)
    return (await room.calls.getSlidePictures(callId)).map(({ key, startMs, picture }) => ({
      key: b4a.toString(key, 'hex'),
      startMs,
      picture: 'data:image/jpeg;base64,' + b4a.toString(picture, 'base64')
    }))
  }

  async _marksOf(room, callId) {
    const marks = []
    for (const record of await room.calls.getDecisions(callId)) {
      if (record.deleted) continue
      const { id, momentMs, text } = record
      marks.push({ kind: 'decision', id, momentMs, text, by: b4a.toString(record.key, 'hex') })
    }
    for (const record of await room.calls.getTasks()) {
      if (record.deleted || record.callId !== callId) continue
      const momentMs = record.momentMs || null
      if (momentMs === null) continue
      const { id, title } = record
      marks.push({ kind: 'task', id, momentMs, text: title, by: b4a.toString(record.key, 'hex') })
    }
    const blocked = this.account.contactBook._blocked()
    for (const record of await room.calls.getQuestionMarks(callId)) {
      if (!record.answered || record.answeredMs === 0 || record.hidden) continue
      const question = await room.calls.getQuestion(callId, record.id)
      if (!question) continue
      const by = question.anon ? '' : b4a.toString(question.key, 'hex')
      if (blocked.has(by)) continue
      const { id, answeredMs: momentMs } = record
      marks.push({ kind: 'question', id, momentMs, text: question.text, by })
    }
    return marks.sort(byMoment)
  }

  async getInsights(roomId) {
    const room = this.account.roomOpen._keeping(roomId)
    const hex = (key) => b4a.toString(key, 'hex')
    const calls = new Map()
    const callOf = (callId) => {
      if (!calls.has(callId)) {
        calls.set(callId, {
          callId,
          startedAt: startOf(callId),
          talks: [],
          segments: [],
          attendance: [],
          title: '',
          link: null,
          tasks: [],
          decisions: 0
        })
      }
      return calls.get(callId)
    }
    for (const { callId, key, intervals } of await room.calls.getTalks()) {
      callOf(callId).talks.push({ key: hex(key), intervals })
    }
    for (const {
      callId,
      key,
      startMs,
      endMs,
      text,
      lang,
      name
    } of await room.calls.getSegments()) {
      if (!name) callOf(callId).segments.push({ key: hex(key), startMs, endMs, text, lang })
    }
    for (const { callId, key, joinedMs, leftMs } of await room.calls.getAttendance()) {
      callOf(callId).attendance.push({ key: hex(key), joinedMs, leftMs })
    }
    for (const { callId, minutes } of await room.calls.getAllMinutes()) {
      callOf(callId).title = String(minutes.title ?? '')
    }
    for (const { callId, meetingId, occurrence } of await room.meetings.getCallMeetings()) {
      callOf(callId).link = { meetingId, occurrence }
    }
    for (const task of await room.calls.getTasks()) {
      if (task.deleted || !calls.has(task.callId)) continue
      calls.get(task.callId).tasks.push({ done: task.done, dueAt: task.dueAt })
    }
    for (const decision of await room.calls.getDecisions()) {
      if (!decision.deleted) callOf(decision.callId).decisions++
    }
    const meetings = await this.account.meetings.getMeetings(roomId)
    const now = Date.now()
    const found = meetingsOf([...calls.values()], { meetings, now })
    const you = this.account.me ? yoursOf([...calls.values()], this.account.me, { meetings }) : []
    return { ...found, you }
  }
}
