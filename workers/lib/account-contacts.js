// Account's methods for contacts, trust and blocking
const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const { record } = require('./checks')
const { signable } = require('./identity')
const { photoUrl, isKeyHex } = require('./trust')
const { qrOf } = require('./qr')
const { safetyCode } = require('./secure')

module.exports = class AccountContacts {
  constructor(account) {
    this.account = account
  }

  // Verify or block someone, by identity key (hex), on this account: { verified, blocked },
  // either or both. Blocking hides their messages and calls on this device, and in the rooms
  // you own it removes them and keeps them out (a ban each room's devices check); unblocking
  // lets them in again. It's kept for your other devices, signed
  async setContact(key, { verified, blocked } = {}) {
    if (!isKeyHex(key) || key === this.account.me) throw new Error('key must be someone else’s key')
    if (verified !== undefined && typeof verified !== 'boolean') {
      throw new Error('verified must be true or false')
    }
    if (blocked !== undefined && typeof blocked !== 'boolean') {
      throw new Error('blocked must be true or false')
    }
    if (!this.account.identity) throw new Error('Contacts need an identity')
    const saved = await this.account.view.get('@capy/contacts', { key: b4a.from(key, 'hex') })
    const current = saved || { verified: false, blocked: false, name: '', at: 0 }
    const known = await this._knownAs(key)
    const record = {
      key: b4a.from(key, 'hex'),
      verified: verified ?? current.verified,
      blocked: blocked ?? current.blocked,
      name: known ? known.name : current.name,
      at: Math.max(Date.now(), current.at + 1),
      by: this.account.identity.key
    }
    record.proof = this.account.identity.sign(signable.contact(this.account.hex, record))
    await this.account.base.append(Dispatch.encode('@capy/set-contact', record))
    await this.account.base.update()
    if (record.blocked !== current.blocked) await this._banIn(record.key, record.blocked)
    await this._trustChanged()
  }

  // Everyone you share an open room with, and everyone you verified or blocked, for the view:
  // [{ key, tag, name, look, photo, safety, verified, blocked, rooms: [{ id, name }] }], by
  // name. Secure rooms are left out: they leave nothing behind, a list of who was in
  // them included
  async getContacts() {
    const people = new Map()
    for (const [id, live] of this.account._live) {
      if (live.room.secure) continue
      const gone = await live.room.people.getDepartures() // they aren't in it anymore
      for (const profile of await live.room.getProfiles()) {
        const key = b4a.toString(profile.key, 'hex')
        if (key === this.account.me || gone.has(key)) continue
        let person = people.get(key)
        if (!person) people.set(key, (person = { profile, rooms: [] }))
        if (profile.at > person.profile.at) person.profile = profile
        person.rooms.push({ id, name: live.room.name })
      }
    }
    for (const key of this.account.contacts.keys()) {
      if (!people.has(key)) people.set(key, { profile: null, rooms: [] })
    }
    const contacts = []
    for (const [key, { profile, rooms }] of people) {
      const contact = this.account.contacts.get(key)
      contacts.push({
        key,
        tag: key.slice(0, 4),
        name: profile ? profile.name : contact.name,
        look: profile ? profile.look : 0,
        photo: profile ? photoUrl(profile.photo) : null,
        safety: safetyCode(this.account.me, key),
        verified: !!contact?.verified,
        blocked: !!contact?.blocked,
        rooms
      })
    }
    return contacts.sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key))
  }

  // A room's invite as a QR code: { invite, size, rows }, rows of '1' (dark) and '0'.
  // Never a secure room's: nothing of one leaves the screen
  getInviteQr(roomId) {
    const room = this.account.roomOpen._room(roomId)
    if (room.secure) throw new Error('A secure room’s invite has no QR code')
    return { invite: room.invite, ...qrOf(room.invite) }
  }

  // The newest profile of an identity (hex) in an open room here, or null
  async _knownAs(key) {
    let known = null
    for (const live of this.account._live.values()) {
      if (live.room.secure) continue
      const profile = await live.room.people.getProfile(b4a.from(key, 'hex'))
      if (profile && (!known || profile.at > known.at)) known = profile
    }
    return known
  }

  // Bans or lets back someone (a buffer) in the open rooms this identity owns, or since 9.9
  // administers (for anyone but the owner and the other admins: roles.maysBan)
  async _banIn(target, banned) {
    const key = b4a.toString(target, 'hex')
    for (const live of this.account._live.values()) {
      const room = live.room
      if (room.secure || !(await room.people.mayBan(target))) continue
      if (!banned && !(await room.people.getBanned()).has(key)) continue
      await room.people.setBan(target, banned, banned ? await room.people.writersOf(target) : [])
    }
  }

  async _loadContacts() {
    const contacts = new Map() // swapped in whole: nothing reads it half loaded
    for (const record of await this.account.view.find('@capy/contacts', {}).toArray()) {
      const { verified, blocked, name, at } = record
      contacts.set(b4a.toString(record.key, 'hex'), { verified, blocked, name, at })
    }
    this.account.contacts = contacts
  }

  // What you verified or blocked changed (here, or on another device of yours): every room's
  // presence stops hearing whoever is blocked, and the view gets members and messages again,
  // and the contacts
  async _trustChanged() {
    await this._loadContacts()
    for (const [id, live] of this.account._live) {
      live.presence.setBlocked(this._blockedIn(live))
      this.account.callState._keepKnown(id, live) // a blocked person's devices aren't kept connected
      live.hidden.clear() // kept-back messages of someone unblocked go to the view now
      live.push()
    }
    this.account.emit('contacts', await this.getContacts())
  }

  // The identities (hex) this identity blocked
  _blocked() {
    const blocked = new Set()
    for (const [key, contact] of this.account.contacts) if (contact.blocked) blocked.add(key)
    return blocked
  }

  // Who a room's presence doesn't hear from: whoever you blocked, and whoever its owner keeps out
  _blockedIn(live) {
    const blocked = this._blocked()
    for (const key of this._bannedIn(live)) blocked.add(key)
    return blocked
  }

  // Who a room's presence tells nothing: whoever its owner or an admin keeps out. Muted
  // people aren't among them: they read the room, and see who's in it
  _bannedIn(live) {
    return new Set([...live.banned].filter((key) => key !== this.account.me))
  }
}
