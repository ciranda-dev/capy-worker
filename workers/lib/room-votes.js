const { readRow } = require('./rows')
const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const { record, nextAt } = require('./checks')
const votes = require('./votes')
const ballots = require('@ciranda/ballots')
const { isSecure, counted, another } = require('./room-view')

module.exports = class RoomVotes {
  constructor(room) {
    this.room = room
  }

  _addVoteRoutes() {
    this.room.router.add('@capy/set-vote', (data, context) => {
      return votes.applyVote(data, context, this._ballotHost())
    })
    this.room.router.add('@capy/close-ballot', (data, context) => {
      return votes.applyClose(data, context, this._ballotHost())
    })
    this.room.router.add('@capy/set-proposal', (data, context) => {
      return votes.applyProposal(data, context, this._ballotHost())
    })
    this.room.router.add('@capy/pick-time', (data, context) => {
      return votes.applyPick(data, context, this._ballotHost())
    })
    this.room.router.add('@capy/approve-minutes', (data, context) => {
      return votes.applyApproval(data, context, this._ballotHost())
    })
  }

  _ballotHost() {
    const authorOf = (message) => this.room.messages._signerOf(message)
    return { roomKey: this.room.hex, baseKey: this.room.base.key, authorOf }
  }

  async _pollTakes(view, data) {
    if ((await isSecure(view)) || !votes.isPollMessage(data)) return false
    const signer = this.room.messages.verifyMessage(data)
    return signer !== null && (await another(view, 'roomPolls', b4a.from(signer, 'hex')))
  }

  async addPoll(poll) {
    if (this.room.secure) throw new Error('A secure room has no polls')
    const { question, options, multiple, closesAt } = votes.newPollOf(poll)
    const box = votes.pollBox({ question, options })
    const info = { at: Date.now(), poll: { options: options.length, multiple, closesAt } }
    return await this.room.messages.addMessage(box.text, info, { sealed: { poll: box.poll } })
  }

  async vote(ballot, choices) {
    const found = await votes.ballotIn(this.room.base.view, ballot, this._ballotHost())
    const versions = votes.versionsOf(await this.getVotes(ballot), this.room.hex)
    const n = found && ballots.nextN(found.ballot, versions, this.room.me)
    // gone, or past maxVersions: apply refuses such a vote
    if (!n) return
    const record = this.room.meetings._sign({ ballot, choices, n, at: Date.now() }, 'vote')
    await this.room._append(Dispatch.encode('@capy/set-vote', record))
  }

  async countedNow(ballot) {
    const view = this.room.base.view
    const versions = votes.versionsOf(await this.getVotes(ballot), this.room.hex)
    const admitted = await votes.admittedIn(view)
    const voters = new Set()
    for (const { voter } of versions) {
      if (await votes.votesOn(view, ballot, voter, admitted)) voters.add(voter)
    }
    const found = await votes.ballotIn(view, ballot, this._ballotHost())
    if (!found) return []
    const cut = ballots.cutOf(
      found.ballot,
      versions.filter((vote) => voters.has(vote.voter))
    )
    // a close lists [voter, n]: older Capys refuse an entry with a tie
    return cut.map(([voter, n]) => [voter, n])
  }

  async closeBallot(ballot) {
    const counted = await this.countedNow(ballot)
    const record = this.room.meetings._sign({ ballot, counted, at: Date.now() }, 'ballotClose')
    await this.room._append(Dispatch.encode('@capy/close-ballot', record))
  }

  async propose(id, data) {
    const record = this.room.meetings._sign({ id, at: Date.now(), data }, 'proposal')
    await this.room._append(Dispatch.encode('@capy/set-proposal', record))
  }

  async pickTime(id, slot, meeting) {
    const made = this.room.meetings._sign(
      { id, at: nextAt(await this.room.meetings.getMeeting(id)), data: meeting },
      'meeting'
    )
    const counted = await this.countedNow(votes.TIME + id)
    const pick = this.room.meetings._sign({ id, slot, counted, at: Date.now() }, 'pick')
    await this.room._append([
      Dispatch.encode('@capy/set-meeting', made),
      Dispatch.encode('@capy/pick-time', pick)
    ])
  }

  async approveMinutes(callId, digest) {
    const record = this.room.meetings._sign({ callId, digest, at: Date.now() }, 'approval')
    await this.room._append(Dispatch.encode('@capy/approve-minutes', record))
  }

  async getVotes(ballot) {
    const query = { gte: { ballot }, lte: { ballot } }
    return await this.room.base.view.find('@capy/votes', query).toArray()
  }

  async getClose(ballot) {
    return await readRow(this.room.base.view, '@capy/ballot-closes', { ballot })
  }

  async getProposals() {
    return await this.room.base.view.find('@capy/proposals', {}).toArray()
  }

  async getProposal(id) {
    return await this.room.base.view.get('@capy/proposals', { id })
  }

  async getPick(id) {
    return await this.room.base.view.get('@capy/picks', { id })
  }

  async getApprovals(callId) {
    const query = { gte: { callId }, lte: { callId } }
    return await this.room.base.view.find('@capy/approvals', query).toArray()
  }

  async getRoomPolls(since = '') {
    const query = { gte: { name: votes.POLL + since }, lt: { name: 'poll0' } }
    const polls = await this.room.base.view.find('@capy/room-polls', query).toArray()
    return polls.map(({ name, count }) => ({ ballot: name, id: name.slice(5), closesAt: count }))
  }

  async getVoters(ballot) {
    const view = this.room.base.view
    const admitted = await votes.admittedIn(view)
    const out = []
    for (const id of admitted.keys()) {
      if (await votes.votesOn(view, ballot, id, admitted)) out.push(id)
    }
    return out.sort()
  }

  async mayVote(ballot) {
    return !!this.room.identity && (await votes.votesOn(this.room.base.view, ballot, this.room.me))
  }

  async getMembersNow() {
    const view = this.room.base.view
    const admitted = await votes.admittedIn(view)
    const out = []
    for (const [id, key] of admitted) {
      if (await votes.eligibleIn(view, key, admitted)) out.push(id)
    }
    return out.sort()
  }
}
