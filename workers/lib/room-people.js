const { readRow } = require('./rows')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const { boxOf } = require('./files')
const Dispatch = require('../../spec/dispatch')
const { signable } = require('./identity')
const { open, editKeyId } = require('./shred')
const { record, replaces, nextAt } = require('./checks')
const { isBanRecord, MAX_BAN_WRITERS } = require('./trust')
const { may, roleIn, grants, applyRole, maysBan } = require('./roles')
const { bodyOf, sealReport, openReport, isReportRecord, snapshotOf } = require('./reports')
const { shownName } = require('./limits')
const { bannedIn, mutedIn, writersIn, lineId, noteLine, isSecure, another } = require('./room-view')

const MAX_REPORTS = 200
const REPORTS_SCANNED = 2000
const REPORTS_KEPT = 1000

module.exports = class RoomPeople {
  constructor(room) {
    this.room = room
  }

  _addPeopleRoutes() {
    this.room.router.add('@capy/set-receipt', async (data, context) => {
      // Only its signer moves it, only forward; the signature names the room, so no replays
      if (
        !record.receipt(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.receipt))
      ) {
        return
      }
      const current = await context.view.get('@capy/receipts', { key: data.key })
      if (current && current.until >= data.until) return
      await context.view.insert('@capy/receipts', data)
    })
    // Delivered, not read: checked like a receipt
    this.room.router.add('@capy/set-delivered', async (data, context) => {
      if (
        !record.delivered(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.delivered))
      ) {
        return
      }
      const current = await context.view.get('@capy/delivered', { key: data.key })
      if (current && current.until >= data.until) return
      await context.view.insert('@capy/delivered', data)
    })
    this.room.router.add('@capy/set-owner', async (data, context) => {
      // The room's key is its creator's writer, so only the creator's device names the owner
      if (!b4a.equals(context.from, this.room.base.key) || !record.writer(data)) return
      if (!(await this.room.messages._signedBy(context.view, data, signable.owner))) return
      await context.view.insert('@capy/owners', data)
    })
    // Never removes the first writer (the last indexer) or a writer another identity claimed
    this.room.router.add('@capy/set-ban', async (data, context) => {
      if (
        !isBanRecord(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.ban))
      ) {
        return
      }
      if (!(await maysBan(context.view, data.key, data.target))) return
      const current = await context.view.get('@capy/bans', { target: data.target })
      if (current && current.at > data.at) return
      await context.view.insert('@capy/bans', data)
      if (!data.banned) return
      for (const writer of data.writers || []) {
        if (b4a.equals(writer, this.room.base.key)) continue
        const claim = await readRow(context.view, '@capy/claims', { key: writer })
        if (claim && !b4a.equals(claim.identity, data.target)) continue
        if (context.base.removeable(writer)) await context.base.removeWriter(writer)
      }
    })
    this.room.router.add('@capy/set-role', (data, context) =>
      applyRole(data, context, this.room.hex)
    )
    // The body is sealed to the owner's and admins' devices, so apply never opens it
    this.room.router.add('@capy/add-report', async (data, context) => {
      if (
        !isReportRecord(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.report))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      if (await bannedIn(context.view, data.key)) return
      if (await context.view.get('@capy/reports', { id: data.id })) return
      if (!(await another(context.view, 'reports', data.key))) return
      await context.view.insert('@capy/reports', data)
    })
    this.room.router.add('@capy/set-mute', async (data, context) => {
      if (
        !record.mute(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.mute))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      if (!(await maysBan(context.view, data.key, data.target))) return
      const current = await context.view.get('@capy/mutes', { target: data.target })
      if (!replaces(current, data)) return
      await context.view.insert('@capy/mutes', data)
    })
    // Only for the mute that stands now, by its signer at its `at`, so a replay changes nothing
    this.room.router.add('@capy/purge-member', async (data, context) => {
      if (
        !record.purge(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.purge))
      ) {
        return
      }
      const view = context.view
      if (await isSecure(view)) return
      if (!(await maysBan(view, data.key, data.target))) return
      const mute = await view.get('@capy/mutes', { target: data.target })
      if (!mute?.muted || mute.at !== data.upTo || !b4a.equals(mute.key, data.key)) return
      const current = await view.get('@capy/purges', { target: data.target })
      if (current && current.upTo >= data.upTo) return
      await view.insert('@capy/purges', data)
      await this.room.edits._purge(view, data, context.from)
    })
    // Only a later `at` counts, so an old leave replayed after they came back removes nothing
    this.room.router.add('@capy/leave-room', async (data, context) => {
      if (
        !record.departure(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.departure))
      ) {
        return
      }
      if (await isSecure(context.view)) return
      const current = await context.view.get('@capy/departures', { key: data.key })
      if (current && current.at >= data.at) return
      const { key, at, proof } = data
      await context.view.insert('@capy/departures', { key, at, proof, back: false })
      for (const writer of await writersIn(context.view, key)) {
        if (context.base.removeable(writer)) await context.base.removeWriter(writer)
      }
      await noteLeft(context.view, data, context.from)
    })
  }

  // The shown name drops bidi and control marks that could mimic someone; the record stays signed
  async getProfile(key) {
    return shown(await this.room.base.view.get('@capy/profiles', { key }))
  }

  async getProfiles() {
    return (await this.room.base.view.find('@capy/profiles', {}).toArray()).map(shown)
  }

  async setReceipt(until) {
    const record = { key: this.room.identity.key, until, at: Date.now() }
    record.proof = this.room.identity.sign(signable.receipt(this.room.hex, record))
    await this.room._append(Dispatch.encode('@capy/set-receipt', record))
  }

  async getReceipt(key) {
    return await this.room.base.view.get('@capy/receipts', { key })
  }

  async getReceipts() {
    return await this.room.base.view.find('@capy/receipts', {}).toArray()
  }

  // `at` stays 0: the schema keeps the field, but a delivered mark carries no time
  async setDelivered(until) {
    const record = { key: this.room.identity.key, until, at: 0 }
    record.proof = this.room.identity.sign(signable.delivered(this.room.hex, record))
    await this.room._append(Dispatch.encode('@capy/set-delivered', record))
  }

  async getDelivered(key) {
    return await this.room.base.view.get('@capy/delivered', { key })
  }

  async getDelivereds() {
    return await this.room.base.view.find('@capy/delivered', {}).toArray()
  }

  async setOwner() {
    const record = { key: this.room.identity.key, at: Date.now() }
    record.proof = this.room.identity.sign(signable.owner(this.room.hex, record))
    await this.room.base.append(Dispatch.encode('@capy/set-owner', record))
  }

  // Null for an older room whose creator hasn't opened it since owners came in
  async getOwner() {
    const owner = await this.room.base.view.findOne('@capy/owners', {})
    return owner ? b4a.toString(owner.key, 'hex') : null
  }

  // Role 'member' takes an admin's or a moderator's role back
  async setRole(target, role) {
    const current = await this.room.base.view.get('@capy/roles', { target })
    const record = this.room.meetings._sign({ target, role, at: nextAt(current) }, 'role')
    await this.room._append(Dispatch.encode('@capy/set-role', record))
    await this.room.base.update()
  }

  async roleOf(key) {
    return await roleIn(this.room.base.view, key)
  }

  async getRoles() {
    const roles = new Map()
    for (const named of await this.room.base.view.find('@capy/roles', {}).toArray()) {
      const role = await roleIn(this.room.base.view, named.target)
      if (role !== 'member') roles.set(b4a.toString(named.target, 'hex'), role)
    }
    return roles
  }

  async mayGrant(target, role) {
    if (!this.room.identity || this.room.secure || b4a.equals(target, this.room.identity.key)) {
      return false
    }
    const theirs = await roleIn(this.room.base.view, target)
    if (theirs === 'owner') return false
    const named = await this.room.base.view.get('@capy/roles', { target })
    return grants(await this.roleOf(this.room.identity.key), named ? named.role : 'member', role)
  }

  // nextAt puts it after the last leave kept, whatever this device's clock says
  async leave() {
    const current = await this.room.base.view.get('@capy/departures', {
      key: this.room.identity.key
    })
    await this.room._append(
      Dispatch.encode(
        '@capy/leave-room',
        this.room.meetings._sign({ at: nextAt(current) }, 'departure')
      )
    )
    await this.room.base.update()
  }

  async getDepartures() {
    const gone = await this.room.base.view.find('@capy/departures', {}).toArray()
    return new Set(gone.filter((one) => !one.back).map((one) => b4a.toString(one.key, 'hex')))
  }

  async setBan(target, banned, writers = []) {
    const record = this.room.meetings._sign({ target, banned, writers, at: Date.now() }, 'ban')
    await this.room._append(Dispatch.encode('@capy/set-ban', record))
    await this.room.base.update()
  }

  async mayBan(target) {
    if (!this.room.identity || this.room.secure) return false
    return await maysBan(this.room.base.view, this.room.identity.key, target)
  }

  async getBanned() {
    const bans = await this.room.base.view.find('@capy/bans', {}).toArray()
    return new Set(bans.filter((ban) => ban.banned).map((ban) => b4a.toString(ban.target, 'hex')))
  }

  // Older devices have no signed join, so the writers of its signed messages count too
  async writersOf(key) {
    const hex = b4a.toString(key, 'hex')
    const writers = new Map()
    for (const writer of await this.room.base.view.find('@capy/writers', {}).toArray()) {
      if (b4a.equals(writer.identity, key)) writers.set(b4a.toString(writer.key, 'hex'), writer.key)
    }
    const checked = new Set(writers.keys())
    for await (const message of this.room.base.view.find('@capy/messages', {})) {
      const from = message.info.from
      if (checked.has(from) || !message.proof) continue
      checked.add(from)
      if (this.room.messages.verifyMessage(message) === hex) {
        writers.set(from, b4a.from(from, 'hex'))
      }
    }
    return [...writers.values()].slice(0, MAX_BAN_WRITERS)
  }

  // A mute purges what they wrote up to its `at`; an unmute never brings that back
  async setMute(target, muted) {
    const current = await this.room.base.view.get('@capy/mutes', { target })
    const at = nextAt(current)
    const blocks = [
      Dispatch.encode('@capy/set-mute', this.room.meetings._sign({ target, muted, at }, 'mute'))
    ]
    if (muted) {
      const purge = this.room.meetings._sign({ target, upTo: at, at: Date.now() }, 'purge')
      blocks.push(Dispatch.encode('@capy/purge-member', purge))
    }
    await this.room._append(blocks)
    await this.room.base.update()
  }

  async purgedUpTo(target) {
    const purge = await this.room.base.view.get('@capy/purges', { target })
    return purge ? purge.upTo : null
  }

  async getMuted() {
    const mutes = await this.room.base.view.find('@capy/mutes', {}).toArray()
    return new Set(
      mutes.filter((mute) => mute.muted).map((mute) => b4a.toString(mute.target, 'hex'))
    )
  }

  async isMuted(key) {
    return await mutedIn(this.room.base.view, key)
  }

  // edit is 0 for the first text, else the edit's number
  async _snapshotOf(id) {
    const record = await this.room.base.view.get('@capy/messages', { id })
    const edit = await this.room.messages._editOf(id)
    const message = this.room.messages._readable(record, edit)
    if (!message?.sealed || message.refused) return {}
    const secret = this.room.keys.get(edit ? editKeyId(edit) : id)
    const key = b4a.toString(secret, 'hex')
    return { text: snapshotOf(message.text), edit: edit ? edit.n : 0, key }
  }

  // Checked against the author's sealed box, so a reporter's app can't make up what was said
  async checkSnapshot({ message: id, snapshot }) {
    const record = await this.room.base.view.get('@capy/messages', { id })
    if (!record?.box) return 'unchecked'
    let box = record.box
    let aad = this.room.messageKeys._aad(id)
    if (snapshot.edit > 0) {
      const edit = await this.room.messages._editOf(id)
      if (!edit || edit.n !== snapshot.edit) return 'unchecked'
      box = edit.box
      aad = this.room.messageKeys._editAad(id, edit.n)
    }
    const secret = b4a.from(snapshot.key, 'hex')
    const content = open(box, secret, aad)
    secret.fill(0)
    if (!content || typeof content.text !== 'string') return 'refused'
    // a big file's first text is its caption
    const text =
      snapshot.edit === 0 && typeof record.info.big === 'string'
        ? boxOf(content).text
        : content.text
    return snapshotOf(text) === snapshot.text ? 'checked' : 'refused'
  }

  async report(target, { message = null, reason, note = '' } = {}) {
    if (this.room.secure || !this.room.keybox) throw new Error('A secure room has no reports')
    const snapshot = message === null ? {} : await this._snapshotOf(message)
    const fields = { v: 1, target: b4a.toString(target, 'hex'), message, reason, note }
    const body = bodyOf({ ...fields, ...snapshot })
    if (!body) throw new Error('That isn’t a report Capy sends')
    const at = Date.now()
    const id = String(at).padStart(15, '0') + '-' + b4a.toString(crypto.randomBytes(4), 'hex')
    const sealed = sealReport(this.room.hex, id, body, await this.reportPrekeys(target))
    if (!sealed) {
      throw new Error(
        'Nobody who runs this room, besides the person you’re reporting, can receive a report. Ask the owner to name an admin.'
      )
    }
    const record = this.room.meetings._sign({ id, at, ...sealed }, 'report')
    await this.room._append(Dispatch.encode('@capy/add-report', record))
    await this.room.base.update()
    return id
  }

  // Filtered before the key box's cut, so a room of many devices still reaches them
  async reportPrekeys(target) {
    const only = async (prekey) =>
      !b4a.equals(prekey.key, target) && may.run(await roleIn(this.room.base.view, prekey.key))
    const found = await this.room.keybox.targets(Date.now(), { only, self: true })
    return found.map((prekey) => prekey.prekey)
  }

  // Each report is opened once a run, and the result kept even when it can't be opened
  async openReports({ limit = MAX_REPORTS } = {}) {
    const found = []
    if (!this.room.prekeys) return found
    const records = this.room.base.view.find(
      '@capy/reports',
      {},
      { reverse: true, limit: REPORTS_SCANNED }
    )
    for await (const record of records) {
      let body = this.room._reportsOpened.get(record.id)
      if (body === undefined) {
        body = openReport(this.room.hex, record, this.room.prekeys)
        this.room._reportsOpened.set(record.id, body)
        if (this.room._reportsOpened.size > REPORTS_KEPT) {
          this.room._reportsOpened.delete(this.room._reportsOpened.keys().next().value)
        }
      }
      if (!body) continue
      const { target, message, reason, note, text, edit, key } = body
      found.push({
        id: record.id,
        key: b4a.toString(record.key, 'hex'),
        at: record.at,
        target,
        message,
        reason,
        note,
        snapshot: text === undefined ? null : { text, edit, key }
      })
      if (found.length >= limit) break
    }
    return found
  }

  async dismissReport(id) {
    await this.room.dismissed.add(id, [])
  }
}

// Its id comes from the leave's time and signature, so nobody can take it first
async function noteLeft(view, { key, at, proof }, from) {
  const info = { at, from: b4a.toString(from, 'hex'), left: b4a.toString(key, 'hex') }
  await noteLine(view, lineId(at, proof), info)
}

function shown(profile) {
  if (!profile) return profile
  const name = shownName(profile.name)
  return name === profile.name ? profile : { ...profile, name }
}
