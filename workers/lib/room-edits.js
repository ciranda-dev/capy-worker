const { readRow } = require('./rows')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const { isBlob } = require('./files')
const Dispatch = require('../../spec/dispatch')
const { signable } = require('./identity')
const { newSecret, seal, editKeyId } = require('./shred')
const { isEditable } = require('./actions')
const { record, nextAt } = require('./checks')
const { may, roleIn, maysBan } = require('./roles')
const votes = require('./votes')
const { COUNT } = require('./limits')
const {
  DELETED,
  EDITED,
  bannedIn,
  mutedIn,
  writersIn,
  isLineInfo,
  counted,
  bump,
  another
} = require('./room-view')

const MAX_PENDING = 256 // deletes and edits waiting for their message, in the whole room
const EDIT_NOT_YOURS = 'Only its author can edit a message'
const EDIT_DELETED = 'That message was deleted'
const EDIT_NONE = 'This message can’t be edited'
const EDIT_MAX = `A message can be edited up to ${COUNT.editsPerMessage} times`
const EDIT_LOCKED = 'This message can’t be edited until its key is here'
const PENDING = 'pending-deletes'
const PENDING_EDITS = 'pending-edits'
// Twice the limit, for two of the author's devices editing at the same moment
const EDIT_CHANGES = 2 * COUNT.editsPerMessage

