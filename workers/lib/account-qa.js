const b4a = require('b4a')
const logged = require('./logged')
const qa = require('./qa')
const { isCallId } = require('./rules')
const { nextAt } = require('./checks')
const { may } = require('./roles')

const NO_RELAY = 'Anonymous questions need a host or a moderator in the call'
const RELAY_WAIT = 20000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

module.exports = class AccountQa {
  constructor(account) {
    this.account = account
  }

  async ask(roomId, { callId, text, anon = false } = {}) {
    const room = this._qa(roomId)
    await this.account.roomOpen._posting(roomId)
    if (typeof anon !== 'boolean') throw new Error('anon must be true or false')
    const live = this.account.roomOpen._liveOf(roomId)
    const call = live.call
    const during = !!call && (callId === undefined || callId === call.id)
    const id = during ? call.id : callId
    if (!isCallId(id)) throw new Error('Join the call first')
    if (!during && !(await this.account.comments._knows(roomId, id))) {
      throw new Error('Not a call of this room')
    }
    if (anon && !during) throw new Error('Ask anonymously during the call')
    const question = {
      callId: id,
      id: qa.newQuestionId(),
      momentMs: during ? this.account.tasks._momentOf(call) : 0,
      text: qa.textOf(text),
      anon
    }
    if (anon) live.asked.add(question.id)
    if (anon && !(await this._moderates(room))) {
      const relay = {
        callId: id,
        id: question.id,
        text: question.text,
        momentMs: question.momentMs
      }
      await this._relay(room, live, relay)
      return question.id
    }
    const why = await room.calls._questionRefusal(
      room.base.view,
      { ...question, key: this.account.identity.key },
      room.base.local.key
    )
    if (why !== null) throw new Error(why)
    await room.calls.setQuestion(question)
    return question.id
  }

  // a moderator in the call writes it under their own key; it counts as asked once the room holds it
  async _relay(room, live, relay) {
    let sent = false
    const until = Date.now() + RELAY_WAIT
    for (const key of await this._moderatorsIn(room, live)) {
      if (Date.now() >= until) break
      if (live.presence.messages.sendQuestionTo(key, relay) === 0) continue
      sent = true
      const next = Math.min(until, Date.now() + RELAY_WAIT / 2)
      while (Date.now() < next && live.call?.id === relay.callId) {
        if (await room.calls.getQuestion(relay.callId, relay.id)) return
        await sleep(250)
      }
    }
    if (sent) throw new Error('Nobody in the call took the question yet. It may still show up')
    live.asked.delete(relay.id)
    throw new Error(NO_RELAY)
  }

  async vote(roomId, { callId, id, up } = {}) {
    if (typeof up !== 'boolean') throw new Error('up must be true or false')
    const room = this._qa(roomId)
    if (up) await this.account.roomOpen._posting(roomId)
    await this._question(room, callId, id)
    const current = await room.calls.getQuestionVote(callId, id, this.account.identity.key)
    if ((current?.up ?? false) === up) return
    await room.calls.setQuestionVote({ callId, id, up, at: nextAt(current) })
  }

  async mark(roomId, { callId, id, answered, hidden, pinned } = {}) {
    const room = this._qa(roomId)
    await this.account.roomOpen._posting(roomId)
    const question = await this._question(room, callId, id)
    const current = await room.calls.getQuestionMark(callId, id)
    const was = current || qa.UNMARKED
    const asked = { answered, hidden, pinned }
    const mark = {
      answered: was.answered,
      answeredMs: was.answeredMs,
      hidden: was.hidden,
      pinned: was.pinned
    }
    for (const [name, value] of Object.entries(asked)) {
      if (value === undefined) continue
      if (typeof value !== 'boolean') throw new Error(name + ' must be true or false')
      mark[name] = value
    }
    if (mark.answered !== was.answered) {
      const call = this.account.roomOpen._liveOf(roomId).call
      const live = mark.answered && call?.id === callId
      mark.answeredMs = live ? Math.max(1, this.account.tasks._momentOf(call)) : 0
    }
    const own = !question.anon && b4a.equals(question.key, this.account.identity.key)
    if (!(await this._moderates(room)) && !(own && qa.withdraws(was, mark))) {
      throw new Error('Only the host or a moderator can do that')
    }
    await room.calls.setQuestionMark({ callId, id, ...mark, at: nextAt(current) })
  }

  async getQuestions(roomId, callId) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    const room = this.account.roomOpen._room(roomId)
    if (room.secure) return { callId, questions: [], moderates: false, anonymous: false }
    const live = this.account.roomOpen._liveOf(roomId)
    const moderates = !!this.account.identity && (await this._moderates(room))
    const questions = qa.questionsView(
      await room.calls.getQuestions(callId),
      await room.calls.getQuestionMarks(callId),
      await room.calls.getQuestionVotes(callId),
      {
        me: this.account.me,
        moderates,
        asked: live.asked,
        blocked: this.account.contactBook._blocked()
      }
    )
    const during = live.call?.id === callId
    const anonymous = during && (moderates || (await this._moderatorsIn(room, live)).length > 0)
    return { callId, questions, moderates, anonymous }
  }

  _relayed(live, from, relay) {
    this._write(live, from, relay).catch(logged('anonymous question'))
  }

  async _write(live, from, relay) {
    const { call, room } = live
    if (!call || room.secure || relay.callId !== call.id || !this.account.identity) return
    if (await room.calls.getQuestion(call.id, relay.id)) return
    if (!(await this._moderates(room))) throw new Error('only a host or a moderator relays')
    if (live.banned.has(from) || (await room.people.isMuted(b4a.from(from, 'hex')))) {
      throw new Error('refused from a muted or removed person')
    }
    const sent = call.relayed.get(from) || 0
    if (sent >= qa.PER_PERSON) throw new Error('refused past the questions one person may ask')
    const momentMs = Math.min(relay.momentMs, this.account.tasks._momentOf(call))
    const question = { ...relay, momentMs, anon: true }
    const why = await room.calls._questionRefusal(
      room.base.view,
      { ...question, key: this.account.identity.key },
      room.base.local.key
    )
    if (why !== null) throw new Error(why)
    await room.calls.setQuestion(question)
    call.relayed.set(from, sent + 1)
  }

  async _moderatorsIn(room, live) {
    const keys = []
    for (const key of [...live.presence.call.keys()].sort()) {
      if (may.delete(await room.people.roleOf(b4a.from(key, 'hex')))) keys.push(key)
    }
    return keys
  }

  async _moderates(room) {
    return may.delete(await room.people.roleOf(this.account.identity.key))
  }

  async _question(room, callId, id) {
    const question =
      isCallId(callId) && qa.isQuestionId(id) ? await room.calls.getQuestion(callId, id) : null
    if (!question) throw new Error('That question isn’t here')
    return question
  }

  _qa(roomId) {
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Questions need an identity')
    return room
  }
}
