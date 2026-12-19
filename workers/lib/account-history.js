// Account's methods for past calls: their list, notes, moments and insights
const b4a = require('b4a')
const { pollsView } = require('./poll')
const { insightsOf, speakingOf } = require('./notes')
const { meetingsOf, yoursOf, titleOf } = require('./series')
const { recapOf, lastTimeOf, undiscussedOf } = require('./recap')
const { byMoment } = require('./decisions')
const { record } = require('./checks')
const votes = require('./votes')
const { momentsOf } = require('./ground')
const { isCallId, meetingRefOf } = require('./rules')
const { startOf } = require('./account-call')

const RECAPS_SHOWN = 30 // the latest recaps the room's calls carry

module.exports = class AccountHistory {
  constructor(account) {
    this.account = account
  }

  // The room's calls that left something (who was in, what was said, minutes), newest first:
  // [{ id, startedAt, endedAt, people, segments, minutes: { title } | null }]. endedAt is null
  // while someone is still in the call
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
    const list = [...calls.values()]
      .map(({ id, people, lastMs, segments, minutes }) => {
        const startedAt = startOf(id)
        const endedAt = id === ongoing ? null : startedAt + lastMs
        return { id, startedAt, endedAt, people: [...people], segments, minutes, recap: null }
      })
      .sort((a, b) => b.startedAt - a.startedAt)
    if (!room.secure) await this._withRecaps(roomId, room, list)
    return list
  }

  // The calls that ended and left a recap carry its card, read from what the room holds of
  // each call (the latest RECAPS_SHOWN of them)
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
    for (const call of shown) {
      const link = links.get(call.id) ?? null
      const agenda = (await this.account.meetings._agendaOf(roomId, call.id, meetings)).agenda
      call.recap = recapOf({
        record: records.get(call.id),
        decisions,
        tasks,
        notes: await room.calls.getNotes(call.id),
        agenda,
        title: titleOf({ link, title: call.minutes?.title ?? '' }, meetings) ?? '',
        link,
        hex: (key) => b4a.toString(key, 'hex')
      })
    }
  }

  // "Last time": what the previous held occurrence of a repeating meeting left in the
  // room, as recap.lastTimeOf reads it: { meetingId, occurrence, last: {…} | null }. Nothing for a
  // meeting that doesn't repeat, and nothing in a secure room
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
      // what its agenda never got to, when someone moved the agenda along in that call
      const { agenda } = await this.account.meetings._agendaOf(roomId, last.callId)
      last.undiscussed = agenda && agenda.by !== null ? undiscussedOf(agenda) : []
    }
    return { meetingId, occurrence, last }
  }

  // Where in a call's transcript the decisions and action items of its minutes were said (the
  // room's minutes or this computer's own, as the window shows them): ground.js momentsOf
  async getMoments(roomId, callId, minutes) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    const segments = (await this.account.roomOpen._room(roomId).calls.getSegments(callId))
      .map(({ key, startMs, text }) => ({ key: b4a.toString(key, 'hex'), startMs, text }))
      .sort((a, b) => a.startMs - b.startMs)
    return momentsOf(minutes, segments)
  }

  // Everything about one call: who was in it and when, what each said (by start), the
  // insights worked out from that, and the minutes. Times are ms since the call began
  async getNotes(roomId, callId) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    const room = this.account.roomOpen._room(roomId)
    const hex = (key) => b4a.toString(key, 'hex')
    const segments = (await room.calls.getSegments(callId))
      .map(({ key, startMs, endMs, text, lang }) => ({ key: hex(key), startMs, endMs, text, lang }))
      .sort((a, b) => a.startMs - b.startMs)
    const people = (await room.calls.getAttendance(callId)).map(({ key, joinedMs, leftMs }) => {
      return { key: hex(key), joinedMs, leftMs }
    })
    // When each person's voice detector heard them: what the numbers come from, so they
    // are the same for everyone, with the transcript on or off
    const talks = (await room.calls.getTalks(callId)).map(({ key, intervals }) => {
      return { key: hex(key), intervals }
    })
    const record = await room.calls.getMinutes(callId)
    const minutes = record
      ? { ...record.minutes, by: hex(record.key), at: record.at, model: record.model }
      : null
    // The digest an approval of these minutes names, and who approved them (or an
    // earlier version of them); none in a secure room, which keeps no minutes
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
    // (the pace is only ever worked out for you: it reads how someone spoke)
    const insights = insightsOf({ talks, segments, attendance: people, me: this.account.me })
    // How you spoke, from your own segments only: nobody else's is ever read this way
    const you = this.account.me
      ? speakingOf(segments.filter((segment) => segment.key === this.account.me))
      : null
    const { meeting, agenda } = await this.account.meetings.getAgenda(roomId, callId)
    return {
      callId,
      startedAt,
      endedAt: ongoing ? null : startedAt + lastMs,
      people,
      segments,
      insights,
      you,
      minutes,
      meeting,
      agenda,
      marks: await this._marksOf(room, callId),
      polls: room.secure ? [] : pollsView(await room.calls.getPolls(callId))
    }
  }

  // The moments people marked in a call, in order: its decisions and the tasks marked
  // with the Task button, [{ kind: 'decision' | 'task', id, momentMs, text, by }]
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
    return marks.sort(byMoment)
  }

  // The room's meetings and how recurring ones went over time, each meeting on its own:
  // { meetings: [held], series: [...] } as series.js meetingsOf says, and `you`: your speaking
  // over the latest meetings, from your own transcripts alone. A secure room keeps none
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
    for (const { callId, key, startMs, endMs, text, lang } of await room.calls.getSegments()) {
      callOf(callId).segments.push({ key: hex(key), startMs, endMs, text, lang })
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
