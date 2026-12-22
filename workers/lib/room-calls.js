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
  MAX_READ_SEGMENTS,
  heardOnce,
  MAX_SLIDES
} = require('./rules')
const { COUNT } = require('./limits')
const { isTaskRecord } = require('./tasks')
const { MAX_POLLS, MAX_POLLS_PER_WRITER } = require('./poll')
const qa = require('./qa')
const {
  isDecisionRecord,
  mayReplace,
  PER_CALL,
  isReviewRecord,
  isDissentRecord
} = require('./decisions')
const library = require('./library')
const { transcriptOf } = require('./transcript')
const { record, replaces, nextAt } = require('./checks')
const { may, roleIn } = require('./roles')
const { mutedIn, deviceMutedIn, isSecure, counted, bump, another } = require('./room-view')
const { PER_PERSON } = require('./limits')

const MAX_GLOSSARY = COUNT.glossaryTerms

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
      await context.view.insert('@capy/segments', {
        ...data,
        ...(await this._voice(context.view, data))
      })
    })
    this.room.router.add('@capy/set-segment-edit', async (data, context) => {
      if (
        !record.segmentEdit(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.segmentEdit))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      if (await mutedIn(context.view, data.key)) return
      const { callId, speaker, startMs } = data
      if (!(await context.view.get('@capy/segments', { callId, startMs, key: speaker }))) return
      const mine = b4a.equals(data.key, speaker)
      if (!mine && !may.correct(await roleIn(context.view, data.key))) return
      const current = await context.view.get('@capy/segment-edits', { callId, speaker, startMs })
      if (!replaces(current, data, { keyTie: true })) return
      if (!(await another(context.view, 'lineEdits', data.key))) return
      await bump(context.view, 'transcript', 1)
      await context.view.insert('@capy/segment-edits', data)
    })
    this.room.router.add('@capy/set-speaker-name', async (data, context) => {
      if (
        !record.speakerName(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.speakerName))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      if (await mutedIn(context.view, data.key)) return
      const { callId, speaker, voice } = data
      const mine = b4a.equals(data.key, speaker)
      if (!mine && !may.correct(await roleIn(context.view, data.key))) return
      const current = await context.view.get('@capy/speaker-names', { callId, speaker, voice })
      if (!replaces(current, data, { keyTie: true })) return
      if (!(await another(context.view, 'speakerNames', data.key))) return
      await bump(context.view, 'transcript', 1)
      await context.view.insert('@capy/speaker-names', data)
    })
    this.room.router.add('@capy/set-glossary-term', async (data, context) => {
      if (
        !record.glossaryTerm(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.glossaryTerm))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      if (await mutedIn(context.view, data.key)) return
      const current = await context.view.get('@capy/glossary', { term: data.term })
      if (!replaces(current, data, { keyTie: true })) return
      const was = !!current && !current.deleted
      if (was === !data.deleted) return
      if (!was && (await counted(context.view, 'glossary')) >= MAX_GLOSSARY) return
      if (!(await another(context.view, 'glossary', data.key))) return
      await bump(context.view, 'glossary', was ? -1 : 1)
      await bump(context.view, 'glossary-changes', 1)
      await context.view.insert('@capy/glossary', data)
    })
    this.room.router.add('@capy/add-slide', async (data, context) => {
      if (
        !record.slide(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.slide))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      const at = { callId: data.callId, startMs: data.startMs, key: data.key }
      if (await context.view.get('@capy/slides', at)) return
      const shown = 'slides/' + data.callId + '/' + b4a.toString(data.key, 'hex')
      if ((await counted(context.view, shown)) >= MAX_SLIDES) return
      if (!(await another(context.view, 'slides', data.key))) return
      await bump(context.view, shown, 1)
      // apart from the text, so a search or an index never reads the pictures
      await context.view.insert('@capy/slides', { ...data, picture: null })
      if (data.picture) {
        const { callId, startMs, key, picture } = data
        await context.view.insert('@capy/slide-pictures', { callId, startMs, key, picture })
      }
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
    this.room.router.add('@capy/set-call-question', async (data, context) => {
      if (
        !qa.isQuestionRecord(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.callQuestion))
      ) {
        return
      }
      const view = context.view
      if (await isSecure(view)) return
      if (await view.get('@capy/call-questions', { callId: data.callId, id: data.id })) return
      if ((await this._questionRefusal(view, data, context.from)) !== null) return
      const all = 'questions/' + data.callId
      const seq = await counted(view, all)
      await another(view, 'questions', data.key)
      await bump(view, all, 1)
      if (!data.anon) await bump(view, all + '/' + b4a.toString(data.key, 'hex'), 1)
      await bump(view, qa.CHANGES, 1)
      await view.insert('@capy/call-questions', { ...data, seq })
    })
    this.room.router.add('@capy/set-question-mark', async (data, context) => {
      if (
        !qa.isMarkRecord(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.questionMark))
      ) {
        return
      }
      const view = context.view
      const at = { callId: data.callId, id: data.id }
      const question = await view.get('@capy/call-questions', at)
      const current = await view.get('@capy/question-marks', at)
      if (!question || !replaces(current, data)) return
      if ((await mutedIn(view, data.key)) || (await deviceMutedIn(view, context.from))) return
      if (!may.delete(await roleIn(view, data.key))) {
        if (question.anon || !b4a.equals(question.key, data.key)) return
        if (!qa.withdraws(current || qa.UNMARKED, data)) return
      }
      await bump(view, qa.CHANGES, 1)
      await view.insert('@capy/question-marks', data)
    })
    this.room.router.add('@capy/set-question-vote', async (data, context) => {
      if (
        !qa.isVoteRecord(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.questionVote))
      ) {
        return
      }
      const view = context.view
      const { callId, id, key } = data
      if (!(await view.get('@capy/call-questions', { callId, id }))) return
      if (data.up && ((await mutedIn(view, key)) || (await deviceMutedIn(view, context.from)))) {
        return
      }
      if (!replaces(await view.get('@capy/question-votes', { callId, id, key }), data)) return
      await bump(view, qa.CHANGES, 1)
      await view.insert('@capy/question-votes', data)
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

  async editLine({ callId, speaker, startMs, text }) {
    const current = await this.room.base.view.get('@capy/segment-edits', {
      callId,
      speaker,
      startMs
    })
    const record = this.room.meetings._sign(
      { callId, speaker, startMs, text, at: nextAt(current) },
      'segmentEdit'
    )
    await this.room._append(Dispatch.encode('@capy/set-segment-edit', record))
  }

  async nameSpeaker({ callId, speaker, voice, name }) {
    const current = await this.room.base.view.get('@capy/speaker-names', { callId, speaker, voice })
    const record = this.room.meetings._sign(
      { callId, speaker, voice, name, at: nextAt(current) },
      'speakerName'
    )
    await this.room._append(Dispatch.encode('@capy/set-speaker-name', record))
  }

  async setGlossaryTerm({ term, deleted }) {
    const current = await this.room.base.view.get('@capy/glossary', { term })
    const record = this.room.meetings._sign({ term, deleted, at: nextAt(current) }, 'glossaryTerm')
    await this.room._append(Dispatch.encode('@capy/set-glossary-term', record))
  }

  async getGlossary() {
    const terms = await this.room.base.view.find('@capy/glossary', {}).toArray()
    return terms.filter((term) => !term.deleted)
  }

  async addVoices(segments) {
    const records = segments.map(({ voice, name, ...segment }) => {
      const record = { ...this.room.meetings._sign(segment, 'segment'), voice, name }
      record.voiceProof = this.room.identity.sign(signable.segmentVoice(this.room.hex, record))
      return Dispatch.encode('@capy/add-segment', record)
    })
    await this.room._append(records)
  }

  // a voice that is invalid or not signed by the line's own key is stored as a plain line
  async _voice(view, data) {
    const signed =
      !!data.voiceProof &&
      record.voice(data) &&
      (await this.room.messages._signedBy(
        view,
        { ...data, proof: data.voiceProof },
        signable.segmentVoice
      ))
    return signed
      ? { voice: data.voice, name: data.name, voiceProof: data.voiceProof }
      : { voice: 0, name: null, voiceProof: null }
  }

  async addSlide(slide) {
    await this.room._append(
      Dispatch.encode('@capy/add-slide', this.room.meetings._sign(slide, 'slide'))
    )
  }

  async getSlides(callId = null, { limit = MAX_READ_SEGMENTS } = {}) {
    const query = callId === null ? {} : { gte: { callId }, lte: { callId } }
    return await this.room.base.view.find('@capy/slides', { ...query, limit }).toArray()
  }

  async getSlidePictures(callId) {
    const query = { gte: { callId }, lte: { callId } }
    return await this.room.base.view.find('@capy/slide-pictures', query).toArray()
  }

  async countSlides(callId, key) {
    return await counted(this.room.base.view, 'slides/' + callId + '/' + b4a.toString(key, 'hex'))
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

  async setQuestion(question) {
    const record = this.room.meetings._sign(question, 'callQuestion')
    await this.room._append(Dispatch.encode('@capy/set-call-question', record))
  }

  async setQuestionMark(mark) {
    const record = this.room.meetings._sign(mark, 'questionMark')
    await this.room._append(Dispatch.encode('@capy/set-question-mark', record))
  }

  async setQuestionVote(vote) {
    const record = this.room.meetings._sign(vote, 'questionVote')
    await this.room._append(Dispatch.encode('@capy/set-question-vote', record))
  }

  // asked of this device's own view before it appends, so what it writes counts
  async _questionRefusal(view, data, from) {
    if ((await mutedIn(view, data.key)) || (await deviceMutedIn(view, from))) {
      return 'You’re muted in this room'
    }
    if (data.anon && !may.delete(await roleIn(view, data.key))) {
      return 'Only a host or a moderator writes an anonymous question'
    }
    const all = 'questions/' + data.callId
    const who = b4a.toString(data.key, 'hex')
    if ((await counted(view, all)) >= qa.PER_CALL) {
      return 'This call has all the questions it can keep'
    }
    // anonymous ones carry the relaying moderator's key, so only the call's cap holds them
    if (!data.anon && (await counted(view, all + '/' + who)) >= qa.PER_PERSON) {
      return 'You asked all the questions one person can in this call'
    }
    if ((await counted(view, 'person/questions/' + who)) >= PER_PERSON.questions) {
      return 'You have all the questions you can keep'
    }
    return null
  }

  async _purgeQuestions(view, target) {
    const theirs = []
    for await (const question of view.find('@capy/call-questions', {})) {
      if (!question.anon && b4a.equals(question.key, target)) theirs.push(question)
    }
    const gone = new Set()
    for (const { callId, id } of theirs) {
      gone.add(callId + '/' + id)
      await view.delete('@capy/call-questions', { callId, id })
      await view.delete('@capy/question-marks', { callId, id })
    }
    const votes = []
    for await (const vote of view.find('@capy/question-votes', {})) {
      if (b4a.equals(vote.key, target) || gone.has(vote.callId + '/' + vote.id)) votes.push(vote)
    }
    for (const { callId, id, key } of votes) {
      await view.delete('@capy/question-votes', { callId, id, key })
    }
    await bump(view, qa.CHANGES, 1)
  }

  async getQuestion(callId, id) {
    return await this.room.base.view.get('@capy/call-questions', { callId, id })
  }

  async getQuestionMark(callId, id) {
    return await this.room.base.view.get('@capy/question-marks', { callId, id })
  }

  async getQuestionVote(callId, id, key) {
    return await this.room.base.view.get('@capy/question-votes', { callId, id, key })
  }

  async getQuestions(callId = null) {
    const query = callId === null ? {} : { gte: { callId }, lte: { callId } }
    return await this.room.base.view.find('@capy/call-questions', query).toArray()
  }

  async getQuestionMarks(callId = null) {
    const query = callId === null ? {} : { gte: { callId }, lte: { callId } }
    return await this.room.base.view.find('@capy/question-marks', query).toArray()
  }

  async getQuestionVotes(callId = null) {
    const query = callId === null ? {} : { gte: { callId }, lte: { callId } }
    return await this.room.base.view.find('@capy/question-votes', query).toArray()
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
    const view = this.room.base.view
    const [segments, edits, names] = await Promise.all([
      view.find('@capy/segments', { ...query, limit }).toArray(),
      view.find('@capy/segment-edits', { ...query, limit }).toArray(),
      view.find('@capy/speaker-names', { ...query, limit }).toArray()
    ])
    return transcriptOf(heardOnce(segments), edits, names)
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
