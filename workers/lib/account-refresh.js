const b4a = require('b4a')
const { askLocked, holds, toView } = require('./account-view')
const { noop } = require('./account-store')
const { waitingOf } = require('./decisions')
const { counted } = require('./room-view')
const qa = require('./qa')

const LATEST = 500
const VIEW_SENT = [
  'members',
  'asksSent',
  'recordingRuleSent',
  'reportsSent',
  'receipts',
  'delivered',
  'pins',
  'reactions',
  'callsSent',
  'meetingsSent',
  'agendaSent',
  'tasksSent',
  'checkinsSent',
  'decisionsSent',
  'questionsSent',
  'reviewsSent',
  'filesSent',
  'transcriptSent',
  'glossarySent'
]

module.exports = class AccountRefresh {
  constructor(account) {
    this.account = account
  }

  // a fast-forwarded base skips older blocks, so core lengths say nothing about what's missing
  syncStatus() {
    let applied = 0
    for (const live of this.account._live.values()) applied += live.room.base.length
    let opening = 0
    for (const [id, room] of this.account.rooms) {
      const waits = room.awaitingWriter || this.account._stalled.has(id)
      if (this.account._here.has(id) && !this.account.roomList._open(id) && !waits) {
        opening++
      }
    }
    const holders = this.account.mirror
      ? this.account.mirror.status().filter((peer) => peer.connected).length
      : 0
    return { connections: this.account.swarm.connections.size, holders, opening, applied }
  }

  // stop the blob server so nothing keeps the worker's loop from going idle
  async suspend() {
    await this.account.blobServer.suspend()
  }

  async resume() {
    const port = this.account.blobServer.port
    await this.account.blobServer.resume()
    return this.account.blobServer.port !== port
  }

  resend() {
    this.account.readState._statusChanged()
    if (this.account._deviceLink) this.account.emit('device-link', this.account._deviceLink.view())
    if (this.account._watchLink) this.account.emit('watch-link', this.account._watchLink.view())
    this.account._pinResetsSent = null
    this.account.links._syncPinResets().catch(noop)
    for (const [id, live] of this.account._live) {
      live.sent.clear()
      for (const name of VIEW_SENT) live[name] = null
      live.presence.joinAsks.cancelAsk()
      live.boards.clear()
      live.notes.clear()
      this.account.emit('peers', id, live.presence.peers)
      live.push()
    }
  }

  async _refresh(id, live) {
    if (this.account.closing || live.erasing || live.leaving) return
    if (await live.room.space.leftHere()) {
      this.account.roomList._leftThere(id).catch(noop)
      return
    }
    await this.account.callState._refreshRoles(live)
    await this.account.roomList._syncName(id, live)
    await this.account.roomSettings._syncPhoto(live)
    await this.account.roomSettings._syncAskToJoin(id, live)
    this.account.roomSettings._emitAsks(id, live)
    await this.account.roomSettings._emitRecordingRule(id, live)
    if (!live.room.secure && this.account.knownPeers.rooms.has(id)) {
      const gone = await live.room.people.getDepartures()
      this.account.knownPeers.keepOnly(id, (who) => !gone.has(who))
    }
    const revoked = await live.room.members.getRevoked()
    if (revokedKey(revoked) !== revokedKey(live.revoked)) {
      live.revoked = revoked
      live.presence.setRevoked(revoked)
    }
    const banned = live.room.secure ? live.banned : await live.room.people.getBanned()
    if (!sameSet(banned, live.banned)) {
      const mine = banned.has(this.account.me) !== live.banned.has(this.account.me)
      live.banned = banned
      live.presence.setBlocked(this.account.contactBook._blockedIn(live))
      live.presence.setBanned(this.account.contactBook._bannedIn(live))
      this.account.callState._keepKnown(id, live)
      if (mine) {
        this.account.emit('update')
        if (!banned.has(this.account.me)) {
          this.account.roomOpen._askAgain(live.room)
          live.asking.reset()
        }
      }
    }
    const admitted = live.room.secure
      ? await live.room.members.getMemberKeys()
      : await live.room.members.getAdmitted()
    if (live.presence.admitted === null || !sameSet(admitted, live.presence.admitted)) {
      live.presence.budgets.setAdmitted(admitted)
    }
    const muted = await live.room.people.getMuted()
    if (!sameSet(muted, live.muted)) {
      const mine = muted.has(this.account.me) !== live.muted.has(this.account.me)
      live.muted = muted
      if (mine) this.account.emit('update')
    }
    if (live.room.secure) {
      const erase = await this.account.callState._refreshSecure(id, live)
      if (erase) {
        this.account.roomSettings._erase(id, erase).catch(noop)
        return
      }
    }
    const latest = await live.room.messages.getMessages({ limit: LATEST })
    askLocked(live.room, latest)
    if (latest.length > 0) holds(live, latest[0].id)
    const blocked = this.account.contactBook._blocked()
    const fresh = []
    for (const message of latest) {
      if (live.sent.has(message.id) || live.hidden.has(message.id)) continue
      if (blocked.has(toView(message, live.room, this.account.me).from)) {
        live.hidden.add(message.id)
        continue
      }
      live.sent.add(message.id)
      fresh.push(message)
    }
    if (fresh.length > 0) {
      this.account.emit('messages', id, await this.account.messages._views(live.room, fresh))
    }
    this.account.readState._noteDelivered(live, latest)
    const members = await this.account.members.getMembers(id)
    if (changed(live, 'members', members)) this.account.emit('members', id, members)
    const reports = await this.account.members.getReports(id)
    if (changed(live, 'reportsSent', reports)) this.account.emit('reports', id, reports)
    const receipts = await this.account.messages.getReceipts(id)
    if (changed(live, 'receipts', receipts)) this.account.emit('receipts', id, receipts)
    const delivered = await this.account.messages.getDelivered(id)
    if (changed(live, 'delivered', delivered)) this.account.emit('delivered', id, delivered)
    const pins = await this.account.messages.getPins(id)
    if (changed(live, 'pins', pins)) this.account.emit('pins', id, pins)
    const reactions = await this.account.messages.getReactions(id)
    if (changed(live, 'reactions', reactions)) this.account.emit('reactions', id, reactions)
    if (!live.room.secure) await this.account.calls._writeDue(id, live)
    const calls = await this.account.history.getCalls(id)
    if (changed(live, 'callsSent', calls)) this.account.emit('calls', id, calls)
    const meetings = await this.account.meetings.getMeetings(id)
    if (changed(live, 'meetingsSent', meetings)) this.account.emit('meetings', id, meetings)
    if (live.call) {
      const agenda = await this.account.meetings.getAgenda(id, live.call.id)
      if (changed(live, 'agendaSent', agenda)) this.account.emit('agenda', id, agenda)
    }
    if (live.call && !live.room.secure) {
      const polls = await this.account.callTools.getPolls(id, live.call.id)
      if (changed(live, 'pollsSent', polls)) this.account.emit('polls', id, live.call.id, polls)
    }
    const tasks = await this.account.tasks.getTasks(id)
    if (changed(live, 'tasksSent', tasks)) this.account.emit('tasks', id, tasks)
    if (!live.room.secure) {
      const polls = await this.account.ballots.getRoomPolls(id)
      if (changed(live, 'roomPollsSent', polls)) this.account.emit('room-polls', id, polls)
      const proposals = await this.account.ballots.getProposals(id)
      if (changed(live, 'proposalsSent', proposals)) this.account.emit('proposals', id, proposals)
      const approvals = await this.account.ballots.getApprovals(id)
      if (changed(live, 'approvalsSent', approvals)) this.account.emit('approvals', id, approvals)
    }
    if (!live.room.secure) {
      const view = live.room.base.view
      if (changed(live, 'transcriptSent', await counted(view, 'transcript'))) {
        this.account.emit('transcript-changed', id)
      }
      if (changed(live, 'glossarySent', await counted(view, 'glossary-changes'))) {
        this.account.emit('glossary', id, await this.account.tasks.getGlossary(id))
      }
    }
    const checkins = await this.account.checkins.getCheckins(id)
    if (changed(live, 'checkinsSent', checkins)) this.account.emit('checkins', id, checkins)
    const records = await live.room.calls.getDecisions()
    const reviews = await live.room.calls.getDecisionReviews()
    const dissents = await live.room.calls.getDissents()
    const hex = (key) => b4a.toString(key, 'hex')
    const decisions = [
      records.map(({ id, at }) => [id, at]),
      // anyone writes these, at a time a tie or MAX_AT may share, so all they say counts
      reviews.map(({ callId, id, at, due, verdict, replacedBy, key }) => [
        callId,
        id,
        at,
        due,
        verdict,
        replacedBy,
        hex(key)
      ]),
      dissents.map((one) => [one.callId, one.id, hex(one.key), one.at, one.reason])
    ]
    if (changed(live, 'decisionsSent', decisions)) this.account.emit('decisions-changed', id)
    const questions = [
      await counted(live.room.base.view, qa.CHANGES),
      !!this.account.identity && (await this.account.qa._moderates(live.room))
    ]
    if (changed(live, 'questionsSent', questions)) this.account.emit('questions-changed', id)
    const waiting = waitingOf(records, reviews)
    if (changed(live, 'reviewsSent', waiting)) this.account.emit('decision-reviews', id, waiting)
    if (!live.room.secure) {
      const files = (await live.room.files.getFileItems()).map(({ id, at }) => [id, at])
      files.push((await live.room.files.getFileVersions()).length)
      if (changed(live, 'filesSent', files)) this.account.emit('room-files-changed', id)
    }
    for (const [boardId, last] of live.boards) {
      const elements = await this.account.boards.getCanvas(id, boardId)
      const lock = await this.account.boards.getCanvasLock(id, boardId)
      const json = JSON.stringify([elements, lock])
      if (json === last) continue
      live.boards.set(boardId, json)
      this.account.emit('canvas', id, boardId, elements, lock)
    }
    for (const [callId, last] of live.notes) {
      const blocks = await this.account.boards.getNote(id, callId)
      const json = JSON.stringify(blocks)
      if (json === last) continue
      live.notes.set(callId, json)
      this.account.emit('note', id, callId, blocks)
    }
    for (const [clipId, last] of live.clips) {
      const clip = await this.account.transfers._clipOf(live.room, clipId)
      const json = JSON.stringify(clip)
      if (clip.done) live.clips.delete(clipId)
      else live.clips.set(clipId, json)
      if (json !== last) this.account.emit('clip', id, clipId, clip)
    }
  }
}

function revokedKey(revoked) {
  const entries = [...revoked].map(([key, lineages]) => [
    key,
    lineages.map((l) => b4a.toString(l, 'hex'))
  ])
  return JSON.stringify(entries.sort())
}

function sameSet(a, b) {
  return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())
}

function changed(live, name, value) {
  const json = JSON.stringify(value)
  if (live[name] === json) return false
  live[name] = json
  return true
}
