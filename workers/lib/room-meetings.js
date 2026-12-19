const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const { signable } = require('./identity')
const {
  meetingOf,
  occurrenceChangeOf,
  callAgendaOf,
  isAnswer,
  isMeetingId,
  isDate,
  isCallId,
  MAX_CHECKINS
} = require('./rules')
const { isOccurrenceOf } = require('./schedule')
const { record, replaces, nextAt } = require('./checks')
const votes = require('./votes')
const limits = require('./limits')
const { mutedIn, isSecure, counted, bump, another } = require('./room-view')

module.exports = class RoomMeetings {
  constructor(room) {
    this.room = room
  }

  _addMeetingRoutes() {
    this.room.router.add('@capy/set-checkin', async (data, context) => {
      if (
        !isRef(data) ||
        !record.checkin(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.checkin))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      const meeting = await context.view.get('@capy/meetings', { id: data.meetingId })
      if (!meeting || !isOccurrenceOf(meetingOf(meeting.data), data.occurrence)) return
      if (await mutedIn(context.view, data.key)) return
      const own = { key: data.key, meetingId: data.meetingId }
      const current = await context.view.get('@capy/checkins', {
        ...own,
        occurrence: data.occurrence
      })
      if (!replaces(current, data)) return
      if (!current) {
        const range = { gte: own, lte: own, limit: MAX_CHECKINS + 1 }
        const days = await context.view.find('@capy/checkins', range).toArray()
        // A range by a key prefix can run on into the next person's check-ins
        const mine = days.filter(
          (day) => b4a.equals(day.key, data.key) && day.meetingId === data.meetingId
        )
        if (mine.length >= MAX_CHECKINS) return
        if (!(await another(context.view, 'checkins', data.key))) return
      }
      await context.view.insert('@capy/checkins', data)
    })
    // A handler that threw would stop the room's view for everyone, so bad records are skipped
    this.room.router.add('@capy/set-meeting', async (data, context) => {
      if (!isMeetingId(data.id) || !record.meeting(data) || !isValid(meetingOf, data.data)) return
      if (!(await this.room.messages._signedBy(context.view, data, signable.meeting))) return
      const current = await context.view.get('@capy/meetings', { id: data.id })
      if (current) {
        if (newer(current, data) || !(await organizes(context.view, current, data.key))) return
        data.organizer = current.organizer
      } else if (!(await votes.mayMeet(context.view, data.id, data.key))) {
        return // a find-a-time proposal's id is reserved for its organizer's meeting
      } else if (await another(context.view, 'meetings', data.key)) {
        data.organizer = data.key
      } else {
        return
      }
      await context.view.insert('@capy/meetings', data)
    })
    this.room.router.add('@capy/set-occurrence', async (data, context) => {
      if (!isRef(data) || !record.meeting(data) || !isValid(occurrenceChangeOf, data.data)) return
      if (!(await this.room.messages._signedBy(context.view, data, signable.occurrence))) return
      const meeting = await context.view.get('@capy/meetings', { id: data.meetingId })
      if (!meeting || !isOccurrenceOf(meetingOf(meeting.data), data.occurrence)) return
      if (!(await organizes(context.view, meeting, data.key))) return
      const current = await context.view.get('@capy/meeting-changes', {
        meetingId: data.meetingId,
        occurrence: data.occurrence
      })
      if (current && newer(current, data)) return
      if (!current) {
        const changes = 'meeting/changes/' + data.meetingId
        if ((await counted(context.view, changes)) >= limits.PER_MEETING.changes) return
        await bump(context.view, changes, 1)
      }
      await context.view.insert('@capy/meeting-changes', data)
    })
    this.room.router.add('@capy/set-rsvp', async (data, context) => {
      if (!isRef(data) || !record.meeting(data) || !isAnswer(data.answer)) return
      if (!(await this.room.messages._signedBy(context.view, data, signable.rsvp))) return
      const meeting = await context.view.get('@capy/meetings', { id: data.meetingId })
      if (!meeting || !isOccurrenceOf(meetingOf(meeting.data), data.occurrence)) return
      const current = await context.view.get('@capy/rsvps', {
        meetingId: data.meetingId,
        occurrence: data.occurrence,
        key: data.key
      })
      if (!replaces(current, data)) return
      if (!current && !(await another(context.view, 'rsvps', data.key))) return
      await context.view.insert('@capy/rsvps', data)
    })
    this.room.router.add('@capy/set-call-meeting', async (data, context) => {
      if (!isCallId(data.callId) || !isRef(data)) return
      if (!(await this.room.messages._signedBy(context.view, data, signable.callMeeting))) return
      if (await context.view.get('@capy/call-meetings', { callId: data.callId })) return
      const meeting = await context.view.get('@capy/meetings', { id: data.meetingId })
      if (!meeting || !isOccurrenceOf(meetingOf(meeting.data), data.occurrence)) return
      if (!(await another(context.view, 'callMeetings', data.key, 'calls'))) return
      await context.view.insert('@capy/call-meetings', data)
    })
    // The later record in the log wins, not the later `at`, so a far-future `at` can't freeze it
    this.room.router.add('@capy/set-call-agenda', async (data, context) => {
      if (!isCallId(data.callId) || !isValid(callAgendaOf, data.data)) return
      if (!(await this.room.messages._signedBy(context.view, data, signable.callAgenda))) return
      const current = await context.view.get('@capy/call-agendas', { callId: data.callId })
      if (!current && !(await another(context.view, 'agendas', data.key, 'calls'))) return
      await context.view.insert('@capy/call-agendas', data)
    })
    // The first copy wins, so two devices ending a call at once leave one recap
    this.room.router.add('@capy/set-recap', async (data, context) => {
      if (!isCallId(data.callId) || !record.recap(data)) return
      if (!(await this.room.messages._signedBy(context.view, data, signable.recap))) return
      if (await isSecure(context.view)) return
      if (await context.view.get('@capy/recaps', { callId: data.callId })) return
      if (!(await another(context.view, 'recaps', data.key, 'calls'))) return
      await context.view.insert('@capy/recaps', data)
    })
  }

  async setMeeting(id, data) {
    const record = this._sign({ id, at: nextAt(await this.getMeeting(id)), data }, 'meeting')
    await this.room._append(Dispatch.encode('@capy/set-meeting', record))
  }

  async setOccurrence(meetingId, occurrence, data) {
    const current = await this.room.base.view.get('@capy/meeting-changes', {
      meetingId,
      occurrence
    })
    const record = this._sign({ meetingId, occurrence, at: nextAt(current), data }, 'occurrence')
    await this.room._append(Dispatch.encode('@capy/set-occurrence', record))
  }

  async setRsvp(meetingId, occurrence, answer) {
    const record = this._sign({ meetingId, occurrence, answer, at: Date.now() }, 'rsvp')
    await this.room._append(Dispatch.encode('@capy/set-rsvp', record))
  }

  async setCallMeeting({ callId, meetingId, occurrence }) {
    const record = this._sign({ callId, meetingId, occurrence, at: Date.now() }, 'callMeeting')
    await this.room._append(Dispatch.encode('@capy/set-call-meeting', record))
  }

  async setCheckin(fields) {
    const own = { key: this.room.identity.key, meetingId: fields.meetingId }
    const current = await this.room.base.view.get('@capy/checkins', {
      ...own,
      occurrence: fields.occurrence
    })
    const record = this._sign({ ...fields, at: nextAt(current) }, 'checkin')
    await this.room._append(Dispatch.encode('@capy/set-checkin', record))
  }

  async getCheckins(meetingId = null) {
    const all = await this.room.base.view.find('@capy/checkins', {}).toArray()
    return meetingId === null ? all : all.filter((entry) => entry.meetingId === meetingId)
  }

  async getCheckin(key, meetingId, occurrence) {
    return await this.room.base.view.get('@capy/checkins', { key, meetingId, occurrence })
  }

  async setCallAgenda(callId, data) {
    const record = this._sign({ callId, at: Date.now(), data }, 'callAgenda')
    await this.room._append(Dispatch.encode('@capy/set-call-agenda', record))
  }

  async setRecap(callId, data) {
    const record = this._sign({ callId, at: Date.now(), data }, 'recap')
    await this.room._append(Dispatch.encode('@capy/set-recap', record))
  }

  async getRecap(callId) {
    return await this.room.base.view.get('@capy/recaps', { callId })
  }

  async getRecaps() {
    return await this.room.base.view.find('@capy/recaps', {}).toArray()
  }

  async getMeetings() {
    return await this.room.base.view.find('@capy/meetings', {}).toArray()
  }

  async getMeeting(id) {
    return await this.room.base.view.get('@capy/meetings', { id })
  }

  async getChanges(meetingId) {
    const query = { gte: { meetingId }, lte: { meetingId } }
    return await this.room.base.view.find('@capy/meeting-changes', query).toArray()
  }

  async getRsvps(meetingId) {
    const query = { gte: { meetingId }, lte: { meetingId } }
    return await this.room.base.view.find('@capy/rsvps', query).toArray()
  }

  async getCallMeeting(callId) {
    return await this.room.base.view.get('@capy/call-meetings', { callId })
  }

  async getCallMeetings() {
    return await this.room.base.view.find('@capy/call-meetings', {}).toArray()
  }

  async getCallAgenda(callId) {
    return await this.room.base.view.get('@capy/call-agendas', { callId })
  }

  _sign(fields, kind) {
    const record = { ...fields, key: this.room.identity.key }
    record.proof = this.room.identity.sign(signable[kind](this.room.hex, record))
    return record
  }
}

// True when the kept record wins: a later `at`, or the same `at` and a bigger key
function newer(current, data) {
  return !replaces(current, data, { keyTie: true })
}

async function organizes(view, meeting, key) {
  if (b4a.equals(meeting.organizer, key)) return true
  const owner = await view.findOne('@capy/owners', {})
  return !!owner && b4a.equals(owner.key, key)
}

function isValid(check, value) {
  try {
    check(value)
    return true
  } catch {
    return false
  }
}

function isRef({ meetingId, occurrence }) {
  return isMeetingId(meetingId) && isDate(occurrence)
}
