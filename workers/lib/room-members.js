const { readRow } = require('./rows')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const z32 = require('z32')
const BlindPairing = require('blind-pairing')
const Dispatch = require('../../spec/dispatch')
const { signable } = require('./identity')
const { signedIn, applyRevocation, revocationOf, revocationsOf } = require('./lineage')
const { applyPreKey, isWriter } = require('./keybox')
const { record } = require('./checks')
const {
  INVITE_FOR,
  isSettings,
  encodeJoin,
  joinOf,
  mayJoin,
  encodeWelcome,
  welcomeOf,
  inviteTopic
} = require('./secure')
const { isKey, openJoinOf, encodeOpenJoin } = require('./trust')
const { applyClaim, applyRoomRemoval, removalOf } = require('./devices')
const { settingsIn, bannedIn, noop, another } = require('./room-view')

const REFUSED = 1
const FULL = 2
const EXPIRED = 3
const REFUSALS = {
  PAIRING_REJECTED: 'The room refused this invite',
  INVITE_USED: 'This room is full',
  INVITE_EXPIRED: 'This invite has expired'
}

module.exports = class RoomMembers {
  constructor(room) {
    this.room = room
  }

  _addMemberRoutes() {
    this.room.router.add('@capy/add-writer', async (data, context) => {
      if (!record.writer(data)) return
      // A secure room lets people in only through add-member, which counts them
      if (await settingsIn(context.view)) return
      // A banned identity stays out, and once anyone is banned so do writers naming nobody
      if (data.identity) {
        if (!(await this._joinSigned(context.view, data))) return
        if (await bannedIn(context.view, data.identity)) return
        // A writer someone had before they left, let in again, is a replay of their old join
        const gone = await context.view.get('@capy/departures', { key: data.identity })
        const known = await context.view.get('@capy/writers', { key: data.key })
        if (gone && !gone.back && known) return
        // Writers per identity are capped over all its joins, so nobody adds writers without end
        if (!known && !(await another(context.view, 'writers', data.identity, 'writers'))) return
        if (gone && !gone.back) {
          await context.view.insert('@capy/departures', { ...gone, back: true })
        }
        await context.view.insert('@capy/writers', data)
      } else if (await anyBan(context.view)) {
        return
      } else if (!(await another(context.view, 'writers', null, 'anonymousWriters'))) {
        return // writers naming no identity share one cap
      }
      // Not an indexer, or keys nobody holds would make a quorum that never signs
      await context.base.addWriter(data.key, { indexer: false })
    })
    // Only the creating device sets the invite, so a member's modified app can't swap it
    this.room.router.add('@capy/add-invite', async (data, context) => {
      if (!b4a.equals(context.from, this.room.base.key)) return
      await context.view.insert('@capy/invites', data)
    })
    this.room.router.add('@capy/add-room', async (data, context) => {
      if (!b4a.equals(context.from, this.room.base.key) || !record.room(data)) return
      if (await context.view.findOne('@capy/rooms', {})) return
      await context.view.insert('@capy/rooms', data)
    })
    this.room.router.add('@capy/set-contact', noop)
    // Only once and from the creating device, so nobody can raise the capacity later
    this.room.router.add('@capy/set-settings', async (data, context) => {
      if (!b4a.equals(context.from, this.room.base.key)) return
      if (
        !isSettings(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.settings))
      ) {
        return
      }
      if (await settingsIn(context.view)) return
      await context.view.insert('@capy/room-settings', data)
      await context.view.insert('@capy/members', {
        key: data.key,
        writer: context.from,
        peer: data.peer,
        proof: data.proof
      })
    })
    this.room.router.add('@capy/add-member', async (data, context) => {
      const settings = await settingsIn(context.view)
      if (!settings || !b4a.equals(context.from, this.room.base.key)) return
      if (data.writer.byteLength !== 32 || data.peer.byteLength !== 32) return
      if (!(await this._joinedBy(context.view, data))) return
      const members = await context.view.find('@capy/members', {}).toArray()
      if (members.some((member) => b4a.equals(member.key, data.key))) return
      if (members.some((member) => b4a.equals(member.writer, data.writer))) return
      if (members.length >= settings.capacity) return
      await context.view.insert('@capy/members', data)
      await context.base.addWriter(data.writer, { indexer: false })
    })
    this.room.router.add('@capy/claim-writer', (data, context) =>
      applyClaim(data, context, this.room.hex)
    )
    this.room.router.add('@capy/remove-device', (data, context) => {
      return applyRoomRemoval(data, context, this.room.hex)
    })
    this.room.router.add('@capy/set-device', noop)
    this.room.router.add('@capy/revoke-device', (data, context) => {
      return applyRevocation(data, context, this.room.hex)
    })
    this.room.router.add('@capy/set-device-key', noop)
    this.room.router.add('@capy/ask-pin-reset', noop)
    this.room.router.add('@capy/approve-pin-reset', noop)
    this.room.router.add('@capy/set-device-name', noop)
    // The others wrap each message's secret to a device's prekey
    this.room.router.add('@capy/set-prekey', (data, context) =>
      applyPreKey(data, context, this.room.hex)
    )
    this.room.router.add('@capy/forget-room', noop)
    this.room.router.add('@capy/set-status', noop)
    this.room.router.add('@capy/add-extension-record', noop)
  }

  // Resolves with the room's { key, encryptionKey }, or rejects when the room said no
  async _pair(localKey) {
    const invite = z32.decode(this.room.invite)
    const { discoveryKey, sensitive } = BlindPairing.decodeInvite(invite)
    if (sensitive !== this.room.secure) throw new Error('That invite is for another kind of room')
    let userData = localKey
    if (!this.room.secure && this.room.identity) {
      // Signed, so the room's devices can keep out someone the owner banned
      const join = { writer: localKey }
      const proof = this.room.identity.sign(signable.join(b4a.toString(discoveryKey, 'hex'), join))
      userData = encodeOpenJoin({ writer: localKey, identity: this.room.identity.key, proof })
    }
    if (this.room.secure) {
      const join = { writer: localKey, key: this.room.identity.key, peer: this.room.net.publicKey }
      const proof = this.room.identity.sign(
        signable.member(b4a.toString(discoveryKey, 'hex'), join)
      )
      userData = encodeJoin({ ...join, proof })
    }
    const paired = await new Promise((resolve, reject) => {
      const candidate = this.room.pairing.addCandidate({ invite, userData, onadd: resolve })
      // A reply that doesn't even open isn't the room saying no: the pairing goes on
      candidate.request.on('rejected', (err) => {
        if (!REFUSALS[err.code]) return
        candidate.close().then(noop, noop)
        const refusal = new Error(REFUSALS[err.code])
        refusal.refused = true // a close rejects too, without it
        reject(refusal)
      })
    })
    if (!this.room.secure) return paired
    const welcome = welcomeOf(paired.data)
    if (!welcome) throw new Error('The room answered with something this app can’t read')
    this.room.net.allow([welcome.peer])
    return { key: welcome.room, encryptionKey: paired.encryptionKey }
  }

  // In a secure room the keys go out only once add-member's apply has counted the asker
  async _onrequest(request) {
    // A removed device's view may be behind (a lifted ban), so it leaves the answer to others
    if (!this.room.base.canWrite) return
    // By key: findOne takes a range and would pick whichever of two invites sorts first
    const inv = await this.room.base.view.get('@capy/invites', { id: request.inviteId })
    if (!inv) return
    request.open(inv.publicKey)
    if (inv.expires && inv.expires < Date.now()) return request.deny({ status: EXPIRED })
    if (!this.room.secure) {
      // A writer key that can't be encoded would throw out of blind-pairing and crash the worker
      const join = await this._openJoin(request.userData, inv)
      if (!join || !record.writer({ key: join.writer })) return request.deny({ status: REFUSED })
      await this.addWriter(join.writer, join)
      request.confirm({ key: this.room.base.key, encryptionKey: this.room.base.encryptionKey })
      return
    }
    const join = joinOf(request.userData)
    if (!join) return request.deny({ status: REFUSED })
    const members = await this.getMembers()
    if (members.some((member) => b4a.equals(member.key, join.key))) {
      return request.deny({ status: REFUSED })
    }
    if (members.length >= this.room.settings.capacity) return request.deny({ status: FULL })
    // An older app can't read a room this big and only hears it was refused, so tell this window
    if (!mayJoin(join, this.room.settings.capacity)) {
      this.room.emit('older-joiner')
      return request.deny({ status: REFUSED })
    }
    const { holds, ...member } = join
    await this.room.base.append(Dispatch.encode('@capy/add-member', member))
    await this.room.base.update()
    const admitted = (await this.getMembers()).some((m) => b4a.equals(m.writer, join.writer))
    if (!admitted) return request.deny({ status: REFUSED })
    const { seed } = BlindPairing.decodeInvite(inv.invite)
    const data = encodeWelcome({ room: this.room.base.key, peer: this.room.net.publicKey })
    request.confirm({
      key: this.room._lobby,
      encryptionKey: this.room.base.encryptionKey,
      additional: { data, signature: crypto.sign(data, crypto.keyPair(seed).secretKey) }
    })
    await this._reachMembers()
  }

  async _openJoin(userData, inv) {
    const join = openJoinOf(userData)
    if (!join) return null
    if (join.identity === null) return (await anyBan(this.room.base.view)) ? null : join
    const topic = b4a.toString(BlindPairing.decodeInvite(inv.invite).discoveryKey, 'hex')
    // signedIn also refuses a device removed from its account (a revoked lineage)
    if (
      !(await signedIn(this.room.base.view, join.proof, signable.join(topic, join), join.identity))
    ) {
      return null
    }
    return (await bannedIn(this.room.base.view, join.identity)) ? null : join
  }

  async _reachMembers() {
    const members = await this.getMembers()
    this.room.net.allow(members.map((member) => member.peer))
  }

  async _stopInviting() {
    const member = this.room.member
    if (!member) return
    this.room.member = null
    clearTimeout(this.room._inviteTimer)
    await member.close()
  }

  async hasInvite(topic) {
    for (const { invite } of await this.room.base.view.find('@capy/invites', {}).toArray()) {
      if (inviteTopic(invite) === topic) return true
    }
    return false
  }

  async _joinedBy(view, data) {
    const key = b4a.toString(data.key, 'hex')
    for (const { invite } of await view.find('@capy/invites', {}).toArray()) {
      const topic = b4a.toString(BlindPairing.decodeInvite(invite).discoveryKey, 'hex')
      if (await signedIn(view, data.proof, signable.member(topic, data), key)) return true
    }
    return false
  }

  async _joinSigned(view, data) {
    if (!isKey(data.identity)) return false
    const key = b4a.toString(data.identity, 'hex')
    for (const { invite } of await view.find('@capy/invites', {}).toArray()) {
      const topic = b4a.toString(BlindPairing.decodeInvite(invite).discoveryKey, 'hex')
      const join = signable.join(topic, { writer: data.key })
      if (await signedIn(view, data.proof, join, key)) return true // refuses a revoked lineage too
    }
    return false
  }

  async getInvite() {
    const existing = await this.room.base.view.findOne('@capy/invites', {})
    if (existing) {
      return z32.encode(existing.invite)
    }
    if (this.room.secure) return await this._secureInvite()
    const { id, invite, publicKey, expires } = BlindPairing.createInvite(this.room.base.key)
    await this.room.base.append(
      Dispatch.encode('@capy/add-invite', { id, invite, publicKey, expires })
    )
    return z32.encode(invite)
  }

  // A throwaway key, so the invite's pairing topic says nothing about the room
  async _secureInvite() {
    const settings = this.room.settings
    this.room._lobby = crypto.keyPair().publicKey
    const expires = Math.min(Date.now() + INVITE_FOR, settings.at + settings.eraseAfter)
    const created = BlindPairing.createInvite(this.room._lobby, { sensitive: true, expires })
    const { id, invite, publicKey } = created
    await this.room.base.append(
      Dispatch.encode('@capy/add-invite', { id, invite, publicKey, expires })
    )
    this._answerInvite(created.discoveryKey, expires)
    return z32.encode(invite)
  }

  async _resumeInvite() {
    if (!this.room._lobby) return
    const { invite, expires } = await this.room.base.view.findOne('@capy/invites', {})
    if (expires <= Date.now()) return
    this._answerInvite(BlindPairing.decodeInvite(invite).discoveryKey, expires)
  }

  _answerInvite(discoveryKey, expires) {
    this.room.member = this.room.pairing.addMember({
      discoveryKey,
      onadd: (request) => this._onrequest(request)
    })
    this.room._inviteTimer = setTimeout(
      () => this._stopInviting().catch(noop),
      expires - Date.now()
    )
    this.room._inviteTimer.unref()
  }

  async _setSettings({ capacity, eraseOnEnd, eraseAfter }) {
    const fields = {
      capacity,
      eraseOnEnd,
      eraseAfter,
      at: Date.now(),
      peer: this.room.net.publicKey
    }
    await this.room.base.append(
      Dispatch.encode('@capy/set-settings', this.room.meetings._sign(fields, 'settings'))
    )
    await this.room.base.update()
  }

  async getSettings() {
    return await settingsIn(this.room.base.view)
  }

  async getMembers() {
    return await this.room.base.view.find('@capy/members', {}).toArray()
  }

  // From claims and signed joins, plus the owner; presence pools every other identity
  async getAdmitted() {
    const keys = new Set()
    const records = [
      ...(await this.room.base.view.find('@capy/claims', {}).toArray()),
      ...(await this.room.base.view.find('@capy/writers', {}).toArray())
    ]
    for (const { identity } of records) if (identity) keys.add(b4a.toString(identity, 'hex'))
    const owner = await this.room.base.view.findOne('@capy/owners', {})
    if (owner) keys.add(b4a.toString(owner.key, 'hex'))
    return keys
  }

  async getMemberKeys() {
    const keys = new Set()
    for (const member of await this.getMembers()) keys.add(b4a.toString(member.key, 'hex'))
    return keys
  }

  async addWriter(key, { identity = null, proof = null } = {}) {
    const record = { key, identity, proof }
    return await this.room.base.append(Dispatch.encode('@capy/add-writer', record))
  }

  // Only what a linked watch needs to read and write here: no photo, role or device
  async forWatch({ max = 1024, now = Date.now() } = {}) {
    const view = this.room.base.view
    const invite = await view.findOne('@capy/invites', {})
    if (!invite) return null
    const topic = BlindPairing.decodeInvite(invite.invite).discoveryKey
    const [newest] = await view.find('@capy/messages', {}, { reverse: true, limit: 1 }).toArray()
    const names = new Map()
    for (const profile of await this.room.getProfiles()) {
      names.set(b4a.toString(profile.key, 'hex'), profile.name)
    }
    const members = []
    const placeOf = new Map()
    const writers = []
    const writerAt = new Map()
    // Each writer once, its claim winning, as a claim names the same identity as its join
    const records = new Map()
    const hexOf = (key) => b4a.toString(key, 'hex')
    const joined = await view.find('@capy/writers', {}).toArray()
    const claimed = await view.find('@capy/claims', {}).toArray()
    for (const one of [...joined, ...claimed]) records.set(hexOf(one.key), one)
    for (const [id, { key, identity }] of records) {
      if (!identity || writers.length === max) continue
      if (!(await isWriter(this.room.base, key))) continue
      const person = b4a.toString(identity, 'hex')
      if (!placeOf.has(person)) {
        placeOf.set(person, members.length)
        members.push({ identity, name: names.get(person) || '' })
      }
      writerAt.set(id, writers.length)
      writers.push({ key, member: placeOf.get(person) })
    }
    const prekeys = []
    const targets = this.room.keybox ? await this.room.keybox.targets(now, { self: true }) : []
    for (const target of targets) {
      const place = writerAt.get(b4a.toString(target.writer, 'hex'))
      if (place !== undefined) prekeys.push({ writer: place, prekey: target.prekey, at: target.at })
    }
    return {
      key: this.room.base.key,
      encryptionKey: this.room.base.encryptionKey,
      topic,
      last: newest ? Number(newest.id.slice(0, 15)) : 0,
      members,
      writers,
      prekeys
    }
  }

  // `device` is the device's writer key in the account and `since` its `at` there
  async claim(device, since) {
    if (!this.room.identity || !this.room.base.canWrite) return
    const mine = await readRow(this.room.base.view, '@capy/claims', {
      key: this.room.base.local.key
    })
    if (mine && b4a.equals(mine.device, device) && mine.since === since) return
    const record = {
      key: this.room.base.local.key,
      identity: this.room.identity.key,
      device,
      since
    }
    record.proof = this.room.identity.sign(signable.claim(this.room.hex, record))
    await this.room.base.append(Dispatch.encode('@capy/claim-writer', record))
  }

  async removeDevice(device, at) {
    const claims = await this.room.base.view.find('@capy/claims', {}).toArray()
    const mine = (claim) =>
      b4a.equals(claim.device, device) &&
      b4a.equals(claim.identity, this.room.identity.key) &&
      claim.since <= at
    if (!claims.some(mine)) return
    const record = removalOf(this.room.identity, this.room.hex, device, at)
    await this.room.base.append(Dispatch.encode('@capy/remove-device', record))
  }

  // In this room even when the device has no writer here
  async revokeDevice(device, lineage, at) {
    if (!this.room.base.canWrite) return
    const key = { key: this.room.identity.key, device }
    if (await this.room.base.view.get('@capy/revocations', key)) return
    const record = revocationOf(this.room.identity, this.room.hex, { device, lineage, at })
    await this.room.base.append(Dispatch.encode('@capy/revoke-device', record))
  }

  // Map(identity hex -> [lineage]), for presence
  async getRevoked() {
    const revoked = new Map()
    for (const { key, lineage } of await revocationsOf(this.room.base.view)) {
      const hex = b4a.toString(key, 'hex')
      if (!revoked.has(hex)) revoked.set(hex, [])
      revoked.get(hex).push(lineage)
    }
    return revoked
  }
}

async function anyBan(view) {
  for await (const ban of view.find('@capy/bans', {})) if (ban.banned) return true
  return false
}
