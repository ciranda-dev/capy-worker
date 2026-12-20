const b4a = require('b4a')
const { isMessageId } = require('./actions')
const { may } = require('./roles')
const { record } = require('./checks')
const { COUNT } = require('./limits')
const votes = require('./votes')
const { isChoices } = require('@ciranda/ballots')
const { isCallId, isMeetingId } = require('./rules')
const { isTimeZone, zonedTime } = require('./schedule')
const { newCallId } = require('./account-call')
const { viewMeetingOf } = require('./account-view')

module.exports = class AccountBallots {
  constructor(account) {
    this.account = account
  }

  async addRoomPoll(roomId, poll) {
    const room = this._ballots(roomId)
    await this.account.roomOpen._posting(roomId)
    return await room.votes.addPoll(poll)
  }

  async voteRoomPoll(roomId, messageId, choices) {
    const { room, ballot } = await this._poll(roomId, messageId)
    await this.account.roomOpen._posting(roomId)
    await this._cast(room, votes.POLL + messageId, ballot, choices)
  }

  async closeRoomPoll(roomId, messageId) {
    const { room, message } = await this._poll(roomId, messageId)
    const author = room.messages.verifyMessage(message)
    await this._closing(room, votes.POLL + messageId, author)
    await room.votes.closeBallot(votes.POLL + messageId)
  }

  async getRoomPolls(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    const room = live.room
    if (room.secure || live.oldest === null) return {}
    const polls = {}
    const members = await room.votes.getMembersNow()
    for (const { ballot, id } of await room.votes.getRoomPolls(live.oldest)) {
      const message = await room.base.view.get('@capy/messages', { id })
      const view = await this._ballotView(room, ballot, votes.pollBallot(message.info.poll))
      view.mayClose = await this._mayClose(
        room,
        ballot,
        room.messages.verifyMessage(message),
        members
      )
      polls[id] = view
    }
    return polls
  }

  async proposeTimes(roomId, data) {
    const room = this._ballots(roomId)
    await this.account.roomOpen._posting(roomId)
    const proposal = votes.proposalOf(data)
    if (!isTimeZone(proposal.tz)) throw new Error('tz must be a time zone')
    const id = newCallId(Date.now())
    await room.votes.propose(id, proposal)
    const text = 'Proposed times for “' + proposal.title + '”'
    await room.messages.addMessage(text, { at: Date.now(), proposal: { id } })
    return id
  }

  async answerTimes(roomId, proposalId, answers) {
    const { room, ballot } = await this._proposal(roomId, proposalId)
    if (!Array.isArray(answers)) throw new Error('answers must be a list')
    const levels = answers.map((answer) => votes.ANSWERS.indexOf(answer))
    if (levels.includes(-1)) throw new Error('Each answer must be yes, if-needed or no')
    await this.account.roomOpen._posting(roomId)
    await this._cast(room, votes.TIME + proposalId, ballot, levels)
  }

  async answerFromCalendar(roomId, proposalId, calendars) {
    const { proposal } = await this._proposal(roomId, proposalId)
    const { tz, minutes, slots } = votes.proposalOf(proposal.data)
    const times = slots.map(({ date, time }) => {
      const start = zonedTime(date, time, tz)
      return [start, start + minutes * 60000]
    })
    const answers = await calendars.answers(times)
    await this.answerTimes(roomId, proposalId, answers)
    return answers
  }

  async pickTime(roomId, proposalId, slot) {
    const { room, proposal } = await this._proposal(roomId, proposalId)
    if (b4a.toString(proposal.key, 'hex') !== this.account.me) {
      throw new Error('Only the person who proposed these times can pick one')
    }
    await this.account.roomOpen._posting(roomId)
    const ballot = votes.TIME + proposalId
    if (await room.votes.getClose(ballot)) throw new Error('These times are closed')
    const { slots } = votes.proposalOf(proposal.data)
    if (!Number.isInteger(slot) || slot < 0 || slot >= slots.length) {
      throw new Error('slot must be one of the times proposed')
    }
    const meeting = viewMeetingOf(votes.meetingFor(proposal.data, slot))
    await room.votes.pickTime(proposalId, slot, meeting)
    await this.account.meetings._announce(room, proposalId, 'scheduled', meeting.title)
    return proposalId
  }

  async cancelProposal(roomId, proposalId) {
    const { room, proposal } = await this._proposal(roomId, proposalId)
    const ballot = votes.TIME + proposalId
    await this._closing(room, ballot, b4a.toString(proposal.key, 'hex'))
    await room.votes.closeBallot(ballot)
  }

  async getProposals(roomId) {
    const room = this.account.roomOpen._room(roomId)
    if (room.secure) return []
    const out = []
    const members = await room.votes.getMembersNow()
    for (const record of await room.votes.getProposals()) {
      const ballot = votes.TIME + record.id
      const organizer = b4a.toString(record.key, 'hex')
      const answers = await this._ballotView(room, ballot, votes.timeBallot(record.data))
      const pick = await room.votes.getPick(record.id)
      const open = answers.closed === null
      out.push({
        id: record.id,
        organizer,
        at: record.at,
        ...votes.proposalOf(record.data),
        answers,
        picked: pick ? pick.slot : null,
        mayPick: open && organizer === this.account.me && (await room.votes.mayVote(ballot)),
        mayCancel: await this._mayClose(room, ballot, organizer, members)
      })
    }
    return out
  }

  async approveMinutes(roomId, callId, digest) {
    if (!isCallId(callId)) throw new Error('callId must be a call id')
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new Error('digest must be the minutes’ digest')
    }
    const room = this._ballots(roomId)
    await this.account.roomOpen._posting(roomId)
    const minutes = await room.calls.getMinutes(callId)
    if (!minutes) throw new Error('This call has no shared minutes')
    if (b4a.toString(votes.minutesDigest(minutes), 'hex') !== digest) {
      throw new Error('The minutes changed. Read them again before you approve them')
    }
    const mine = (await room.votes.getApprovals(callId)).some(
      (record) =>
        b4a.equals(record.key, this.account.identity.key) &&
        b4a.equals(record.digest, b4a.from(digest, 'hex'))
    )
    if (mine) return
    await room.votes.approveMinutes(callId, b4a.from(digest, 'hex'))
  }

  async getApprovals(roomId) {
    const room = this.account.roomOpen._room(roomId)
    if (room.secure) return {}
    const members = await room.votes.getMembersNow()
    const out = {}
    for (const minutes of await room.calls.getAllMinutes()) {
      const records = await room.votes.getApprovals(minutes.callId)
      if (records.length === 0) continue
      const digest = b4a.toString(votes.minutesDigest(minutes), 'hex')
      out[minutes.callId] = votes.approvalsView(records, digest, members)
    }
    return out
  }

  _ballots(roomId) {
    const room = this.account.roomOpen._room(roomId)
    if (room.secure) throw new Error('A secure room has no polls, meetings or minutes')
    if (!this.account.identity) throw new Error('Voting needs an identity')
    return room
  }

  async _poll(roomId, messageId) {
    if (!isMessageId(messageId)) throw new Error('messageId must be a message id')
    const room = this._ballots(roomId)
    const message = await room.base.view.get('@capy/messages', { id: messageId })
    if (!message || message.deleted || !votes.pollInfoOf(message.info.poll)) {
      throw new Error('That poll isn’t here')
    }
    return { room, message, ballot: votes.pollBallot(message.info.poll) }
  }

  async _proposal(roomId, proposalId) {
    if (!isMeetingId(proposalId)) throw new Error('proposalId must be a proposal’s id')
    const room = this._ballots(roomId)
    const proposal = await room.votes.getProposal(proposalId)
    if (!proposal) throw new Error('Those times aren’t here')
    return { room, proposal, ballot: votes.timeBallot(proposal.data) }
  }

  async _cast(room, ballot, definition, choices) {
    if (!Array.isArray(choices)) throw new Error('choices must be a list')
    const sorted = definition.mode === 'scale' ? choices : [...choices].sort((a, b) => a - b)
    if (!isChoices(definition, sorted)) throw new Error('Those aren’t answers this takes')
    if (await room.votes.getClose(ballot)) throw new Error('This is closed')
    if (!(await room.votes.mayVote(ballot))) {
      throw new Error('Only people who were in the room when it was posted can vote')
    }
    const mine = (await room.votes.getVotes(ballot)).filter((v) =>
      b4a.equals(v.key, this.account.identity.key)
    )
    if (mine.length >= COUNT.votesPerBallot) throw new Error('You can’t change this vote again')
    await room.votes.vote(ballot, sorted)
  }

  async _closing(room, ballot, owner) {
    if (await room.votes.getClose(ballot)) throw new Error('This is closed')
    if (!(await this._mayClose(room, ballot, owner))) {
      throw new Error('Only its author, the room’s owner or an admin can close it')
    }
  }

  async _mayClose(room, ballot, owner, members = null) {
    if (!this.account.identity || (await room.votes.getClose(ballot))) return false
    if (!(members || (await room.votes.getMembersNow())).includes(this.account.me)) return false
    return owner === this.account.me || may.run(await room.people.roleOf(this.account.identity.key))
  }

  async _ballotView(room, ballot, definition) {
    const close = await room.votes.getClose(ballot)
    return votes.ballotView(definition, {
      votes: await room.votes.getVotes(ballot),
      close,
      eligible: await room.votes.getVoters(ballot),
      me: this.account.me,
      roomKey: room.hex
    })
  }
}
