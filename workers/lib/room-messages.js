const { readRow } = require('./rows')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const { bigBox, boxOf } = require('./files')
const Dispatch = require('../../spec/dispatch')
const { verify, signable } = require('./identity')
const { signedIn, revokedIn } = require('./lineage')
const { newSecret, seal, editKeyId } = require('./shred')
const {
  MAX_REACTIONS,
  isMessageInfo,
  signedExtras,
  isReactionRecord,
  isSticker,
  mentionsOf
} = require('./actions')
const { previewOf } = require('./linkpreview')
const { inviteCardOf } = require('./invitecard')
const { record, replaces, nextAt, latestId } = require('./checks')
const votes = require('./votes')
const { TEXT } = require('./limits')
const {
  SEALED,
  HIDDEN,
  EDITED,
  CORE_KEY,
  mutedIn,
  deviceMutedIn,
  isLineInfo,
  isSecure,
  latest,
  counted,
  bump
} = require('./room-view')

module.exports = class RoomMessages {
  constructor(room) {
    this.room = room
  }

  _addMessageRoutes() {
    this.room.router.add('@capy/add-message', async (data, context) => {
      // no newline in the id, so the signature over the id and the text can't be cut elsewhere
      if (!record.message(data)) return
      const media = data.info?.files || data.info?.clip || data.info?.media || data.info?.big
      if (media && (await isSecure(context.view))) return
      if (data.info?.big !== undefined && (!data.box || data.info.media !== undefined)) return
      if (!isMessageInfo(data.info)) return
      if (isLineInfo(data.info)) return
      if (await this._silenced(context.view, context.from, data)) return
      if (data.proof && (await this._fromRevoked(context.view, data))) return
      if (await context.view.get('@capy/messages', { id: data.id })) return
      if (data.info.poll !== undefined && !(await this.room.votes._pollTakes(context.view, data))) {
        return
      }
      const from = b4a.toString(context.from, 'hex')
      const message = { ...data, info: { ...data.info, from }, deleted: null }
      if (message.box) {
        if (!(await claimMedia(context.view, message))) {
          delete message.info.media
          delete message.info.big
        }
        await bump(context.view, SEALED, 1)
      }
      await context.view.insert('@capy/messages', message)
      await this.room.comments._noteMessage(context.view, message)
      await this.room.edits._resolvePending(context.view, message)
      await this.room.edits._purgedLate(context.view, message, context.from)
      if (message.info.poll !== undefined) {
        const kept = await context.view.get('@capy/messages', { id: message.id })
        if (!kept.deleted) await votes.pollLanded(context.view, kept)
      }
      await this.room.edits._resolvePendingEdits(context.view, message.id)
    })
    this.room.router.add('@capy/hide-preview', async (data, context) => {
      if (
        !record.deletion(data) ||
        !(await this._signedBy(context.view, data, signable.hidePreview))
      ) {
        return
      }
      if (await context.view.get('@capy/hidden-previews', { id: data.id })) return
      const message = await context.view.get('@capy/messages', { id: data.id })
      if (!message || message.deleted) return
      const hide = {
        id: data.id,
        key: data.key,
        at: data.at,
        proof: data.proof,
        writer: context.from
      }
      if (!(await this.room.edits._mayDelete(context.view, message, hide))) return
      await context.view.insert('@capy/hidden-previews', hide)
      await bump(context.view, HIDDEN, 1)
    })
    this.room.router.add('@capy/set-pin', async (data, context) => {
      if (!record.pin(data) || !(await this._signedBy(context.view, data, signable.pin))) {
        return
      }
      if (!(await context.view.get('@capy/messages', { id: data.id }))) return
      const current = await context.view.get('@capy/pins', { id: data.id })
      if (!replaces(current, data)) return
      await context.view.insert('@capy/pins', data)
    })
    this.room.router.add('@capy/set-reaction', async (data, context) => {
      if (
        !isReactionRecord(data) ||
        !(await this._signedBy(context.view, data, signable.reaction))
      ) {
        return
      }
      if (!(await context.view.get('@capy/messages', { id: data.id }))) return
      if (data.on && (await mutedIn(context.view, data.key))) return
      const { id, emoji, key } = data
      const current = await context.view.get('@capy/reactions', { id, emoji, key })
      if (current ? current.at >= data.at : !data.on) return
      if (
        data.on &&
        !current?.on &&
        (await reactionsBy(context.view, id, context.from)) >= MAX_REACTIONS
      ) {
        return
      }
      await context.view.insert('@capy/reactions', { ...data, writer: context.from })
    })
  }

  async addMessage(text, info, { draft = null, sealed = null } = {}) {
    const id = String(info.at).padStart(15, '0') + '-' + b4a.toString(crypto.randomBytes(4), 'hex')
    const { files, preview, inviteCard, ...clear } = info
    const secret = draft ? draft.secret : newSecret()
    if (draft) clear[draft.big ? 'big' : 'media'] = draft.key
    const content = draft?.big ? bigBox(text, files?.[0]) : files ? { text, files } : { text }
    if (preview) content.preview = preview
    if (inviteCard) content.inviteCard = inviteCard
    if (sealed) Object.assign(content, sealed)
    const box = seal(content, secret, this.room.messageKeys._aad(id))
    const wrapped = this.room.keybox ? await this.room.keybox.wrap(id, secret) : null
    if (wrapped !== null) clear.wrapped = wrapped
    const proof = this.room.identity
      ? this.room.identity.sign(signable.sealed(this.room.hex, id, clear, box))
      : null
    await this.room.keys.set(id, secret)
    const record = { id, text: '', info: clear, proof, box }
    const length = await this.room._append(Dispatch.encode('@capy/add-message', record))
    this.room.emit('keys', [{ id, secret }])
    // a voice comment on a call is no chat message: its call's card says it came
    if (clear.comment === undefined) this.room.emit('posted', id, length - 1)
    return id
  }

  async getMessage(id) {
    const record = await this.room.base.view.get('@capy/messages', { id })
    const message = this._readable(record, await this._editOf(id))
    return (await this._cardsShown([message]))[0]
  }

  async getMessages({ before = null, limit = 100 } = {}) {
    const latest = latestId()
    const query = { lt: { id: before === null || before > latest ? latest : before } }
    const newest = await this.room.base.view
      .find('@capy/messages', query, { reverse: true, limit })
      .toArray()
    const edits = await this._editsFor(newest)
    const readable = newest
      .reverse()
      .map((message) => this._readable(message, edits.get(message.id)))
    return await this._cardsShown(readable)
  }

  async setReaction(id, emoji, on) {
    this.room._clock = Math.max(Date.now(), (this.room._clock || 0) + 1)
    const record = this.room.meetings._sign({ id, emoji, on, at: this.room._clock }, 'reaction')
    await this.room._append(Dispatch.encode('@capy/set-reaction', record))
  }

  async getReactions(since = '') {
    return await this.room.base.view.find('@capy/reactions', { gte: { id: since } }).toArray()
  }

  async getMyReactions(id) {
    const records = await this.room.base.view.find('@capy/reactions', { gte: { id }, lte: { id } })
    return (await records.toArray()).filter(
      (record) => record.on && b4a.equals(record.key, this.room.identity.key)
    )
  }

  async setPin(id, pinned) {
    const current = await this.room.base.view.get('@capy/pins', { id })
    const record = { id, pinned, key: this.room.identity.key, at: nextAt(current) }
    record.proof = this.room.identity.sign(signable.pin(this.room.hex, record))
    await this.room._append(Dispatch.encode('@capy/set-pin', record))
  }

  async getPins() {
    const pins = await this.room.base.view.find('@capy/pins', {}).toArray()
    return pins.filter((pin) => pin.pinned).sort((a, b) => b.at - a.at)
  }

  verifyMessage(message) {
    const data = this._messageSignable(message)
    if (!b4a.isBuffer(message.proof)) return null
    const known = this.room._signers.get(message.id)
    if (known && known.data === data && b4a.equals(known.proof, message.proof)) return known.signer
    const signer = verify(message.proof, data)
    if (this.room._signers.size >= this.room.signersKept) {
      this.room._signers.delete(this.room._signers.keys().next().value)
    }
    this.room._signers.set(message.id, { proof: message.proof, data, signer })
    return signer
  }

  _messageSignable(message) {
    if (message.box) {
      const { from, files, ...info } = message.info
      return signable.sealed(this.room.hex, message.id, info, message.box)
    }
    const { id, text, info } = message
    return signable.message(this.room.hex, id, text, signedExtras(info))
  }

  async _fromRevoked(view, message) {
    const signed = this._messageSignable(message)
    const signer = verify(message.proof, signed)
    return (
      signer !== null && (await revokedIn(view, message.proof, signed, b4a.from(signer, 'hex')))
    )
  }

  _signerOf(message) {
    return message.proof ? this.verifyMessage(message) : null
  }

  _readable(message, edit = null) {
    if (!message || !message.box || message.deleted) return message
    const info = { ...message.info }
    delete info.files
    delete info.preview
    if (edit) return this._editedReadable(message, info, edit)
    const opened = this.room.messageKeys._contentOf(message)
    if (opened === null) return { ...message, info, locked: true }
    const content = typeof info.big === 'string' ? boxOf(opened) : opened
    if (typeof content.text !== 'string' || content.text.length > TEXT.message.max) {
      const { clip, kind, sticker, mentions, big, ...rest } = info
      return { ...message, text: '', info: rest, sealed: true, refused: 'long' }
    }
    if (Array.isArray(content.files) && !this.room.secure) info.files = content.files
    const readable = { ...message, text: content.text, info, sealed: true }
    const preview = this.room.secure ? null : previewOf(content.preview, content.text)
    if (preview) readable.preview = preview
    const inviteCard = inviteCardOf(opened.inviteCard, content.text)
    if (inviteCard) readable.inviteCard = inviteCard
    const poll = info.poll === undefined ? null : votes.pollOf(content, info)
    if (poll) readable.poll = poll
    return readable
  }

  _editedReadable(message, info, edit) {
    const keyId = editKeyId(edit)
    const edited = { at: edit.at, n: edit.n }
    const content = this.room.messageKeys._editContentOf(edit, keyId)
    if (content === null) return { ...message, info, locked: true, keyId, edited }
    if (content.text.length > TEXT.message.max) {
      const { sticker, mentions, big, ...rest } = info
      return { ...message, text: '', info: rest, sealed: true, refused: 'long', edited }
    }
    const extras = {}
    const files = this.room.messageKeys._filesCoreOf(message)
    const mentions = mentionsIn(content.mentions, content.text)
    if (mentions) extras.mentions = mentions
    if (!files && isSticker(content.sticker)) extras.sticker = content.sticker
    if (files && Array.isArray(content.files)) info.files = content.files
    const readable = { ...message, text: content.text, info, sealed: true, edited, extras }
    const preview = this.room.secure ? null : previewOf(content.preview, content.text)
    if (preview) readable.preview = preview
    const inviteCard = inviteCardOf(content.inviteCard, content.text)
    if (inviteCard) readable.inviteCard = inviteCard
    return readable
  }

  async _cardsShown(messages) {
    for (const message of messages) {
      if (!message?.preview) continue
      const removed = await this.room.base.view.get('@capy/hidden-previews', { id: message.id })
      if (removed || this.room.hidden.has(message.id)) delete message.preview
    }
    return messages
  }

  async removePreview(id) {
    const record = this.room.meetings._sign({ id, at: Date.now() }, 'hidePreview')
    await this.room._append(Dispatch.encode('@capy/hide-preview', record))
  }

  async hidePreviewHere(id) {
    await this.room.hidden.add(id, [])
  }

  async keyIdsOf(ids) {
    const keyIds = []
    for (const id of ids) {
      const edit = await this._editOf(id)
      keyIds.push(edit ? editKeyId(edit) : id)
    }
    return keyIds
  }

  async _editOf(id) {
    if ((await counted(this.room.base.view, EDITED)) === 0) return null
    return await readRow(this.room.base.view, '@capy/edits', { id })
  }

  async _editsFor(records) {
    const found = new Map()
    if ((await counted(this.room.base.view, EDITED)) === 0) return found
    for (const record of records) {
      const edit = await readRow(this.room.base.view, '@capy/edits', { id: record.id })
      if (edit) found.set(record.id, edit)
    }
    return found
  }

  async _silenced(view, from, message) {
    if (!(await anyMute(view))) return false
    if (await deviceMutedIn(view, from)) return true
    const signer = message.proof ? this.verifyMessage(message) : null
    return signer !== null && (await mutedIn(view, b4a.from(signer, 'hex')))
  }

  async _signedBy(view, data, kind) {
    return await signedIn(view, data.proof, kind(this.room.hex, data), data.key)
  }
}

async function anyMute(view) {
  for await (const mute of view.find('@capy/mutes', {})) if (mute.muted) return true
  return false
}

function mentionsIn(mentions, text) {
  if (mentions === undefined) return null
  try {
    return mentionsOf(mentions, text)
  } catch {
    return null
  }
}

async function claimMedia(view, message) {
  const key = message.info.big ?? message.info.media
  if (key === undefined) return true
  if (typeof key !== 'string' || !CORE_KEY.test(key)) return false
  if (await view.get('@capy/media', { key })) return false
  await view.insert('@capy/media', { key, id: message.id })
  return true
}

async function reactionsBy(view, id, writer) {
  const records = await view.find('@capy/reactions', { gte: { id }, lte: { id } }).toArray()
  return records.filter((record) => record.on && b4a.equals(record.writer, writer)).length
}
