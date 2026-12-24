const b4a = require('b4a')
const logged = require('./logged')
const { speakingOf } = require('./notes')
const {
  MAX_AT,
  taskOf,
  sortTasks,
  normalTitle,
  ownerFor,
  commitmentsOf,
  assigns
} = require('./tasks')
const { dueDayOf, isoDayOf, dueAtOf } = require('./tasks')
const { decisionOf, decisionsLog, byMoment, reviewOf, dissentOf, othersOf } = require('./decisions')
const { MAX_TEXTS } = require('./similar')
const { foundDecisionId, foundTaskId, keptQuestionId } = require('./found')
const { searchRoom } = require('./search')
const { chunksOf, messageDocsOf } = require('./ask')
const { record, nextAt } = require('./checks')
const { TEXT, COUNT, cleanName } = require('./limits')
const {
  isCallId,
  isClipId,
  segmentOf,
  voiceOf,
  slideOf,
  MAX_SLIDES,
  minutesOf,
  MAX_CALL_SEGMENTS,
  MAX_CALL_CHARS
} = require('./rules')
const { occurrences, isTimeZone } = require('./schedule')
const { MAX_CALL_MS, newCallId, startOf } = require('./account-call')
const { toView } = require('./account-view')
const { allHere } = require('./account-transfers')
const { may, roleIn } = require('./roles')
const { lineEditOf, speakerNameOf, glossaryTermOf } = require('./transcript')

