// Account's methods for meetings and their agendas
const b4a = require('b4a')
const { record } = require('./checks')
const {
  isCallId,
  isMeetingId,
  isAnswer,
  meetingOf,
  occurrenceChangeOf,
  callAgendaOf,
  rangeOf
} = require('./rules')
const {
  occurrences,
  instanceOf,
  nextOccurrence,
  isOccurrenceOf,
  isTimeZone,
  icsOf
} = require('./schedule')
const { newCallId } = require('./account-call')
const { viewMeetingOf } = require('./account-view')

module.exports = class AccountMeetings {
  constructor(account) {
    this.account = account
  }

  // Scheduled meetings. A meeting from the view (as rules.meetingOf reads it) goes in
  // the room signed by this identity, its organizer, and a message in the room's timeline says
  // so. Resolves with its id, shaped like a call's
  async scheduleMeeting(roomId, data) {
    const meeting = viewMeetingOf(data)
    this.account.roomOpen._keeping(roomId) // a secure room lasts one call
    const room = this._signer(roomId)
    const id = newCallId(Date.now())
    await room.meetings.setMeeting(id, meeting)
    await this._announce(room, id, 'scheduled', meeting.title)
    return id
  }

  // The whole series changes: only its organizer or the room's owner may
  async editMeeting(roomId, meetingId, data) {
    const meeting = viewMeetingOf(data)
    const { room, current } = await this._editable(roomId, meetingId)
    await room.meetings.setMeeting(meetingId, { ...meeting, cancelled: current.cancelled })
    await this._announce(room, meetingId, 'changed', meeting.title)
  }

  // One occurrence changes alone (moved, its own title, length or agenda, or cancelled), on
  // top of what changed for it before
  async editOccurrence(roomId, meetingId, occurrence, data) {
    const change = occurrenceChangeOf(data)
    const { room, current } = await this._editable(roomId, meetingId)
    if (!isOccurrenceOf(current, occurrence)) throw new Error('Not an occurrence of the meeting')
    const merged = { ...current.changes[occurrence], ...change }
    await room.meetings.setOccurrence(meetingId, occurrence, merged)
    const action = merged.cancelled ? 'cancelled' : 'changed'
    await this._announce(room, meetingId, action, merged.title ?? current.title, occurrence)
  }

  // The whole series is called off, or with `occurrence` that one alone
  async cancelMeeting(roomId, meetingId, occurrence = null) {
    if (occurrence !== null) {
      await this.editOccurrence(roomId, meetingId, occurrence, { cancelled: true })
      return
    }
    const { room, current } = await this._editable(roomId, meetingId)
    await room.meetings.setMeeting(meetingId, { ...meetingOf(current), cancelled: true })
    await this._announce(room, meetingId, 'cancelled', current.title)
  }

  // Going ('yes'), maybe, or can't ('no') to one occurrence, for yourself
  async rsvp(roomId, meetingId, occurrence, answer) {
    if (!isAnswer(answer)) throw new Error('answer must be yes, maybe or no')
    const room = this._signer(roomId)
    const meeting = await this._meeting(roomId, meetingId)
    if (!isOccurrenceOf(meeting, occurrence)) throw new Error('Not an occurrence of the meeting')
    await room.meetings.setRsvp(meetingId, occurrence, answer)
  }

  // The room's meetings for the view, by id: what each is (as rules.meetingOf reads it), who
  // organizes it and who wrote it last, whether you may change it, what changed for single
  // occurrences ({ [occurrence]: change }) and everyone's answers ({ [occurrence]: { [key]:
  // answer } })
  async getMeetings(roomId) {
    const room = this.account.roomOpen._room(roomId)
    const owner = await room.getOwner()
    const hex = (key) => b4a.toString(key, 'hex')
    const meetings = []
    for (const record of await room.meetings.getMeetings()) {
      const organizer = hex(record.organizer)
      const changes = {}
      for (const change of await room.meetings.getChanges(record.id)) {
        changes[change.occurrence] = occurrenceChangeOf(change.data)
      }
      const rsvps = {}
      for (const { occurrence, key, answer } of await room.meetings.getRsvps(record.id)) {
        rsvps[occurrence] = { ...rsvps[occurrence], [hex(key)]: answer }
      }
      meetings.push({
        id: record.id,
        ...meetingOf(record.data),
        organizer,
        by: hex(record.key),
        at: record.at,
        canEdit:
          this.account.me !== null && (this.account.me === organizer || this.account.me === owner),
        changes,
        rsvps
      })
    }
    return meetings
  }

  // Every room's occurrences that overlap [from, to) (instants, up to 400 days apart), by
  // start: [{ roomId, room, meetingId, occurrence, start, end, title, …, rsvps, answer (yours),
  // callId (the call that is that occurrence, while it goes) }]
  async getUpcoming(range) {
    const { from, to } = rangeOf(range)
    const items = []
    for (const roomId of this.account._live.keys()) {
      items.push(...(await this._occurrencesIn(roomId, from, to)))
    }
    return items.sort((a, b) => a.start - b.start)
  }

  async _occurrencesIn(roomId, from, to) {
    const live = this.account._live.get(roomId)
    const callId = this.account.callState._callIdOf(live)
    const link = callId === null ? null : await live.room.meetings.getCallMeeting(callId)
    const items = []
    for (const meeting of await this.getMeetings(roomId)) {
      if (!isTimeZone(meeting.tz)) continue // a zone this runtime doesn't know: no dates for it
      for (const item of occurrences(meeting, meeting.changes, { from, to })) {
        const rsvps = meeting.rsvps[item.occurrence] ?? {}
        const isCall = link?.meetingId === meeting.id && link.occurrence === item.occurrence
        items.push({
          roomId,
          room: live.room.name,
          meetingId: meeting.id,
          ...item,
          tz: meeting.tz,
          repeat: meeting.repeat,
          template: meeting.template,
          organizer: meeting.organizer,
          canEdit: meeting.canEdit,
          rsvps,
          answer: rsvps[this.account.me] ?? null,
          callId: isCall ? callId : null
        })
      }
    }
    return items
  }

  // A meeting as a calendar file (RFC 5545): the series, or one occurrence
  async getIcs(roomId, meetingId, occurrence = null) {
    const room = this.account.roomOpen._room(roomId)
    const meeting = await this._meeting(roomId, meetingId)
    if (occurrence !== null && !isOccurrenceOf(meeting, occurrence)) {
      throw new Error('Not an occurrence of the meeting')
    }
    if (!isTimeZone(meeting.tz)) throw new Error(`The time zone ${meeting.tz} isn't known here`)
    const names = {}
    for (const member of await this.account.members.getMembers(roomId)) {
      names[member.key] = member.name
    }
    const person = (key) => ({ key, name: names[key] ?? key.slice(0, 4) })
    // Who's going: to that occurrence, or to the series' next one
    const now = Date.now()
    const answering =
      occurrence ?? nextOccurrence(meeting, meeting.changes, now)?.occurrence ?? meeting.date
    const attendees = Object.entries(meeting.rsvps[answering] ?? {}).map(([key, answer]) => {
      return { ...person(key), answer }
    })
    return icsOf(meeting, meeting.changes, {
      id: meetingId,
      now,
      room: room.name,
      organizer: person(meeting.organizer),
      attendees,
      names,
      occurrence
    })
  }

  // A call's agenda as it goes, and the occurrence the call is: { callId, meeting: { id,
  // occurrence (meetingId@date), date, title, start, minutes, agenda } | null, agenda: { items,
  // current, since, by, at } | null }. Before anyone moved it, the agenda is the meeting's, not
  // started
  async getAgenda(roomId, callId) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    return await this._agendaOf(roomId, callId)
  }

  // getAgenda for a room's object, with the room's meetings when the caller already has them
  async _agendaOf(roomId, callId, meetings = null) {
    const room = this.account.roomOpen._room(roomId)
    const link = await room.meetings.getCallMeeting(callId)
    let meeting = null
    if (link) {
      const { meetingId, occurrence } = link
      const data = meetings
        ? meetings.find((item) => item.id === meetingId)
        : await this._meeting(roomId, meetingId)
      const change = data.changes[occurrence] ?? {}
      meeting = {
        id: meetingId,
        occurrence: meetingId + '@' + occurrence,
        date: occurrence,
        title: change.title ?? data.title,
        template: data.template, // the kind of meeting, which its notes start from
        // when it began, on a runtime that knows its zone
        start: isTimeZone(data.tz) ? instanceOf(data, occurrence, change).start : null,
        minutes: change.minutes ?? data.minutes,
        agenda: change.agenda ?? data.agenda,
        repeats: data.repeat.freq !== 'none' // a repeating meeting has a "Last time"
      }
    }
    const record = await room.meetings.getCallAgenda(callId)
    let agenda = null
    if (record) {
      agenda = { ...callAgendaOf(record.data), by: b4a.toString(record.key, 'hex'), at: record.at }
    } else if (meeting && meeting.agenda.length > 0) {
      const items = meeting.agenda.map((item) => ({ ...item, done: false, spent: 0 }))
      agenda = { items, current: -1, since: 0, by: null, at: 0 }
    }
    return { callId, meeting, agenda }
  }

  // The agenda of a call moved on (an item done, the next one on, one added): its whole state,
  // as rules.callAgendaOf reads it
  async setAgenda(roomId, { callId, agenda }) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    const state = callAgendaOf(agenda)
    await this._signer(roomId).meetings.setCallAgenda(callId, state)
  }

  // A room this identity can sign in
  _signer(roomId) {
    const room = this.account.roomOpen._room(roomId)
    if (!this.account.identity) throw new Error('Meetings need an identity')
    return room
  }

  async _meeting(roomId, meetingId) {
    if (!isMeetingId(meetingId)) throw new Error('meetingId must be a meeting id')
    const meeting = (await this.getMeetings(roomId)).find((item) => item.id === meetingId)
    if (!meeting) throw new Error('Meeting not found')
    return meeting
  }

  async _editable(roomId, meetingId) {
    const room = this._signer(roomId)
    const current = await this._meeting(roomId, meetingId)
    if (!current.canEdit) {
      throw new Error("Only the meeting's organizer or the room's owner can change it")
    }
    return { room, current }
  }

  // The message in the room's timeline that shows the meeting's card (its text is for apps
  // that don't know meetings)
  async _announce(room, meetingId, action, title, occurrence = null) {
    const text = action[0].toUpperCase() + action.slice(1) + ' “' + title + '”'
    const meeting =
      occurrence === null ? { id: meetingId, action } : { id: meetingId, action, occurrence }
    await room.messages.addMessage(text, { at: Date.now(), meeting })
  }
}
