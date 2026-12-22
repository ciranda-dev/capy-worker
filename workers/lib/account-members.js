const b4a = require('b4a')
const { isMessageId } = require('./actions')
const { ROLES, may, grantable, runs } = require('./roles')
const { TEXT, shownName, lengthOf } = require('./limits')
const { REASONS } = require('./reports')
const { photoUrl, isKeyHex } = require('./trust')
const { safetyCode } = require('./secure')
const { toView } = require('./account-view')
const { isLineInfo } = require('./room-view')

const REPORT_TEXT = 280

module.exports = class AccountMembers {
  constructor(account) {
    this.account = account
  }

  async getMembers(roomId) {
    const room = this.account.roomOpen._room(roomId)
    const online = this.account._live.get(roomId).presence.online
    const presences = this.account._live.get(roomId).presence.statuses
    const profiles = await room.getProfiles()
    const owner = await room.getOwner()
    const roles = room.secure ? new Map() : await room.people.getRoles()
    const roleOf = (key) => (key === owner ? 'owner' : roles.get(key) || 'member')
    const mine = this.account.me ? roleOf(this.account.me) : 'member'
    const space = this.account._spaces.get(roomId)
    const banned = room.secure
      ? this.account._live.get(roomId).banned
      : await room.people.getBanned()
    const muted = await room.people.getMuted()
    const departed = await room.people.getDepartures()
    return profiles.map((profile) => {
      const key = b4a.toString(profile.key, 'hex')
      const me = key === this.account.me
      const said = presences.get(key)
      const member = {
        key,
        tag: key.slice(0, 4),
        name: profile.name,
        look: profile.look,
        status: profile.status,
        clears: profile.clears,
        meeting: me
          ? !room.secure && this.account.inMeeting && this.account.showsOnline
          : !!said?.meeting,
        online: me ? this.account._live.get(roomId).presence.shown : online.has(key),
        presence: me ? this.account.statusNow : said?.status || null,
        me,
        owner: key === owner,
        role: roleOf(key) === 'member' ? null : roleOf(key),
        photo: photoUrl(profile.photo),
        muted: muted.has(key),
        left: departed.has(key)
      }
      if (this.account.me && !me) {
        const contact = this.account.contacts.get(key)
        member.safety = safetyCode(this.account.me, key)
        member.verified = !!contact?.verified || !!space?.verified.has(key)
        member.blocked = !!contact?.blocked
        member.banned = banned.has(key)
        member.grants = room.secure || member.banned ? [] : grantable(mine, roleOf(key))
        member.runs = runs(mine, roleOf(key))
      }
      return member
    })
  }

  async setRole(roomId, key, role) {
    if (!isKeyHex(key)) throw new Error('key must be an identity key')
    if (role === null) role = 'member'
    if (!ROLES.includes(role)) throw new Error('role must be admin, moderator or member')
    const live = this.account.roomOpen._liveOf(roomId)
    const room = live.room
    if (room.secure) throw new Error('A secure room has only its owner')
    if (!this.account.identity) throw new Error('Roles need an identity')
    if (key === this.account.me) throw new Error('You can’t change your own role')
    const target = b4a.from(key, 'hex')
    if (!(await room.people.getProfile(target))) throw new Error('They aren’t in this room')
    if (!(await room.people.mayGrant(target, role))) {
      const admins = role === 'admin' || (await room.people.roleOf(target)) === 'admin'
      throw new Error(
        admins
          ? 'Only the room’s owner can make someone an admin or take it back'
          : 'Only the room’s owner or an admin can change roles'
      )
    }
    await room.people.setRole(target, role)
    live.push()
  }

  async setBanned(roomId, key, banned) {
    const { live, target } = await this._moderating(roomId, key, banned, 'banned')
    if ((await live.room.people.getBanned()).has(key) === banned) return
    await live.room.people.setBan(
      target,
      banned,
      banned ? await live.room.people.writersOf(target) : []
    )
    live.push()
  }

  async setMuted(roomId, key, muted) {
    const { live, target } = await this._moderating(roomId, key, muted, 'muted')
    if ((await live.room.people.getMuted()).has(key) === muted) return
    await live.room.people.setMute(target, muted)
    live.push()
  }

  async _moderating(roomId, key, on, name) {
    if (!isKeyHex(key)) throw new Error('key must be an identity key')
    if (typeof on !== 'boolean') throw new Error(`${name} must be true or false`)
    const live = this.account.roomOpen._liveOf(roomId)
    const room = live.room
    if (room.secure) throw new Error('A secure room has only its owner')
    if (!this.account.identity) throw new Error('Moderating needs an identity')
    if (key === this.account.me) throw new Error('That’s you: leave the room instead')
    const target = b4a.from(key, 'hex')
    if (!(await room.people.getProfile(target))) throw new Error('They aren’t in this room')
    if (!(await room.people.mayBan(target))) {
      throw new Error(
        may.run(await room.people.roleOf(this.account.identity.key))
          ? 'Only the room’s owner can do that to an admin'
          : "Only the room's owner or an admin can do that"
      )
    }
    return { live, target }
  }

  async report(roomId, { key, messageId = null, reason, note = '' } = {}) {
    if (!isKeyHex(key)) throw new Error('key must be an identity key')
    const room = this.account.roomOpen._room(roomId)
    if (room.secure) throw new Error('A secure room has no reports')
    if (!this.account.identity) throw new Error('Reporting needs an identity')
    if (key === this.account.me) throw new Error('That’s you')
    if (!REASONS.includes(reason)) throw new Error('reason must be one of ' + REASONS.join(', '))
    if (typeof note !== 'string' || lengthOf(note) > TEXT.reportNote.max) {
      throw new Error(`A report’s note is at most ${TEXT.reportNote.max} characters`)
    }
    const target = b4a.from(key, 'hex')
    if (messageId !== null) {
      if (!isMessageId(messageId)) throw new Error('messageId must be a message id')
      const message = await room.getMessage(messageId)
      const view = message && toView(message, room, this.account.me)
      if (
        !view ||
        view.deleted ||
        !view.verified ||
        view.from !== key ||
        isLineInfo(message.info)
      ) {
        throw new Error('That message isn’t theirs, or it was deleted')
      }
    } else if (!(await room.people.getProfile(target))) {
      throw new Error('They aren’t in this room')
    }
    return await room.people.report(target, { message: messageId, reason, note })
  }

  async getReports(roomId) {
    const room = this.account.roomOpen._room(roomId)
    if (room.secure || !this.account.identity) return []
    if (!may.run(await room.people.roleOf(this.account.identity.key))) return []
    const muted = await room.people.getMuted()
    const banned = await room.people.getBanned()
    const reports = []
    for (const report of await room.people.openReports()) {
      if (room.dismissed.has(report.id)) continue
      const view = { id: report.id, at: report.at, reason: report.reason, note: report.note }
      view.from = await this._personIn(room, report.key)
      view.target = {
        ...(await this._personIn(room, report.target)),
        muted: muted.has(report.target),
        banned: banned.has(report.target)
      }
      view.message = report.message === null ? null : await this._reportedMessage(room, report)
      reports.push(view)
    }
    return reports
  }

  async dismissReport(roomId, id) {
    if (!isMessageId(id)) throw new Error('id must be a report’s id')
    const live = this.account.roomOpen._liveOf(roomId)
    await live.room.people.dismissReport(id)
    await live.push()
  }

  async _personIn(room, key) {
    const profile = await room.people.getProfile(b4a.from(key, 'hex'))
    return { key, name: profile ? shownName(profile.name) : '' }
  }

  async _reportedMessage(room, report) {
    const message = await room.getMessage(report.message)
    const view = message ? toView(message, room, this.account.me) : null
    if (!view) return { id: report.message, text: '', deleted: false }
    if (view.deleted) return { id: report.message, text: '', deleted: true }
    const theirs = view.from === report.target
    const now = (theirs ? view.text : '').slice(0, REPORT_TEXT)
    const reported = { id: report.message, text: now, deleted: false }
    if (theirs && report.snapshot) {
      reported.snapshot = await room.people.checkSnapshot(report)
      if (reported.snapshot !== 'refused') reported.text = report.snapshot.text
    }
    if (view.edited) {
      reported.edited = view.edited.at
      if (view.edited.at > report.at) {
        reported.editedSince = true
        reported.now = now
      }
      if (theirs && view.locked) reported.arriving = true
    }
    return reported
  }
}