module.exports = class RoomEdits {
  constructor(room) {
    this.room = room
  }

  _addEditRoutes() {
    // Checked on every peer since no server refuses it; the first delete that applies counts
    this.room.router.add('@capy/delete-message', async (data, context) => {
      if (
        !record.deletion(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.deletion))
      ) {
        return
      }
      if (await context.view.get('@capy/deletions', { id: data.id })) return
      const del = {
        id: data.id,
        key: data.key,
        at: data.at,
        proof: data.proof,
        writer: context.from
      }
      const message = await context.view.get('@capy/messages', { id: data.id })
      if (message) {
        if (await this._mayDelete(context.view, message, del)) {
          await this._tombstone(context.view, message, del)
        }
        return
      }
      if (await readRow(context.view, '@capy/pending-deletes', { id: data.id, key: data.key })) {
        return
      }
      if ((await counted(context.view, PENDING)) >= MAX_PENDING) return
      await context.view.insert('@capy/pending-deletes', del)
      await bump(context.view, PENDING, 1)
    })
    // The newest edit wins by number, then time, then lowest box hash, the same on every device
    this.room.router.add('@capy/edit-message', async (data, context) => {
      if (
        !record.edit(data) ||
        !(await this.room.messages._signedBy(context.view, data, signable.edit))
      ) {
        return
      }
      const view = context.view
      const { id, key, n, at, box, proof, wrapped } = data
      const edit = { id, key, n, at, box, proof, wrapped, writer: context.from, copies: null }
      const message = await view.get('@capy/messages', { id })
      if (message) {
        await this._applyEdit(view, message, edit)
        return
      }
      if (await readRow(view, '@capy/pending-edits', { id, n, at })) return
      if ((await counted(view, PENDING_EDITS)) >= MAX_PENDING) return
      await view.insert('@capy/pending-edits', edit)
      await bump(view, PENDING_EDITS, 1)
    })
  }

  async editMessage(id, text, { mentions, sticker, preview, inviteCard } = {}) {
    const record = await this.room.base.view.get('@capy/messages', { id })
    if (!record) throw new Error('Message not found')
    if (record.deleted) throw new Error(EDIT_DELETED)
    if (
      !this.room.identity ||
      !record.proof ||
      this.room.messages.verifyMessage(record) !== this.room.identity.hex
    ) {
      throw new Error(EDIT_NOT_YOURS)
    }
    if (!record.box || !isEditable(record.info)) throw new Error(EDIT_NONE)
    const current = await this.room.messages._editOf(id)
    const n = (current ? current.n : 0) + 1
    if (n > COUNT.editsPerMessage) throw new Error(EDIT_MAX)
    const message = this.room.messages._readable(record, current)
    if (message.locked) throw new Error(EDIT_LOCKED)
    if (message.refused) throw new Error(EDIT_NONE)
    const content = { text }
    if (mentions) content.mentions = mentions
    if (sticker) content.sticker = sticker
    if (preview) content.preview = preview
    if (inviteCard) content.inviteCard = inviteCard
    if (this.room.messageKeys._filesCoreOf(record)) {
      content.files = message.info.files || []
      const key = this.room.messageKeys._filesKey(id)
      if (key) content.media = b4a.toString(key, 'hex')
    }
    // Cleared before the new secret goes in, so peers see the new block announced on its own
    if (this.room.keybox) {
      this.room.clips._giveBack({
        main: await this.room.messageKeys._clearReplaced(record, current ? current.copies : [])
      })
    }
    const secret = newSecret()
    const at = nextAt(current)
    const box = seal(content, secret, this.room.messageKeys._editAad(id, n))
    const keyId = editKeyId({ id, n, at, box })
    // -1: nobody to wrap it to, or a secure room with no key box
    const wrapped = (this.room.keybox ? await this.room.keybox.wrap(keyId, secret) : null) ?? -1
    const edit = this.room.meetings._sign({ id, n, at, box, wrapped }, 'edit')
    await this.room.keys.set(keyId, secret)
    try {
      await this.room._append(Dispatch.encode('@capy/edit-message', edit))
    } catch (err) {
      await this.room.keys.drop([keyId])
      throw err
    }
    this.room.emit('keys', [{ id: keyId, secret }])
    await this.room.base.update()
    return { n, at }
  }

  async _mayEdit(view, message, key) {
    if (message.deleted || !message.box || !message.proof || !isEditable(message.info)) {
      return false
    }
    if (this.room.messages.verifyMessage(message) !== b4a.toString(key, 'hex')) return false
    if (await mutedIn(view, key)) return false
    return !(await bannedIn(view, key))
  }

  // copies: where each replaced edit's secret was wrapped, so each device clears its own
  async _applyEdit(view, message, edit) {
    if (!(await this._mayEdit(view, message, edit.key))) return
    const current = await readRow(view, '@capy/edits', { id: message.id })
    if (current && !newerEdit(edit, current)) return
    const changes = 'edits/' + message.id
    if ((await counted(view, changes)) >= EDIT_CHANGES) return
    if (!(await another(view, 'edits', edit.key))) return
    await bump(view, changes, 1)
    const copies = current ? current.copies : []
    if (edit.wrapped >= 0) {
      copies.push({
        writer: b4a.toString(edit.writer, 'hex'),
        wrapped: edit.wrapped,
        key: editKeyId(edit)
      })
    }
    await view.insert('@capy/edits', { ...edit, copies })
    await bump(view, EDITED, 1)
  }

  async _resolvePendingEdits(view, id) {
    const range = { gte: { id }, lte: { id } }
    const waiting = await view.find('@capy/pending-edits', range).toArray()
    if (waiting.length === 0) return
    const message = await view.get('@capy/messages', { id })
    for (const edit of waiting) {
      await view.delete('@capy/pending-edits', edit)
      await this._applyEdit(view, message, edit)
    }
    await bump(view, PENDING_EDITS, -waiting.length)
  }

  async deleteMessage(id) {
    const record = this.room.meetings._sign({ id, at: Date.now() }, 'deletion')
    await this.room._append(Dispatch.encode('@capy/delete-message', record))
  }

  async mayDelete(id) {
    const message = await this.room.base.view.get('@capy/messages', { id })
    if (!message || message.deleted || !this.room.identity) return false
    const del = { key: this.room.identity.key, writer: this.room.base.local.key }
    return await this._mayDelete(this.room.base.view, message, del)
  }

  // early: a delete that came before its message, which only the author or the owner make count
  async _mayDelete(view, message, del, { early = false } = {}) {
    const author = message.proof ? this.room.messages.verifyMessage(message) : null
    if (author !== null && author === b4a.toString(del.key, 'hex')) return true
    if (author === null && message.info.from === b4a.toString(del.writer, 'hex')) return true
    const role = await roleIn(view, del.key)
    return early ? role === 'owner' : may.delete(role)
  }

  async _tombstone(view, message, del) {
    const info = message.info
    const kept = { at: info.at, from: info.from }
    if (typeof info.media === 'string') kept.media = info.media
    if (typeof info.big === 'string') kept.big = info.big
    if (info.clip === true) kept.clip = true
    if (typeof info.thread === 'string') kept.thread = info.thread
    if (Number.isSafeInteger(info.wrapped)) kept.wrapped = info.wrapped
    const files = !message.box && Array.isArray(info.files) ? info.files : []
    const blobs = files
      .map((file) => file?.blob)
      .filter(isBlob)
      .map(rangeOf)
    if (blobs.length > 0) kept.blobs = blobs
    const edit = await readRow(view, '@capy/edits', { id: message.id })
    if (edit) {
      if (edit.copies.length > 0) kept.edits = edit.copies
      await view.delete('@capy/edits', { id: message.id })
    }
    const author = message.proof ? this.room.messages.verifyMessage(message) : null
    const deleted = { by: b4a.toString(del.key, 'hex'), at: del.at, author }
    const record = { id: message.id, text: '', info: kept, proof: null, box: null, deleted }
    await view.insert('@capy/messages', record)
    await view.insert('@capy/deletions', del)
    await bump(view, DELETED, 1)
    // Its question and options were in the box, shredded with its key
    if (info.poll !== undefined) await votes.dropBallot(view, votes.POLL + message.id)
  }

  // Deleted one by one by id, so nothing big stays in memory however many there are
  async _purge(view, purge, writer) {
    const target = b4a.toString(purge.target, 'hex')
    const writers = new Set(
      (await writersIn(view, purge.target)).map((key) => b4a.toString(key, 'hex'))
    )
    const ids = []
    for await (const message of view.find('@capy/messages', {})) {
      if (message.deleted || isLineInfo(message.info)) continue
      const signer = writers.has(message.info.from) ? target : this.room.messages._signerOf(message)
      if (signer === target) ids.push(message.id)
    }
    const { key, at, proof } = purge
    for (const id of ids) {
      const message = await view.get('@capy/messages', { id })
      await this._tombstone(view, message, { id, key, at, proof, writer })
    }
  }

  // A role taken back takes its reach too, so a purge counts only while its signer may still ban
  async _purgedLate(view, message, from) {
    if (!(await view.findOne('@capy/purges', {}))) return
    if (await view.get('@capy/deletions', { id: message.id })) return
    const device =
      (await readRow(view, '@capy/claims', { key: from })) ||
      (await view.get('@capy/writers', { key: from }))
    const signer = this.room.messages._signerOf(message)
    const when = Number(message.id.slice(0, 15))
    for (const who of [device?.identity, signer && b4a.from(signer, 'hex')]) {
      if (!who) continue
      const purge = await view.get('@capy/purges', { target: who })
      if (!purge || when > purge.upTo || !(await maysBan(view, purge.key, who))) continue
      const { key, at, proof } = purge
      await this._tombstone(view, message, { id: message.id, key, at, proof, writer: null })
      return
    }
  }

  async _resolvePending(view, message) {
    const range = { gte: { id: message.id }, lte: { id: message.id } }
    const waiting = await view.find('@capy/pending-deletes', range).toArray()
    if (waiting.length === 0) return
    let done = false
    for (const del of waiting) {
      await view.delete('@capy/pending-deletes', del)
      // Only a modified app writes a delete early, so it never counts by a role
      if (done || !(await this._mayDelete(view, message, del, { early: true }))) continue
      await this._tombstone(view, message, del)
      done = true
    }
    await bump(view, PENDING, -waiting.length)
  }
}

function newerEdit(edit, current) {
  if (edit.n !== current.n) return edit.n > current.n
  if (edit.at !== current.at) return edit.at > current.at
  return b4a.compare(crypto.hash(edit.box), crypto.hash(current.box)) < 0
}

function rangeOf({ key, blockOffset, blockLength, byteOffset, byteLength }) {
  return { key, blockOffset, blockLength, byteOffset, byteLength }
}
