// Account's methods for a room's members: roles, bans, mutes and reports
const b4a = require('b4a')
const { isMessageId } = require('./actions')
const { ROLES, may, grantable, runs } = require('./roles')
const { TEXT, shownName, lengthOf } = require('./limits')
const { REASONS } = require('./reports')
const { photoUrl, isKeyHex } = require('./trust')
const { safetyCode } = require('./secure')
const { toView } = require('./account-view')

const REPORT_TEXT = 280 // characters of a reported message a report shows its admins

module.exports = class AccountMembers {
  constructor(account) {
    this.account = account
  }

  // Everyone who published a profile in the room, whether they are here now, and who owns it.
  // In a secure room, each other one's safety code with you, and whether you checked it.
  // each one's `role` ('owner', 'admin', 'moderator' or null), and for the others the
  // roles you may give them (`grants`, 'member' taking one back) and whether you run their call
  // and may keep them out (`runs`). whether they're muted there (`muted`), and whether
  // they left (`left`: the view lists them no more, and names what they wrote). their
  // `presence` ('active', 'away' or 'busy'), while they're here; null while they're offline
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
    // Who the owner keeps out as the room says now, not as of the last refresh: a ban made a
    // moment ago shows on the list asked for right after
    const banned = room.secure
      ? this.account._live.get(roomId).banned
      : await room.people.getBanned()
    const muted = await room.people.getMuted()
    const departed = await room.people.getDepartures()
    return profiles.map((profile) => {
      const key = b4a.toString(profile.key, 'hex')
      const me = key === this.account.me
      const said = presences.get(key) // what their device said
      const member = {
        key,
        tag: key.slice(0, 4),
        name: profile.name,
        look: profile.look,
        status: profile.status,
        // Yours: whether this room's hellos name you now (Invisible or online status off hide
        // you, a call you're in shows you to the room while you're in it)
        online: me ? this.account._live.get(roomId).presence.shown : online.has(key),
        presence: me ? this.account.statusNow : said?.status || null, // the word, never how long
        me,
        owner: key === owner,
        role: roleOf(key) === 'member' ? null : roleOf(key),
        photo: photoUrl(profile.photo),
        muted: muted.has(key),
        left: departed.has(key)
      }
      // Your safety code with each other one (and 6.3's in a secure room), whether you
      // verified them (a secure room's checks are in its own file), blocked them, or whether
      // the room's owner keeps them out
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

  // Roles: the owner makes someone an admin or a moderator, an admin makes someone a
  // moderator, and either takes it back (role 'member', or null). Refused here as apply would
  // refuse it on every peer; a secure room has only its owner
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

  // Remove someone from this room (the member's card) or let them back in: the ban in this
  // room alone, by whoever may keep them out (roles.maysBan). Removed, their writers go and the
  // room's devices don't let them in again, even with the invite; what they wrote stays. Let
  // back in, their app asks the members to take it again by itself (refresher._refresh)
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

  // Mute someone in the room's chat or unmute them: they read it, and apply skips what they'd
  // post there (messages of every kind, files, voice and video messages, stickers, reactions)
  // until they're unmuted. Whoever may remove them may mute them. Since 1.0.12 muting also
  // deletes every message they wrote in the room, for everyone (room.people.setMute's purge), which an
  // unmute never brings back
  async setMuted(roomId, key, muted) {
    const { live, target } = await this._moderating(roomId, key, muted, 'muted')
    if ((await live.room.people.getMuted()).has(key) === muted) return
    await live.room.people.setMute(target, muted)
    live.push()
  }

  // The room and the person (a buffer) a removal or a mute is about, once it's one the room
  // takes from this identity; refused here as apply would refuse it on every peer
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

  // Report someone in an open room to its owner and admins, for one of their messages (its id) or
  // as a person (messageId null), with a reason (reports.REASONS) and a note of at most
  // TEXT.reportNote: only the devices of the owner and the admins open it (reports.js), never the
  // reported person's. Resolves with the report's id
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
      if (!view || view.deleted || !view.verified || view.from !== key) {
        throw new Error('That message isn’t theirs, or it was deleted')
      }
    } else if (!(await room.people.getProfile(target))) {
      throw new Error('They aren’t in this room')
    }
    return await room.people.report(target, { message: messageId, reason, note })
  }

  // The reports this device reads in an open room, for its owner and admins (nobody else's device
  // opens one), newest first, without those let go of here: [{ id, at, reason, note, from, target,
  // message }], `from` and `target` { key, name } (target also muted and banned, as the room says
  // now) and `message` null for a report of the person, else { id, text, deleted }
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

  // Lets go of a report on this device (Dismiss), after a restart too
  async dismissReport(roomId, id) {
    if (!isMessageId(id)) throw new Error('id must be a report’s id')
    const live = this.account.roomOpen._liveOf(roomId)
    await live.room.people.dismissReport(id)
    await live.push()
  }

  // Someone (hex) as a report names them: their name in the room now, or '' when it has none
  async _personIn(room, key) {
    const profile = await room.people.getProfile(b4a.from(key, 'hex'))
    return { key, name: profile ? shownName(profile.name) : '' }
  }

  // The message a report names, as this device has it: its text (cut to REPORT_TEXT characters)
  // while it is here, readable and theirs, and whether it was deleted
  // and what it said when it was reported (the report's snapshot), checked against its
  // author's own sealed box (room.people.checkSnapshot): `text` is then that, and `snapshot` 'checked', or
  // 'unchecked' when the room no longer has that version to check it against; 'refused' when the
  // snapshot isn't what the message said (only a reporter's modified app sends one), `text` then
  // the message as it reads now, as for a report from an app before 1.0.21. `edited` (when, ms)
  // for one edited, and `editedSince` with `now` (what it says now) for one edited after the report;
  // `arriving` while this device has their edit's record but not yet its key (its text is then '')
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
