const b4a = require('b4a')
const { MAX_AT, taskOf, tagOf, normalTitle, assigns } = require('./tasks')
const { weekOf, weekDigest } = require('./daily')
const { record } = require('./checks')
const { isKeyHex } = require('./trust')
const { meetingRefOf, checkinOf } = require('./rules')
const { isOccurrenceOf } = require('./schedule')
const { startOf } = require('./account-call')
const { toView } = require('./account-view')

const CHECKIN_DAYS = 3
const CHECKINS_SHOWN = 600
const PREPARE_LOOKED = 600
const PREPARE_MESSAGES = 60
const PREPARE_TASKS = 12
const SOURCE_LINES = 300

module.exports = class AccountCheckins {
  constructor(account) {
    this.account = account
  }

  async setCheckin(roomId, fields) {
    const checkin = checkinOf(fields)
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Check-ins need an identity')
    const meeting = await this.account.meetings._meeting(roomId, checkin.meetingId)
    if (!isOccurrenceOf(meeting, checkin.occurrence)) {
      throw new Error('Not an occurrence of the meeting')
    }
    const closed = await this._closedCheckins(roomId)
    if (closed.has(checkin.meetingId + '@' + checkin.occurrence)) {
      throw new Error('The call has ended, so the check-in is closed')
    }
    await room.meetings.setCheckin(checkin)
  }

  async _closedCheckins(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    const ongoing = this.account.callState._callIdOf(live)
    const open = new Set()
    const all = new Set()
    for (const link of await live.room.meetings.getCallMeetings()) {
      const ref = link.meetingId + '@' + link.occurrence
      all.add(ref)
      if (link.callId === ongoing) open.add(ref)
    }
    return new Set([...all].filter((ref) => !open.has(ref)))
  }

  async getCheckins(roomId) {
    const room = this.account.roomOpen._room(roomId)
    if (room.secure) return { entries: [], closed: [] }
    const from = new Date(Date.now() - CHECKIN_DAYS * 86400000).toISOString().slice(0, 10)
    const tasks = new Map((await room.calls.getTasks()).map((task) => [task.id, task]))
    const entries = []
    for (const record of await room.meetings.getCheckins()) {
      if (record.occurrence < from) continue
      const key = b4a.toString(record.key, 'hex')
      entries.push({
        meetingId: record.meetingId,
        occurrence: record.occurrence,
        key,
        yesterday: record.yesterday,
        today: record.today,
        blockers: record.blockers,
        at: record.at,
        made: blockerLines(record.blockers).map((line) => {
          const task = tasks.get(blockerTaskId(record, line))
          return !!task && !task.deleted
        })
      })
    }
    entries.sort((a, b) => b.at - a.at)
    const closed = [...(await this._closedCheckins(roomId))].filter((ref) => ref.slice(-10) >= from)
    return { entries: entries.slice(0, CHECKINS_SHOWN), closed: closed.sort() }
  }

  async makeBlockerTask(roomId, { meetingId, occurrence, key, text }) {
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Tasks need an identity')
    const { meetingId: id, occurrence: date } = meetingRefOf({ meetingId, occurrence })
    if (!isKeyHex(key)) throw new Error('key must be a person’s key')
    const saved = await room.meetings.getCheckin(b4a.from(key, 'hex'), id, date)
    const lines = saved ? blockerLines(saved.blockers) : []
    if (typeof text !== 'string' || !lines.includes(text)) {
      throw new Error('That blocker is not in the check-in anymore')
    }
    const taskId = blockerTaskId(saved, text)
    const current = await room.calls.getTask(taskId)
    if (current && !current.deleted) return taskId
    const now = Date.now()
    const link = (await room.meetings.getCallMeetings()).find(
      (entry) => entry.meetingId === id && entry.occurrence === date
    )
    const task = taskOf({
      id: taskId,
      title: text.slice(0, 300),
      owner: key,
      callId: link ? link.callId : '',
      meetingId: id + '@' + date
    })
    const at = Math.min(MAX_AT, current ? Math.max(now, current.at + 1) : now)
    await room.calls.setTasks([{ ...task, at, assigned: assigns(current, task) }])
    return taskId
  }

  async getPrepare(roomId, meetingId, occurrence) {
    const room = this.account.roomOpen._keeping(roomId)
    const { meetingId: id, occurrence: date } = meetingRefOf({ meetingId, occurrence })
    const meeting = await this.account.meetings._meeting(roomId, id)
    if (!isOccurrenceOf(meeting, date)) throw new Error('Not an occurrence of the meeting')
    const nameOf = await this._namer(room)

    let last = null
    const earlier = (await room.meetings.getCallMeetings())
      .filter((link) => link.meetingId === id && link.occurrence < date)
      .sort((a, b) => b.occurrence.localeCompare(a.occurrence) || b.callId.localeCompare(a.callId))
    for (const link of earlier.slice(0, 1)) {
      const minutes = await room.calls.getMinutes(link.callId)
      const segments = await room.calls.getSegments(link.callId)
      const attendance = await room.calls.getAttendance(link.callId)
      const talks = await room.calls.getTalks(link.callId)
      const startedAt = startOf(link.callId)
      const ends = [
        ...segments.map((segment) => segment.endMs),
        ...attendance.map((entry) => entry.leftMs),
        ...talks.flatMap((talk) => talk.intervals.map(([, end]) => end))
      ]
      const heard = new Set(
        talks
          .filter((talk) => talk.intervals.length > 0)
          .map((talk) => b4a.toString(talk.key, 'hex'))
      )
      for (const segment of segments) heard.add(b4a.toString(segment.key, 'hex'))
      const decisions = (await room.calls.getDecisions(link.callId))
        .filter((decision) => !decision.deleted && decision.text)
        .sort((a, b) => a.momentMs - b.momentMs)
        .map((decision) => decision.text)
      last = {
        callId: link.callId,
        date: new Date(startedAt).toISOString().slice(0, 10),
        occurrence: link.occurrence,
        startedAt,
        endedAt: startedAt + Math.max(0, ...ends),
        minutes: minutes ? minutes.minutes : null,
        decisions,
        people: heard.size
      }
    }

    const open = await this.account.tasks.getTasks(roomId, { open: true })
    const seriesOf = (task) => task.meetingId.startsWith(id + '@')
    const tasks = open
      .map((task) => ({ task, series: seriesOf(task) }))
      .sort((a, b) => Number(b.series) - Number(a.series))
      .map(({ task, series }) => ({
        id: task.id,
        title: task.title,
        owner: isKeyHex(task.owner) ? nameOf(task.owner) : task.owner,
        mine: task.owner === this.account.me,
        due: task.due,
        series
      }))

    const since = last ? last.endedAt : Date.now() - 7 * 86400000
    const messages = (await room.messages.getMessages({ limit: PREPARE_LOOKED }))
      .map((message) => toView(message, room, this.account.me))
      .filter((view) => {
        const said = view.text && !view.deleted && !view.locked && !isLine(view)
        return said && !view.meeting && view.at > since
      })
      .sort((a, b) => a.at - b.at)
    return {
      meetingId: id,
      occurrence: date,
      title: meeting.changes[date]?.title ?? meeting.title,
      last,
      tasks: tasks.slice(0, PREPARE_TASKS),
      taskCount: tasks.length,
      messages: messages.slice(-PREPARE_MESSAGES).map((view) => ({
        from: view.from,
        name: nameOf(view.from),
        at: view.at,
        text: view.text
      })),
      messageCount: messages.length,
      since
    }
  }

  async _namer(room) {
    const names = new Map()
    for (const profile of await room.getProfiles()) {
      names.set(b4a.toString(profile.key, 'hex'), profile.name)
    }
    return (key) => names.get(key) || 'Someone'
  }

  async getCheckinSource(roomId, meetingId, occurrence) {
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Check-ins need an identity')
    const { meetingId: id, occurrence: date } = meetingRefOf({ meetingId, occurrence })
    const meeting = await this.account.meetings._meeting(roomId, id)
    if (!isOccurrenceOf(meeting, date)) throw new Error('Not an occurrence of the meeting')
    const links = (await room.meetings.getCallMeetings()).filter(
      (link) => link.meetingId === id && link.occurrence === date
    )
    let lines = []
    for (const link of links) {
      for (const segment of await room.calls.getSegments(link.callId)) {
        if (!b4a.equals(segment.key, this.account.identity.key) || !segment.text || segment.name) {
          continue
        }
        lines.push({ startMs: segment.startMs, text: segment.text })
      }
    }
    lines.sort((a, b) => a.startMs - b.startMs)
    lines = lines.slice(-SOURCE_LINES)
    const closed = (await this._closedCheckins(roomId)).has(id + '@' + date)
    return {
      meetingId: id,
      occurrence: date,
      callId: links.length ? links[links.length - 1].callId : null,
      lines,
      closed
    }
  }

  async getWeekCheckins(roomId, meetingId, occurrence) {
    const room = this.account.roomOpen._keeping(roomId)
    const { meetingId: id, occurrence: date } = meetingRefOf({ meetingId, occurrence })
    const meeting = await this.account.meetings._meeting(roomId, id)
    if (!isOccurrenceOf(meeting, date)) throw new Error('Not an occurrence of the meeting')
    const week = weekOf(date)
    const nameOf = await this._namer(room)
    const tasks = new Map((await room.calls.getTasks()).map((task) => [task.id, task]))
    const days = new Map()
    for (const record of await room.meetings.getCheckins(id)) {
      if (record.occurrence < week.monday || record.occurrence > week.sunday) continue
      const key = b4a.toString(record.key, 'hex')
      if (!days.has(record.occurrence)) days.set(record.occurrence, [])
      days.get(record.occurrence).push({
        key,
        name: nameOf(key),
        yesterday: record.yesterday,
        today: record.today,
        blockers: blockerLines(record.blockers).map((text) => {
          const task = tasks.get(blockerTaskId(record, text))
          return { text, state: task && !task.deleted ? (task.done ? 'done' : 'open') : '' }
        })
      })
    }
    const sorted = [...days.entries()]
      .sort(([x], [y]) => x.localeCompare(y))
      .map(([day, entries]) => ({
        date: day,
        entries: entries.sort((a, b) => `${a.name}\n${a.key}`.localeCompare(`${b.name}\n${b.key}`))
      }))
    return {
      meetingId: id,
      occurrence: date,
      monday: week.monday,
      sunday: week.sunday,
      days: sorted,
      digest: weekDigest(sorted)
    }
  }
}

function blockerLines(blockers) {
  return blockers.split('\n').filter((line) => line !== '')
}

function blockerTaskId({ meetingId, occurrence, key }, line) {
  const who = b4a.toString(key, 'hex')
  return meetingId + '.' + tagOf(`${occurrence}\n${who}\n${normalTitle(line.slice(0, 300))}`)
}

function isLine(view) {
  return (
    !!view.left ||
    view.renamed !== undefined ||
    view.pictured !== undefined ||
    view.asking !== undefined ||
    view.recordingRule !== undefined
  )
}
