const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Dispatch = require('../../spec/dispatch')
const logged = require('./logged')
const { signable } = require('./identity')
const {
  photoUrl,
  isKeyHex,
  contactOf,
  contactLinkOf,
  MAX_CONTACT_NAME,
  MAX_CONTACT_NOTE
} = require('./trust')
const { qrOf } = require('./qr')
const { safetyCode, isSecureInvite, inviteTopic } = require('./secure')
const { inviteView } = require('./invitecard')
const { ContactPost } = require('./contactpost')
const { MAX_NAME, isValidInvite } = require('./rules')
const { COUNT, TEXT, cleanName, shownName } = require('./limits')
const { settles } = require('./account-store')

const REACH = b4a.from('capy/contact-reach')
const RETRY_EVERY = 5 * 60 * 1000
const ASKS_WAIT = 30 * 24 * 60 * 60 * 1000
const MAX_ADD = 64

const hex = (buffer) => b4a.toString(buffer, 'hex')
const reachOf = (text) =>
  typeof text === 'string' && /^[0-9a-f]{64}$/.test(text) ? b4a.from(text, 'hex') : null

function cut(text, max) {
  let out = ''
  for (const char of text) {
    if (out.length + char.length > max) break
    out += char
  }
  return out
}

const nameOf = (name) => cut(cleanName(name), MAX_CONTACT_NAME)

