// Account's methods for daily check-ins and Prepare me
const b4a = require('b4a')
const { MAX_AT, taskOf, tagOf, normalTitle } = require('./tasks')
const { weekOf, weekDigest } = require('./daily')
const { record } = require('./checks')
const { isKeyHex } = require('./trust')
const { meetingRefOf, checkinOf } = require('./rules')
const { isOccurrenceOf } = require('./schedule')
const { startOf } = require('./account-call')
const { toView } = require('./account-view')

const CHECKIN_DAYS = 3 // days back that the view gets check-ins from
const CHECKINS_SHOWN = 600 // and no more of them than this
const PREPARE_LOOKED = 600 // the newest messages "Prepare me" looks through for what came since
const PREPARE_MESSAGES = 60 // and the newest of those it hands over
const PREPARE_TASKS = 12 // open tasks it hands over, those of this meeting's series first
const SOURCE_LINES = 300 // lines of your own words a check-in draft is made from

module.exports = class AccountCheckins {
  constructor(account) {
    this.account = account
  }

  // Your answers for one occurrence of a meeting ({ meetingId, occurrence, yesterday, today,
  // blockers }, as rules.checkinOf reads them): it can be filled in and changed until the
  // call that is that occurrence ends, and a person who joins late can still fill it
  async setCheckin(roomId, fields) {
    const checkin = checkinOf(fields)
    const room = this.account.roomOpen._keeping(roomId) // meetings are not in a secure room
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

  // The occurrences ('<meetingId>@<date>') whose check-in is closed: they have a call, and none
  // of their calls goes on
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

  // The room's check-ins of the days around now, for the view: { entries: [{ meetingId,
  // occurrence, key, yesterday, today, blockers, at, made: [bool per line of blockers] }],
  // closed: ['<meetingId>@<date>', …] }. `made`: whether that blocker is a task already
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

  // A blocker of someone's check-in becomes a task, once: `text` is one line of their
  // blockers. Anyone in the room does it; the task is the person's, carries the occurrence
  // (meetingId@date) and the call that is it while it goes. Doing it again changes nothing.
  // Resolves to the task's id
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
    await room.calls.setTasks([{ ...task, at }])
    return taskId
  }

  // What this computer has of the room for getting ready for one occurrence of a meeting: the
  // last time it was held (the latest call of an earlier occurrence of the same meeting that left
  // anything: someone in it, talking times, words or minutes, as "Last time" counts it, so a call
  // with transcription off was held too) with its minutes and marked decisions, the people heard
  // in it (from the talking times their voice detectors wrote, and the transcript of a call older
  // than those), the room's open tasks (this
  // meeting's first), and the messages since that meeting ended. Nothing is written, nothing is
  // asked of anyone, and a secure room keeps none of it. { meetingId, occurrence, title,
  // last: { callId, date, startedAt, endedAt, minutes, decisions: [text], people } | null,
  // tasks: [{ id, title, owner (a name), mine, due, series }], taskCount, messages: [{ from,
  // name, at, text }], messageCount, since }
  async getPrepare(roomId, meetingId, occurrence) {
    const room = this.account.roomOpen._keeping(roomId)
    const { meetingId: id, occurrence: date } = meetingRefOf({ meetingId, occurrence })
    const meeting = await this.account.meetings._meeting(roomId, id)
    if (!isOccurrenceOf(meeting, date)) throw new Error('Not an occurrence of the meeting')
    const nameOf = await this._namer(room)

    let last = null
    const earlier = (await room.meetings.getCallMeetings())
      .filter((link) => link.meetingId === id && link.occurrence < date)
      // the latest occurrence first, and of one, its newest call (a call id starts with its time)
      .sort((a, b) => b.occurrence.localeCompare(a.occurrence) || b.callId.localeCompare(a.callId))
    // a call is linked to its occurrence as someone joins it (call.linking): it was held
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
      .sort((a, b) => Number(b.series) - Number(a.series)) // stable: the order of getTasks stays
      .map(({ task, series }) => ({
        id: task.id,
        title: task.title,
        // a member's key, or the name the minutes gave (matched to nobody)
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

  // The name each member has now, 'Someone' for a key with no profile
  async _namer(room) {
    const names = new Map()
    for (const profile of await room.getProfiles()) {
      names.set(b4a.toString(profile.key, 'hex'), profile.name)
    }
    return (key) => names.get(key) || 'Someone'
  }

  // What YOU said in the call that is one occurrence of a meeting, for a draft of your own
  // check-in: the segments signed by this identity and no one else's, however the window asks.
  // { callId, lines: [{ startMs, text }] (the newest, in order), closed } — closed: the call
  // ended, so the check-in can't be saved any more (setCheckin says so). The draft itself is made
  // by the AI worker on this computer and goes nowhere else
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
        if (!b4a.equals(segment.key, this.account.identity.key) || !segment.text) continue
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

  // The week's check-ins of a meeting, for the Friday summary: the days Monday to Sunday of the
  // week the occurrence is in, each with what people saved — { meetingId, occurrence, monday,
  // sunday, days: [{ date, entries: [{ key, name, yesterday, today, blockers: [{ text, state }] }] }],
  // digest: [{ name, done, blockers }] (daily.js weekDigest) }.
  // state: whether the blocker became a task, and 'open' or 'done'. Entries by name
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
      digest: weekDigest(sorted) // what each person reported, from the check-ins themselves
    }
  }
}

// The blockers of a check-in, one task each: its lines
function blockerLines(blockers) {
  return blockers.split('\n').filter((line) => line !== '')
}

// A task from a blocker: named after the meeting, and the occurrence, the person and the
// words, so it is made once however many times it is asked for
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
