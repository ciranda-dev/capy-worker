// Account's methods that resend and refresh what the window shows
const b4a = require('b4a')
const { askLocked, holds, toView } = require('./account-view')
const { noop } = require('./account-store')

const LATEST = 500 // messages sent to the view when a room opens, and checked on every update
// What a room's view was last sent, kept to send only what changed (_refresh)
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
  'filesSent'
]

module.exports = class AccountRefresh {
  constructor(account) {
    this.account = account
  }

  // Where this device stands with its rooms, for a phone's "Catching up" after it opens or
  // comes back (capy-mobile's store/sync.ts), all of it counted, never guessed: `connections`, the
  // devices this device has a connection to now; `holders`, the blind peers keeping your rooms it
  // replicates with now (blind.js); `opening`, the rooms it holds that aren't open here yet (and
  // don't wait for a member); `applied`, how far the open rooms' Autobases are (each base's
  // length, which grows with every block applied), so the view sees what came and when it stops.
  // Not what is missing: a base that fast-forwarded never downloads its writers' older blocks, so
  // their cores' length past what is here says nothing about what is still to come
  syncStatus() {
    let applied = 0
    for (const live of this.account._live.values()) applied += live.room.base.length
    let opening = 0
    for (const [id, room] of this.account.rooms) {
      if (this.account._here.has(id) && !this.account._live.has(id) && !room.awaitingWriter) {
        opening++
      }
    }
    const holders = this.account.mirror
      ? this.account.mirror.status().filter((peer) => peer.connected).length
      : 0
    return { connections: this.account.swarm.connections.size, holders, opening, applied }
  }

  // A phone's app left the screen (main.js): the blob server stops listening and lets its
  // requests go (hypercore-blob-server's suspend), so nothing of the account keeps the worker's
  // loop from going idle. resume() listens again, and resolves with whether its port changed (it
  // takes another one when the old one isn't free): the view's links then name the new one
  async suspend() {
    await this.account.blobServer.suspend()
  }

  async resume() {
    const port = this.account.blobServer.port
    await this.account.blobServer.resume()
    return this.account.blobServer.port !== port
  }

  // A window that opens while the worker runs (macOS keeps the app when its window closes, or
  // View → Reload) holds nothing yet: every room's view goes to it again, as at the start, with
  // who's online. The canvases it watches it asks for again; and your status
  resend() {
    this.account.readState._statusChanged()
    // The device link this device shows, and your other devices' PIN resets
    if (this.account._deviceLink) this.account.emit('device-link', this.account._deviceLink.view())
    if (this.account._watchLink) this.account.emit('watch-link', this.account._watchLink.view())
    this.account._pinResetsSent = null
    this.account.links._syncPinResets().catch(noop)
    for (const [id, live] of this.account._live) {
      live.sent.clear()
      for (const name of VIEW_SENT) live[name] = null
      live.presence.joinAsks.cancelAsk() // a new window holds no lobby, so nobody waits in it
      live.boards.clear()
      live.notes.clear()
      this.account.emit('peers', id, live.presence.peers)
      live.push()
    }
  }

  // What the view is shown of a room: new messages, then members, receipts and pins when
  // they changed
  async _refresh(id, live) {
    if (this.account.closing || live.erasing || live.leaving) return
    // This identity left the room on another device of it: it goes from this one too (not
    // awaited: the forgetting waits for this refresh)
    if (await live.room.space.leftHere()) {
      this.account.roomList._leftThere(id).catch(noop)
      return
    }
    await this.account.callState._refreshRoles(live)
    await this.account.roomList._syncName(id, live) // renamed by its owner or an admin
    await this.account.roomSettings._syncPhoto(live) // its picture changed by its owner or an admin
    await this.account.roomSettings._syncAskToJoin(id, live) // and its Ask to join, its asks after the roles
    this.account.roomSettings._emitAsks(id, live)
    await this.account.roomSettings._emitRecordingRule(id, live)
    // The devices of people who left the room aren't kept connected any more (peers.js)
    if (!live.room.secure && this.account.knownPeers.rooms.has(id)) {
      const gone = await live.room.people.getDepartures()
      this.account.knownPeers.keepOnly(id, (who) => !gone.has(who))
    }
    // A lineage revoked in the room proves nobody in its presence from now on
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
      live.presence.setBanned(this.account.contactBook._bannedIn(live)) // nothing new reaches them
      this.account.callState._keepKnown(id, live) // nor are their devices kept connected
      if (mine) {
        this.account.emit('update') // the list says the room's owner removed you, or let you back in
        // Let back in, this device asks the members to take its writer again, and for
        // the keys of what was said meanwhile, which nobody sent it
        if (!banned.has(this.account.me)) {
          this.account.roomOpen._askAgain(live.room)
          live.asking.reset() // in rounds, from the first try (keyrounds.js)
        }
      }
    }
    // Identities the room never admitted share one pool of presence budgets; a secure
    // room admits its members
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
      if (mine) this.account.emit('update') // the list says you're muted there, or not anymore
    }
    if (live.room.secure) {
      const erase = await this.account.callState._refreshSecure(id, live)
      if (erase) {
        this.account.roomSettings._erase(id, erase).catch(noop) // not awaited: the erase waits for this refresh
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
      // From someone you blocked: kept back, until you unblock them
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
    // The reports for the room's owner and admins (none for anyone else)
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
    // The room's polls the view holds, its find-a-time proposals and the approvals of its
    // calls' minutes, each when it changed
    if (!live.room.secure) {
      const polls = await this.account.ballots.getRoomPolls(id)
      if (changed(live, 'roomPollsSent', polls)) this.account.emit('room-polls', id, polls)
      const proposals = await this.account.ballots.getProposals(id)
      if (changed(live, 'proposalsSent', proposals)) this.account.emit('proposals', id, proposals)
      const approvals = await this.account.ballots.getApprovals(id)
      if (changed(live, 'approvalsSent', approvals)) this.account.emit('approvals', id, approvals)
    }
    const checkins = await this.account.checkins.getCheckins(id)
    if (changed(live, 'checkinsSent', checkins)) this.account.emit('checkins', id, checkins)
    // The decisions log asks for the room's decisions again when they changed
    const decisions = (await live.room.calls.getDecisions()).map(({ id, at }) => [id, at])
    if (changed(live, 'decisionsSent', decisions)) this.account.emit('decisions-changed', id)
    // The Files panel asks for the tree again when it changed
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
      // once it ended, nothing more will come
      if (clip.done) live.clips.delete(clipId)
      else live.clips.set(clipId, json)
      if (json !== last) this.account.emit('clip', id, clipId, clip)
    }
  }
}

// What a room's revoked lineages are, as one string to compare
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

// Remembers what the view was last sent under `name`, and says whether `value` differs
function changed(live, name, value) {
  const json = JSON.stringify(value)
  if (live[name] === json) return false
  live[name] = json
  return true
}