module.exports = class AccountContacts {
  constructor(account) {
    this.account = account
    this.post = null
    this._retry = null
    this._directs = new Map()
    this._tried = new Set()
    this._pasted = new Map()
    this._reaching = null
  }

  async setContact(key, { verified, blocked, saved, ignored, nickname, note, reach, mutual } = {}) {
    if (!isKeyHex(key) || key === this.account.me) throw new Error('key must be someone else’s key')
    for (const [name, value] of Object.entries({ verified, blocked, saved, ignored })) {
      if (value !== undefined && typeof value !== 'boolean') {
        throw new Error(name + ' must be true or false')
      }
    }
    if (nickname !== undefined && typeof nickname !== 'string') {
      throw new Error('nickname must be text')
    }
    if (nickname !== undefined && cleanName(nickname).length > MAX_CONTACT_NAME) {
      throw new Error(`A nickname is at most ${MAX_CONTACT_NAME} characters`)
    }
    if (note !== undefined && (typeof note !== 'string' || note.length > MAX_CONTACT_NOTE)) {
      throw new Error(`A note is at most ${MAX_CONTACT_NOTE} characters`)
    }
    this._needIdentity()
    const stored = await this.account.view.get('@capy/contacts', { key: b4a.from(key, 'hex') })
    const current = stored || { verified: false, blocked: false, name: '', at: 0 }
    const known = await this._knownAs(key)
    const record = {
      key: b4a.from(key, 'hex'),
      verified: verified ?? current.verified,
      blocked: blocked ?? current.blocked,
      name: known ? nameOf(known.name) : current.name,
      at: Math.max(Date.now(), current.at + 1),
      by: this.account.identity.key,
      saved: saved ?? !!current.saved,
      ignored: mutual ? false : (ignored ?? !!current.ignored),
      nickname: nickname === undefined ? current.nickname || '' : cleanName(nickname),
      note: note === undefined ? current.note || '' : note.trim(),
      reach: reach || current.reach || null,
      mutual: saved === false ? false : (mutual ?? !!current.mutual)
    }
    record.proof = this.account.identity.sign(signable.contact(this.account.hex, record))
    await this.account.base.append(Dispatch.encode('@capy/set-contact', record))
    await this.account.base.update()
    try {
      if (record.blocked !== current.blocked) await this._banIn(record.key)
      for (const room of ['contact', 'accept']) {
        const asking = this.account.contactAdds.get(key + '/' + room)
        if (saved === false && asking?.state === 'waiting') {
          await this._setAdd(key, room, { ...asking, state: 'dropped' })
        }
      }
    } finally {
      await this._trustChanged()
    }
  }

  async saveContact(text) {
    const { key, reach: linked } = contactOf(text) ?? {}
    if (!key) throw new Error('That isn’t a contact link or key')
    this._reachable(key)
    let reach = linked || this._offerOf(key, 'dm')?.reach
    const contact = this.account.contacts.get(key)
    // a link can be one they have since reset: it replaces the one kept only once their devices answer on it
    if (reach && contact?.reach && !b4a.equals(reach, contact.reach)) {
      this._pasted.set(key, reach)
      this.post?.deliver(key, [contact.reach, reach])
      reach = null
    }
    const asked = this._offerOf(key, 'contact')
    if (asked) {
      if (reach) await this.setContact(key, { reach })
      await this.answerOffer(asked.id, true)
    } else if (contact?.mutual || contact?.saved) {
      if (reach) await this.setContact(key, { reach })
    } else {
      await this.setContact(key, { saved: true, reach })
      await this._setAdd(key, 'contact', { kind: 'contact', invite: '', state: 'waiting' })
    }
    this._deliverAll()
    return key
  }

  _offerOf(key, kind) {
    for (const offer of this.account.contactOffers.values()) {
      if (offer.key === key && offer.kind === kind && offer.state === 'new') return offer
    }
    return null
  }

  async _waitingIn(roomId, sending = false) {
    const live = this.account._live.get(roomId)
    if (!live?.room.info?.direct) return null
    for (const add of this.account.contactAdds.values()) {
      if (add.room !== roomId || add.kind !== 'dm' || add.state === 'dropped') continue
      if (sending && this.account.contacts.get(add.key)?.mutual) return null
      if ((await live.room.people.getDepartures()).has(add.key)) return null
      const here = await this._peopleIn(live)
      here.delete(this.account.me)
      return here.size === 0 ? add.key : null
    }
    return null
  }

  async directRoom(key, text) {
    const making = this._directs.get(key)
    if (!making) {
      const direct = this._direct(key, text).finally(() => this._directs.delete(key))
      this._directs.set(key, direct)
      return await direct
    }
    const id = await making
    if (text !== undefined) await this.account.messages.addMessage(id, text, { at: Date.now() })
    return id
  }

  async _direct(key, text) {
    this._needIdentity()
    this._reachable(key)
    if (text !== undefined && (typeof text !== 'string' || text.trim() === '')) {
      throw new Error('Write a message first')
    }
    const mutual = !!this.account.contacts.get(key)?.mutual
    const found = await this._directOf(key)
    if (found) {
      if (text !== undefined) {
        await this.account.messages.addMessage(found, text, { at: Date.now() })
      }
      return found
    }
    if (!mutual && text === undefined) throw new Error('Write a message first')
    if (text !== undefined && text.length > TEXT.messageRequest.max) {
      throw new Error(`A first message is at most ${TEXT.messageRequest.max} characters`)
    }
    const known = await this._knownAs(key)
    const theirs = known ? known.name : this.account.contacts.get(key)?.name
    const names = [this.account.profile?.name, theirs].map(cleanName).filter(Boolean)
    const name = cut(names.join(', ') || '…', MAX_NAME)
    const id = await this.account.roomList.addRoom(name, { at: Date.now(), direct: true })
    try {
      const live = this.account.roomOpen._liveOf(id)
      const invite = await live.room.members.inviteFor(b4a.from(key, 'hex'))
      if (text !== undefined) await this.account.messages.addMessage(id, text, { at: Date.now() })
      await this._setAdd(key, id, {
        kind: 'dm',
        invite,
        state: 'waiting',
        text: text ?? ''
      })
    } catch (err) {
      await this.account.leaveRoom(id).catch(logged('contacts'))
      throw err
    }
    return id
  }

  async addToRoom(roomId, keys) {
    this._needIdentity()
    if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_ADD) {
      throw new Error(`keys must list 1 to ${MAX_ADD} people`)
    }
    for (const key of keys) this._reachable(key)
    const live = this.account.roomOpen._liveOf(roomId)
    const room = live.room
    if (room.secure) await this._todaysInvite(room)
    const here = await this._peopleIn(live)
    const added = []
    const already = []
    for (const key of new Set(keys)) {
      if (here.has(key)) already.push(key)
      else added.push(key)
    }
    for (const key of added) {
      const waiting = this.account.contactAdds.get(key + '/' + roomId)
      if (waiting?.state === 'waiting') continue
      const invite = room.secure ? room.invite : await room.members.inviteFor(b4a.from(key, 'hex'))
      await this._setAdd(key, roomId, { kind: 'room', invite, state: 'waiting' })
    }
    return { added, already }
  }

  async answerOffer(id, accept) {
    if (typeof accept !== 'boolean') throw new Error('accept must be true or false')
    this._needIdentity()
    const offer = this.account.contactOffers.get(id)
    if (!offer || offer.state !== 'new') throw new Error('That invite is gone')
    if (!accept) {
      await this._setOffer({ ...offer, state: 'declined' })
      if (offer.kind === 'dm') await this.setContact(offer.key, { ignored: true })
      return null
    }
    if (offer.kind === 'contact') {
      await this.setContact(offer.key, { saved: true, mutual: true, reach: offer.reach })
      await this._setAdd(offer.key, 'accept', { kind: 'accept', invite: '', state: 'waiting' })
      await this._setOffer({ ...offer, state: 'joined' })
      return null
    }
    let roomId
    try {
      roomId = await this.account.roomList.joinRoom(offer.invite)
    } catch (err) {
      const have = err.refused && (await this.account.roomList._roomOf(inviteTopic(offer.invite)))
      if (have) {
        await this._setOffer({ ...offer, state: 'joined' })
        return have
      }
      if (err.refused) await this._setOffer({ ...offer, state: 'declined' })
      throw err
    }
    await this._setOffer({ ...offer, state: 'joined' })
    return roomId
  }

  getOffers() {
    const offers = []
    for (const [id, offer] of this.account.contactOffers) {
      if (offer.state !== 'new' || this.account.contacts.get(offer.key)?.blocked) continue
      const contact = this.account.contacts.get(offer.key)
      offers.push({
        id,
        kind: offer.kind,
        at: offer.at,
        from: { key: offer.key, name: contact?.nickname || shownName(offer.person) },
        ...(offer.kind === 'dm' && { text: offer.text }),
        ...(offer.kind !== 'contact' && { invite: inviteView(offer.invite, { name: offer.name }) })
      })
    }
    return offers.sort((a, b) => a.at - b.at)
  }

  async getContactCard({ reset = false } = {}) {
    this._needIdentity()
    const reach = await this._myReach(reset)
    const link = contactLinkOf(this.account.me, reach)
    return { key: this.account.me, link, ...qrOf(link) }
  }

  async _myReach(reset = false) {
    if (reset) return await this._setReach(true)
    const reach = this.account.contacts.get(this.account.me)?.reach
    if (reach) return reach
    this._reaching ??= this._setReach(false).finally(() => (this._reaching = null))
    return await this._reaching
  }

  // only who got the link can find this account's devices; a new one stops the old links
  async _setReach(fresh) {
    const current = await this.account.view.get('@capy/contacts', {
      key: this.account.identity.key
    })
    const record = {
      key: this.account.identity.key,
      verified: false,
      blocked: false,
      name: '',
      // the first one is the same on every device and loses to any reset, synced or not yet
      at: fresh ? Math.max(Date.now(), (current?.at ?? 0) + 1) : 0,
      by: this.account.identity.key,
      reach: fresh
        ? crypto.randomBytes(32)
        : crypto.hash([REACH, this.account.identity.pairingSecret])
    }
    record.proof = this.account.identity.sign(signable.contact(this.account.hex, record))
    await this.account.base.append(Dispatch.encode('@capy/set-contact', record))
    await this.account.base.update()
    await this._loadContacts()
    return this.account.contacts.get(this.account.me).reach
  }

  async getContacts() {
    const people = new Map()
    const direct = new Map()
    for (const [id, live] of this.account._opened()) {
      if (live.room.secure) continue
      const gone = await live.room.people.getDepartures()
      const keys = []
      const statuses = live.presence.statuses
      for (const profile of await live.room.getProfiles()) {
        const key = hex(profile.key)
        if (key === this.account.me || gone.has(key)) continue
        keys.push(key)
        let person = people.get(key)
        if (!person) {
          person = { profile, rooms: [], online: false, presence: null, meeting: false }
          people.set(key, person)
        }
        if (profile.at > person.profile.at) person.profile = profile
        if (statuses.get(key)?.meeting) person.meeting = true
        person.rooms.push({ id, name: live.room.name })
        if (live.presence.online.has(key)) {
          person.online = true
          person.presence = live.presence.statuses.get(key)?.status || person.presence
        }
      }
      if (live.room.info?.direct && keys.length === 1) direct.set(keys[0], id)
    }
    const adding = new Map()
    for (const add of this.account.contactAdds.values()) {
      if (add.state !== 'waiting') continue
      if (!adding.has(add.key)) adding.set(add.key, [])
      adding.get(add.key).push(add.room)
    }
    for (const [key, { saved, blocked, verified, nickname, note }] of this.account.contacts) {
      if (people.has(key) || !(saved || blocked || verified || nickname || note)) continue
      people.set(key, { profile: null, rooms: [], online: false, presence: null, meeting: false })
    }
    const orgs = new Map()
    for (const { key, org } of await this._directory()) {
      if (key === this.account.me) continue
      if (!orgs.has(key)) orgs.set(key, [])
      orgs.get(key).push(org)
      if (people.has(key)) continue
      people.set(key, { profile: null, rooms: [], online: false, presence: null, meeting: false })
    }
    const asked = new Set()
    for (const offer of this.account.contactOffers.values()) {
      if (offer.kind !== 'contact' || offer.state !== 'new') continue
      asked.add(offer.key)
      if (!people.has(offer.key)) {
        people.set(offer.key, {
          profile: null,
          rooms: [],
          online: false,
          presence: null,
          meeting: false
        })
      }
    }
    const contacts = []
    for (const [key, { profile, rooms, online, presence, meeting }] of people) {
      const contact = this.account.contacts.get(key)
      const name = profile ? profile.name : contact?.name || this._offerOf(key, 'contact')?.person
      contacts.push({
        key,
        tag: key.slice(0, 4),
        name: name || '',
        look: profile ? profile.look : 0,
        photo: profile ? photoUrl(profile.photo) : null,
        status: profile ? profile.status : '',
        clears: profile ? profile.clears : 0,
        meeting,
        safety: safetyCode(this.account.me, key),
        verified: !!contact?.verified,
        blocked: !!contact?.blocked,
        saved: !!contact?.saved,
        state: contact?.mutual
          ? 'mutual'
          : contact?.saved
            ? 'sent'
            : asked.has(key) && !contact?.blocked
              ? 'asked'
              : null,
        nickname: contact?.nickname || '',
        note: contact?.note || '',
        rooms,
        orgs: orgs.get(key) ?? [],
        online,
        presence,
        direct: direct.get(key) ?? null,
        adding: adding.get(key) ?? []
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
    for (const [, live] of this.account._opened()) {
      if (live.room.secure) continue
      const profile = await live.room.people.getProfile(b4a.from(key, 'hex'))
      if (profile && (!known || profile.at > known.at)) known = profile
    }
    return known
  }

  // the contact's latest record wins: a block and its unblock can cross in a room
  async _banIn(target) {
    const key = b4a.toString(target, 'hex')
    await this.account._onEachOpen(async ({ room }) => {
      if (room.secure || !(await room.people.mayBan(target))) return
      let done = null
      let wanted = await this._blocks(target)
      while (wanted !== done) {
        const isBanned = (await room.people.getBanned()).has(key)
        if (wanted || isBanned) {
          await room.people.setBan(
            target,
            wanted,
            wanted ? await room.people.writersOf(target) : []
          )
        }
        done = wanted
        wanted = await this._blocks(target)
      }
    })
  }

  async _blocks(target) {
    return !!(await this.account.view.get('@capy/contacts', { key: target }))?.blocked
  }

  async _loadContacts() {
    const contacts = new Map()
    for (const { key, by, proof, ...record } of await this.account.view
      .find('@capy/contacts', {})
      .toArray()) {
      contacts.set(hex(key), record)
    }
    this.account.contacts = contacts
    this.post?.setReach(contacts.get(this.account.me)?.reach || null)
    const offers = new Map()
    for (const { key, by, proof, ...record } of await this.account.view
      .find('@capy/contact-offers', {})
      .toArray()) {
      offers.set(record.id, { ...record, key: hex(key) })
    }
    this.account.contactOffers = offers
    const adds = new Map()
    for (const { by, proof, ...record } of await this.account.view
      .find('@capy/contact-adds', {})
      .toArray()) {
      const key = hex(record.key)
      adds.set(key + '/' + record.room, { ...record, key })
    }
    this.account.contactAdds = adds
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
    this.account.emit('contact-offers', this.getOffers())
    this._deliverAll()
  }

  _start() {
    if (!this.account.identity) return
    this.post = new ContactPost(this.account.swarm, {
      identity: this.account.identity,
      reach: this.account.contacts.get(this.account.me)?.reach || null,
      blocked: (key) => !!this.account.contacts.get(key)?.blocked,
      revokedOf: (key) => this._revokedOf(key),
      provenOn: (socket) => this._provenOn(socket),
      receive: (from, m) => this._receive(from, m),
      outbox: (to) => this._outbox(to),
      delivered: (to, item, ok, mutual) => this._delivered(to, item, ok, mutual),
      reached: (to, reach) => this._reached(to, reach)
    })
    this._retry = setInterval(() => {
      this._deliverAll(true)
      this._expire().catch(logged('contacts'))
    }, RETRY_EVERY)
    this._retry.unref?.()
    this._deliverAll()
    this._expire().catch(logged('contacts'))
  }

  async _stop() {
    clearInterval(this._retry)
    await this.post?.close()
    this.post = null
  }

  _deliverAll(again = false) {
    if (!this.post) return
    const waiting = new Set()
    for (const { key, room, state, at } of this.account.contactAdds.values()) {
      const contact = this.account.contacts.get(key)
      if (state !== 'waiting' || contact?.blocked) continue
      const reaches = [contact?.reach, this._pasted.get(key)].filter(Boolean)
      const id = key + '/' + room + '/' + at + '/' + reaches.map(hex).join()
      waiting.add(id)
      if (!again && this._tried.has(id)) continue
      this._tried.add(id)
      this.post.deliver(key, reaches)
    }
    for (const id of this._tried) if (!waiting.has(id)) this._tried.delete(id)
  }

  async _outbox(to) {
    if (this.account.contacts.get(to)?.blocked) return []
    const forgotten = await this.account._forgotten()
    const person = nameOf(this.account.profile?.name)
    // whom we ask can answer: asking gives them our link
    const reach = hex(await this._myReach())
    const first = []
    const items = []
    for (const add of this.account.contactAdds.values()) {
      if (add.key !== to || add.state !== 'waiting') continue
      const id = 'invite:' + add.room
      if (add.kind === 'contact' || add.kind === 'accept') {
        first.push({ t: 'invite', id, kind: add.kind, at: add.at, person, reach })
        continue
      }
      if (forgotten.has(add.room)) {
        await this._setAdd(to, add.room, { ...add, state: 'dropped' })
        continue
      }
      const name = this.account.rooms.get(add.room)?.name
      if (!name) continue
      const item = { t: 'invite', id, kind: add.kind, invite: add.invite, name, person }
      if (add.kind === 'dm') item.reach = reach
      if (add.text) item.text = add.text
      items.push(item)
    }
    // an accept before a message, so a new contact’s room opens by itself
    return [...first, ...items]
  }

  async _reached(to, reach) {
    const pasted = this._pasted.get(to)
    if (!pasted || !b4a.equals(pasted, reach)) return
    this._pasted.delete(to)
    if (this.account.contacts.has(to)) await this.setContact(to, { reach })
  }

  // a link reset before it was used finds no one: an ask nobody took in a month ends
  async _expire(now = Date.now()) {
    for (const add of [...this.account.contactAdds.values()]) {
      if (add.state !== 'waiting' || now - add.at < ASKS_WAIT) continue
      const contact = this.account.contacts.get(add.key)
      if (add.kind === 'contact' && contact?.saved && !contact.mutual) {
        await this.setContact(add.key, { saved: false })
      } else await this._setAdd(add.key, add.room, { ...add, state: 'dropped' })
    }
  }

  async _delivered(to, item, ok, mutual) {
    const add = this.account.contactAdds.get(to + '/' + item.id.slice('invite:'.length))
    if (add?.state !== 'waiting' || add.at !== (item.at ?? add.at)) return
    if (add.invite !== (item.invite ?? '')) return
    await this._setAdd(to, add.room, { ...add, state: ok ? 'sent' : 'dropped' })
    const contact = this.account.contacts.get(to)
    if (add.kind === 'contact' && ok && mutual && contact?.saved) {
      await this.setContact(to, { mutual: true })
    }
    if (add.kind === 'accept' && !ok && contact?.mutual) {
      await this.setContact(to, { saved: false })
    }
  }

  async _receive(from, m) {
    if (this.account.closing) return null
    const { kind, invite } = m
    const contact = this.account.contacts.get(from)
    if (kind === 'contact' || kind === 'accept') {
      if (contact?.blocked) return true
      return await this._receiveContact(from, m, contact)
    }
    if (kind !== 'dm' && kind !== 'room') return false
    if (!isValidInvite(invite) || inviteTopic(invite) === null) return false
    if (kind === 'dm' && isSecureInvite(invite)) return false
    const text = kind === 'dm' ? (m.text ?? '') : ''
    if (typeof text !== 'string' || text.length > TEXT.messageRequest.max) return false
    if (contact?.blocked || (kind === 'dm' && contact?.ignored && !contact.mutual)) return true
    if (kind === 'dm' && !contact?.mutual && this._offerOf(from, 'dm')) return true
    if (await this.account.roomList._roomOf(inviteTopic(invite))) return true
    const id = hex(crypto.hash(b4a.from(invite)))
    if (this.account.contactOffers.has(id)) return true
    const topic = inviteTopic(invite)
    for (const offer of this.account.contactOffers.values()) {
      if (offer.state === 'new' && offer.invite && inviteTopic(offer.invite) === topic) return true
    }
    // no answer: it stays waiting on their side, to come once these are answered
    if (this._pending() >= COUNT.contactOffers) return null
    const name = typeof m.name === 'string' ? cut(shownName(m.name), MAX_NAME) : '…'
    const person = typeof m.person === 'string' ? nameOf(m.person) : ''
    const reach = kind === 'dm' ? reachOf(m.reach) : null
    await this._setOffer({ id, key: from, kind, invite, name, person, text, reach, state: 'new' })
    if (kind === 'dm' && contact?.mutual) {
      this._joinDirect(id, from).catch(logged('contacts'))
    }
    return true
  }

  async _receiveContact(from, m, contact) {
    if (m.kind === 'accept') {
      if (!contact?.saved) return false
      if (!contact.mutual) await this.setContact(from, { mutual: true })
      return true
    }
    if (!Number.isSafeInteger(m.at)) return false
    if (contact?.mutual) return 'mutual'
    if (contact?.saved) {
      await this.setContact(from, { mutual: true })
      return 'mutual'
    }
    for (const offer of this.account.contactOffers.values()) {
      if (offer.key === from && offer.kind === 'contact' && offer.state !== 'joined') return true
    }
    if (this._pending() >= COUNT.contactOffers) return null
    const id = hex(crypto.hash(b4a.from('contact/' + from + '/' + m.at)))
    const person = typeof m.person === 'string' ? nameOf(m.person) : ''
    const reach = reachOf(m.reach)
    await this._setOffer({
      id,
      key: from,
      kind: 'contact',
      invite: '',
      name: '',
      person,
      reach,
      state: 'new'
    })
    return true
  }

  // only a room of two with them: a contact can't pull you into any other
  async _joinDirect(id, from) {
    const roomId = await this.answerOffer(id, true)
    const live = this.account._live.get(roomId)
    const here = live && (await this._peopleIn(live))
    here?.delete(this.account.me)
    if (live?.room.info?.direct && [...here].every((key) => key === from)) return
    await this.account.leaveRoom(roomId)
  }

  _pending() {
    let pending = 0
    for (const offer of this.account.contactOffers.values()) {
      if (offer.state === 'new' && !this.account.contacts.get(offer.key)?.blocked) pending++
    }
    return pending
  }

  async _directory() {
    if (this.account.closing || !this.account.extension?.directory) return []
    try {
      return await this.account.extension.directory()
    } catch (err) {
      // a read the extension's close ends is no error
      if (!this.account.closing) logged('extension')(err)
      return []
    }
  }

  _provenOn(socket) {
    for (const live of this.account._live.values()) {
      const key = live.presence.provenOn(socket)
      if (key) return key
    }
    return null
  }

  _revokedOf(key) {
    const revoked = []
    for (const live of this.account._live.values()) {
      revoked.push(...(live.presence.revoked.get(key) || []))
    }
    return revoked.length > 0 ? revoked : null
  }

  async _setOffer({ id, key, kind, invite, name, person, text = '', reach = null, state }) {
    const current = this.account.contactOffers.get(id)
    const record = {
      id,
      key: b4a.from(key, 'hex'),
      kind,
      invite,
      name,
      person,
      text,
      reach,
      state,
      at: Math.max(Date.now(), (current?.at ?? 0) + 1),
      by: this.account.identity.key
    }
    record.proof = this.account.identity.sign(signable.contactOffer(this.account.hex, record))
    await this.account.base.append(Dispatch.encode('@capy/set-contact-offer', record))
    await this.account.base.update()
    await this._loadContacts()
    this.account._trust().catch(logged('contacts'))
  }

  async _setAdd(key, room, { kind, invite, state, text = '' }) {
    const current = this.account.contactAdds.get(key + '/' + room)
    const record = {
      key: b4a.from(key, 'hex'),
      room,
      kind,
      invite,
      text,
      state,
      at: Math.max(Date.now(), (current?.at ?? 0) + 1),
      by: this.account.identity.key
    }
    record.proof = this.account.identity.sign(signable.contactAdd(this.account.hex, record))
    await this.account.base.append(Dispatch.encode('@capy/set-contact-add', record))
    await this.account.base.update()
    await this._loadContacts()
    this.account._trust().catch(logged('contacts'))
  }

  async _todaysInvite(room) {
    if (room.settings.owner !== this.account.me || !room.invite) {
      throw new Error('Only the room’s owner can add people to a secure room')
    }
    const invite = await room.base.view.findOne('@capy/invites', {})
    if (!invite || invite.expires <= Date.now()) {
      throw new Error('This secure room’s invite has expired')
    }
  }

  async _peopleIn(live) {
    if (live.room.secure) return await live.room.members.getMemberKeys()
    const gone = await live.room.people.getDepartures()
    const here = new Set()
    for (const profile of await live.room.getProfiles()) {
      const key = hex(profile.key)
      if (!gone.has(key)) here.add(key)
    }
    return here
  }

  async _directOf(key) {
    const found = await this._directIn(key)
    if (found) return found
    // a direct room still opening may be theirs: waited on a while, as one that never opens would hang this
    const direct = [...this.account._opening].filter(
      ([id]) => this.account.rooms.get(id)?.info?.direct && !this.account._stalled.has(id)
    )
    if (direct.length > 0) {
      await Promise.all(direct.map(([, opening]) => settles(opening)))
      const opened = await this._directIn(key)
      if (opened) return opened
    }
    // their direct room is here, made or joined, not open yet: a second one would split the talk
    const rooms = []
    for (const add of this.account.contactAdds.values()) {
      if (add.key === key && add.kind === 'dm' && add.state !== 'dropped') rooms.push(add.room)
    }
    for (const offer of this.account.contactOffers.values()) {
      if (offer.key !== key || offer.kind !== 'dm' || offer.state !== 'joined') continue
      rooms.push(await this.account.roomList._roomOf(inviteTopic(offer.invite)))
    }
    if (rooms.some((id) => this.account._opening.has(id))) {
      throw new Error('That room isn’t open here yet')
    }
    return null
  }

  async _directIn(key) {
    for (const [id, live] of this.account._opened()) {
      if (!live.room.info?.direct || live.room.secure) continue
      const here = await this._peopleIn(live)
      here.delete(this.account.me)
      if (here.size === 1 && here.has(key)) return id
    }
    for (const add of this.account.contactAdds.values()) {
      const live = this.account.roomList._open(add.room) ? this.account._live.get(add.room) : null
      if (add.key !== key || add.kind !== 'dm' || add.state === 'dropped' || !live) continue
      if ((await live.room.people.getDepartures()).has(key)) continue
      const here = await this._peopleIn(live)
      here.delete(this.account.me)
      if (here.size === 0) return add.room
    }
    return null
  }

  _reachable(key) {
    if (!isKeyHex(key)) throw new Error('key must be an identity key')
    if (key === this.account.me) throw new Error('That’s you')
    if (this.account.contacts.get(key)?.blocked) throw new Error('Unblock them first')
  }

  _needIdentity() {
    if (!this.account.identity) throw new Error('Contacts need an identity')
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
