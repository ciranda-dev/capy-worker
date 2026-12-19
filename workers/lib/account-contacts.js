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

  async getContacts() {
    const people = new Map()
    for (const [id, live] of this.account._live) {
      if (live.room.secure) continue
      const gone = await live.room.people.getDepartures()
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

  getInviteQr(roomId) {
    const room = this.account.roomOpen._room(roomId)
    if (room.secure) throw new Error('A secure room’s invite has no QR code')
    return { invite: room.invite, ...qrOf(room.invite) }
  }

  async _knownAs(key) {
    let known = null
    for (const live of this.account._live.values()) {
      if (live.room.secure) continue
      const profile = await live.room.people.getProfile(b4a.from(key, 'hex'))
      if (profile && (!known || profile.at > known.at)) known = profile
    }
    return known
  }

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
    const contacts = new Map()
    for (const record of await this.account.view.find('@capy/contacts', {}).toArray()) {
      const { verified, blocked, name, at } = record
      contacts.set(b4a.toString(record.key, 'hex'), { verified, blocked, name, at })
    }
    this.account.contacts = contacts
  }

  async _trustChanged() {
    await this._loadContacts()
    for (const [id, live] of this.account._live) {
      live.presence.setBlocked(this._blockedIn(live))
      this.account.callState._keepKnown(id, live)
      live.hidden.clear()
      live.push()
    }
    this.account.emit('contacts', await this.getContacts())
  }

  _blocked() {
    const blocked = new Set()
    for (const [key, contact] of this.account.contacts) if (contact.blocked) blocked.add(key)
    return blocked
  }

  _blockedIn(live) {
    const blocked = this._blocked()
    for (const key of this._bannedIn(live)) blocked.add(key)
    return blocked
  }

  _bannedIn(live) {
    return new Set([...live.banned].filter((key) => key !== this.account.me))
  }
}