const SEARCH_MESSAGES = 5000
const VOICE_PENDING = 20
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

  async editLine(roomId, { callId, speaker, startMs, text }) {
    const room = await this._correcting(roomId)
    const line = lineEditOf({
      callId,
      speaker: keyOf(speaker),
      startMs,
      text: typeof text === 'string' ? text.trim() : text
    })
    const segment = await room.base.view.get('@capy/segments', {
      callId,
      startMs,
      key: line.speaker
    })
    if (!segment) throw new Error('No such line')
    const me = this.account.identity.key
    if (!b4a.equals(line.speaker, me) && !may.correct(await roleIn(room.base.view, me))) {
      throw new Error('Only who said it, the room’s owner, an admin or a moderator can edit it')
    }
    await room.calls.editLine(line)
  }

  async nameSpeaker(roomId, { callId, speaker, voice, name }) {
    const room = await this._correcting(roomId)
    const named = speakerNameOf({ callId, speaker: keyOf(speaker), voice, name: cleanName(name) })
    const me = this.account.identity.key
    if (!b4a.equals(named.speaker, me) && !may.correct(await roleIn(room.base.view, me))) {
      throw new Error('Only who heard it, the room’s owner, an admin or a moderator can rename it')
    }
    // a voice with no name is the device owner's own, read as theirs everywhere
    const lines = await room.calls.getSegments(callId)
    const heard = (line) => b4a.equals(line.key, named.speaker) && line.voice === voice && line.name
    if (!lines.some(heard)) throw new Error('Only a voice the room named can be renamed')
    await room.calls.nameSpeaker(named)
    await this._keepTerm(room, named.name).catch(logged('glossary'))
  }

  async setGlossaryTerm(roomId, { term, deleted }) {
    const room = await this._correcting(roomId)
    const kept = glossaryTermOf({ term: cleanName(term), deleted })
    if (kept.deleted) {
      const current = await room.base.view.get('@capy/glossary', { term: kept.term })
      if (current && !current.deleted) await room.calls.setGlossaryTerm(kept)
    } else await this._keepTerm(room, kept.term)
  }

  async _keepTerm(room, term) {
    const live = await room.calls.getGlossary()
    if (live.some((one) => one.term.toLowerCase() === term.toLowerCase())) return
    if (live.length >= COUNT.glossaryTerms) throw new Error('The list of names and terms is full')
    await room.calls.setGlossaryTerm({ term, deleted: false })
  }

  async getGlossary(roomId) {
    const room = this.account.roomOpen._room(roomId)
    if (room.secure) return []
    return (await room.calls.getGlossary()).sort((a, b) => b.at - a.at).map((item) => item.term)
  }

  async _correcting(roomId) {
    this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Corrections need an identity')
    return await this.account.roomOpen._posting(roomId)
  }

  async addVoices(roomId, { callId, segments }) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    if (!Array.isArray(segments) || segments.length === 0 || segments.length > MAX_CALL_SEGMENTS) {
      throw new Error(`segments must be 1 to ${MAX_CALL_SEGMENTS} lines`)
    }
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Voices need an identity')
    const me = this.account.identity.key
    if (this.account.callState._callIdOf(this.account._live.get(roomId)) === callId) {
      throw new Error('Name the voices once the call is over')
    }
    const there =
      this.account.roomOpen._liveOf(roomId)?.calls.has(callId) ||
      (await room.calls.getAttendance(callId)).some((person) => b4a.equals(person.key, me))
    if (!there) throw new Error('Not a call you were in')
    const mine = (await room.calls.getSegments(callId)).filter((segment) =>
      b4a.equals(segment.key, me)
    )
    // saving twice, after a lost answer, keeps the first names; a line the room left out stays plain
    if (mine.some((segment) => segment.voice)) return
    const taken = new Set(mine.map((segment) => segment.startMs))
    const lines = []
    for (const fields of segments) {
      const name = typeof fields?.name === 'string' ? cleanName(fields.name) : null
      const { voice } = voiceOf({ voice: fields?.voice, name })
      const segment = segmentOf({ ...fields, callId })
      // the room drops a second line at the same person and moment, so one at a taken moment moves on
      while (taken.has(segment.startMs)) segment.startMs++
      taken.add(segment.startMs)
      segment.endMs = Math.max(segment.endMs, segment.startMs)
      lines.push({ ...segment, voice, name })
    }
    const chars = (list) =>
      list.reduce((sum, segment) => sum + (segment.original ?? segment.text).length, 0)
    if (
      mine.length + lines.length > MAX_CALL_SEGMENTS ||
      chars(mine) + chars(lines) > MAX_CALL_CHARS
    ) {
      throw new Error('This call has too many lines to name its voices')
    }
    await room.calls.addVoices(lines)
  }

  async addSlide(roomId, fields) {
    const slide = slideOf(fields)
    this.account.roomOpen._keeping(roomId)
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.calls.has(slide.callId)) throw new Error('Not a call you were in')
    if (!this.account.identity) throw new Error('Slides need an identity')
    if (!(await this.account.roomSettings.getRecordingRule(roomId)).mayRecord) {
      throw new Error("The room's rule doesn't let you keep its slides")
    }
    if (
      (await live.room.calls.countSlides(slide.callId, this.account.identity.key)) >= MAX_SLIDES
    ) {
      throw new Error(`A call keeps up to ${MAX_SLIDES} slides of each person`)
    }
    await live.room.calls.addSlide(slide)
  }

  async setMinutes(roomId, fields) {
    const record = minutesOf(fields)
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Minutes need an identity')
    await room.calls.setMinutes(record)
  }

  async getMyNotes(roomId, callId) {
    return await this._myNotes(roomId).get(roomId, callId)
  }

  async setMyNotes(roomId, callId, lines) {
    return await this._myNotes(roomId).setLines(roomId, callId, lines)
  }

  async setMyNotesExpanded(roomId, callId, expanded) {
    return await this._myNotes(roomId).setExpanded(roomId, callId, expanded)
  }

  async setVoiceText(roomId, clipId, text) {
    const notes = this._myNotes(roomId)
    const room = this.account.roomOpen._room(roomId)
    const message = isClipId(clipId) ? await room.messages.getMessage(clipId) : null
    if (!isVoice(message)) throw new Error('That is not a voice message of this room')
    await notes.setVoiceText(roomId, clipId, text)
  }

  async setPictureText(roomId, messageId, text) {
    const notes = this._myNotes(roomId)
    const room = this.account.roomOpen._room(roomId)
    const message = isClipId(messageId) ? await room.messages.getMessage(messageId) : null
    if (!message || !isPicture(message)) {
      throw new Error('That is not a picture of this room')
    }
    await notes.setVoiceText(roomId, messageId, text)
  }

  async getVoicePending(skip) {
    const ready = async (room, id) =>
      (await room.clips.getClip(id)).done && (await allHere(room, id))
    const pending = await this._pending(skip, isVoice, ready)
    return pending.map(({ roomId, id }) => ({ roomId, clipId: id }))
  }

  async getPicturePending(skip) {
    const pending = await this._pending(skip, isPicture, allHere)
    return pending.map(({ roomId, id }) => ({ roomId, messageId: id }))
  }

  async _pending(skip, wanted, ready) {
    const notes = this.account.myNotes
    if (!notes) return []
    const skipped = new Set(Array.isArray(skip) ? skip : [])
    const lists = []
    for (const [roomId, { room }] of this.account._opened()) {
      if (room.secure) continue
      lists.push(
        (await this._pendingIn(roomId, room, skipped, wanted, ready).catch(
          logged('pending texts')
        )) || []
      )
    }
    // one from each room in turn, so one busy room doesn't keep the others waiting
    const pending = []
    for (let i = 0; lists.some((list) => i < list.length); i++) {
      for (const list of lists) if (i < list.length) pending.push(list[i])
    }
    return pending.slice(0, VOICE_PENDING)
  }

  _myNotes(roomId) {
    this.account.roomOpen._keeping(roomId)
    if (!this.account.myNotes) throw new Error('Notes are not kept on this device')
    return this.account.myNotes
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
    await room.calls.setTasks([{ ...task, at, assigned: assigns(current, task) }])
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
        by: b4a.toString(record.key, 'hex'),
        assignedBy: record.assignedBy ? b4a.toString(record.assignedBy, 'hex') : ''
      }))
    return sortTasks(tasks).slice(0, TASKS_SHOWN)
  }

  async getCommitments() {
    const owe = []
    const owed = []
    for (const [roomId, live] of this.account._opened()) {
      if (live.room.secure) continue
      const names = new Map(
        (await live.room.getProfiles()).map((profile) => [
          b4a.toString(profile.key, 'hex'),
          profile.name
        ])
      )
      const tasks = await this.getTasks(roomId, { open: true })
      const gone = await live.room.people.getDepartures()
      const people = [...names.keys()].filter((key) => !gone.has(key))
      const { owe: mine, owed: theirs } = commitmentsOf(tasks, this.account.me, people)
      const entry = (task) => ({
        roomId,
        id: task.id,
        title: task.title,
        due: task.due,
        dueAt: task.dueAt,
        with: task.with,
        name: names.get(task.with) ?? ''
      })
      owe.push(...mine.map(entry))
      owed.push(...theirs.map(entry))
    }
    const byDue = (a, b) => (a.dueAt || MAX_AT) - (b.dueAt || MAX_AT)
    return { owe: owe.sort(byDue), owed: owed.sort(byDue) }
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
    this._wrote(roomId, room, decision)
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
    if (!withdraw && decision.text !== current.text) this._wrote(roomId, room, decision)
  }

  _wrote(roomId, room, { callId, id, text }) {
    if (text === '') return
    room.calls
      .getDecisionReviews()
      .then(async (reviews) => {
        const decisions = await room.calls.getDecisions()
        const others = othersOf(decisions, reviews, { callId, id }, MAX_TEXTS - 1)
        this.account.emit('decision-written', roomId, {
          callId,
          id,
          text,
          others: others.map((other) => ({
            callId: other.callId,
            id: other.id,
            text: other.text,
            momentMs: other.momentMs,
            by: b4a.toString(other.key, 'hex'),
            startedAt: startOf(other.callId)
          }))
        })
      })
      .catch(logged('decision written'))
  }

  async reviewDecision(roomId, fields) {
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Decisions need an identity')
    const review = reviewOf(fields)
    await this._standingIn(room, review)
    if (review.replacedBy !== '') {
      const [callId, id] = review.replacedBy.split('/')
      await this._standingIn(room, { callId, id })
    }
    const current = await room.calls.getDecisionReview(review.callId, review.id)
    await room.calls.setDecisionReview({ ...review, at: nextAt(current) })
  }

  async dissentDecision(roomId, fields) {
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Decisions need an identity')
    const dissent = dissentOf(fields)
    const decision = await this._standingIn(room, dissent)
    if (b4a.equals(decision.key, this.account.identity.key)) {
      throw new Error('You can’t disagree with your own decision')
    }
    const current = await room.calls.getDissent(
      dissent.callId,
      dissent.id,
      this.account.identity.key
    )
    await room.calls.setDissent({ ...dissent, at: nextAt(current) })
  }

  async _standingIn(room, { callId, id }) {
    const decision = await room.calls.getDecision(callId, id)
    if (!decision || decision.deleted) throw new Error('Not a decision of this room')
    return decision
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
    if (!current) {
      await room.calls.setDecision({ ...decision, at: Date.now() })
      this._wrote(roomId, room, decision)
    }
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
      {
        ...task,
        at: Math.min(MAX_AT, current ? Math.max(now, current.at + 1) : now),
        assigned: assigns(current, task)
      }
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
    const by = (record) => ({ ...record, by: b4a.toString(record.key, 'hex') })
    const reviews = (await room.calls.getDecisionReviews()).map(by)
    const dissents = (await room.calls.getDissents()).map(by)
    return decisionsLog(records, { calls, meetings, startOf, reviews, dissents })
  }

  async search(roomId, query, { voice = true } = {}) {
    if (typeof query !== 'string' || query.length > TEXT.ask.max) {
      throw new Error(`query must be up to ${TEXT.ask.max} characters`)
    }
    const room = this.account.roomOpen._room(roomId)
    return searchRoom({
      query,
      calls: await this._callsWithText(room),
      messages: await this._messagesWithText(roomId, room, voice)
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
    for (const message of await this._messagesWithText(roomId, room, true)) {
      if (!message.kind || !message.text.trim()) continue
      docs.push(...messageDocsOf({ ...message, name: nameOf(message.from) }))
    }
    return docs
  }

  async _pendingIn(roomId, room, skipped, wanted, ready) {
    const texts = await this.account.myNotes.getVoiceTexts(roomId)
    const list = []
    for (const message of (await room.messages.getMessages({ limit: SEARCH_MESSAGES })).reverse()) {
      if (list.length === VOICE_PENDING) break
      const { id } = message
      if (!wanted(message) || Object.hasOwn(texts, id) || skipped.has(id)) continue
      if (room.cleared.has(id)) continue
      if (await ready(room, id).catch(logged('pending texts'))) list.push({ roomId, id })
    }
    return list
  }

  async _messagesWithText(roomId, room, voice) {
    const notes = voice ? this.account.myNotes : null
    // a store this device can't read leaves the search with the room's own words, as for agents
    const texts = notes
      ? await notes.getVoiceTexts(roomId).catch((err) => {
          logged('voice transcripts')(err)
          return {}
        })
      : {}
    const unseen = new Set(Object.keys(texts))
    const gone = []
    const views = []
    for (const message of await room.messages.getMessages({ limit: SEARCH_MESSAGES })) {
      const view = toView(message, room, this.account.me)
      const said = unseen.delete(view.id)
      if (view.deleted && said) gone.push(view.id)
      if (view.voice && said && !view.removedHere) {
        view.kind = 'voice'
        view.text = texts[view.id]
        if (view.comment) view.callId = view.comment
      } else if (isPicture(message) && !view.removedHere) {
        view.kind = 'picture'
        // the words read on it on this device go with its caption
        if (said) view.text = [view.text, texts[view.id]].filter(Boolean).join('\n')
      }
      views.push(view)
    }
    const older = [...unseen]
    const kept = await Promise.all(older.map((id) => room.messages.getMessage(id)))
    // a message still locked shows no files, so isPicture can't judge it here
    const keeps = (message) =>
      !!message && !message.deleted && (isVoice(message) || !message.info.clip)
    gone.push(...older.filter((id, i) => !keeps(kept[i])))
    if (gone.length > 0) {
      await notes.dropVoiceTexts(roomId, gone).catch(logged('voice transcripts'))
    }
    return views
  }

  async _callsWithText(room) {
    const calls = new Map()
    const callOf = (callId) => {
      if (!calls.has(callId)) {
        calls.set(callId, {
          callId,
          startedAt: startOf(callId),
          segments: [],
          slides: [],
          minutes: null,
          decisions: []
        })
      }
      return calls.get(callId)
    }
    for (const segment of await room.calls.getSegments()) {
      const { key, startMs, text, name } = segment
      callOf(segment.callId).segments.push({ key: b4a.toString(key, 'hex'), startMs, text, name })
    }
    for (const { callId, key, startMs, page, text } of await room.calls.getSlides()) {
      if (text) callOf(callId).slides.push({ key: b4a.toString(key, 'hex'), startMs, page, text })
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
      call.slides.sort((a, b) => a.startMs - b.startMs)
      call.decisions.sort(byMoment)
    }
    return [...calls.values()]
  }
}

function keyOf(hex) {
  if (typeof hex !== 'string' || !/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error('speaker must be a key')
  }
  return b4a.from(hex, 'hex')
}

function isPicture(message) {
  const files = Array.isArray(message.info.files) ? message.info.files : []
  return !message.deleted && files.some((file) => /^image\//.test(file?.type))
}

function isVoice(message) {
  return !!message && !message.deleted && !!message.info.clip && message.info.kind === 'voice'
}
