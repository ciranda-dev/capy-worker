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
      // No newline in the id, so the signature over the id and the text can't be cut elsewhere
      if (!record.message(data)) return
      const media = data.info?.files || data.info?.clip || data.info?.media || data.info?.big
      if (media && (await isSecure(context.view))) return
      if (data.info?.big !== undefined && (!data.box || data.info.media !== undefined)) return
      if (!isMessageInfo(data.info)) return
      // Lines like someone left or the room renamed are written by apply alone, never posted
      if (isLineInfo(data.info)) return
      if (await this._silenced(context.view, context.from, data)) return
      if (data.proof && (await this._fromRevoked(context.view, data))) return
      // The first message with an id wins, so a reused id never replaces or revives one
      if (await context.view.get('@capy/messages', { id: data.id })) return
      // A poll must be sealed and signed, and never in a secure room
      if (data.info.poll !== undefined && !(await this.room.votes._pollTakes(context.view, data))) {
        return
      }
      const from = b4a.toString(context.from, 'hex')
      const message = { ...data, info: { ...data.info, from }, deleted: null }
      if (message.box) {
        // The first message that names a core of files keeps it
        if (!(await claimMedia(context.view, message))) {
          delete message.info.media
          delete message.info.big
        }
        await bump(context.view, SEALED, 1)
      }
      await context.view.insert('@capy/messages', message)
      await this.room.edits._resolvePending(context.view, message)
      await this.room.edits._purgedLate(context.view, message, context.from)
      // A delete that waited for the poll may have taken it at once
      if (message.info.poll !== undefined) {
        const kept = await context.view.get('@capy/messages', { id: message.id })
        if (!kept.deleted) await votes.pollLanded(context.view, kept)
      }
      await this.room.edits._resolvePendingEdits(context.view, message.id)
    })
    // The first that applies is kept; one for a missing or deleted message counts for nothing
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
      // Any member can pin for everyone; an older change never replaces a newer one
      if (!record.pin(data) || !(await this._signedBy(context.view, data, signable.pin))) {
        return
      }
      if (!(await context.view.get('@capy/messages', { id: data.id }))) return
      const current = await context.view.get('@capy/pins', { id: data.id })
      if (!replaces(current, data)) return // a tie goes to the later one in the log
      await context.view.insert('@capy/pins', data)
    })
    // One device puts at most MAX_REACTIONS emoji on a message, whatever identity signs them
    this.room.router.add('@capy/set-reaction', async (data, context) => {
      if (
        !isReactionRecord(data) ||
        !(await this._signedBy(context.view, data, signable.reaction))
      ) {
        return
      }
      if (!(await context.view.get('@capy/messages', { id: data.id }))) return
      // Someone muted puts none on, but may take theirs back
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

  // Ids start with the send time so the view pages by id; the secret never enters the log
  async addMessage(text, info, { draft = null, sealed = null } = {}) {
    const id = String(info.at).padStart(15, '0') + '-' + b4a.toString(crypto.randomBytes(4), 'hex')
    const { files, preview, inviteCard, ...clear } = info
    const secret = draft ? draft.secret : newSecret()
    if (draft) clear[draft.big ? 'big' : 'media'] = draft.key
    // A big file's caption and file sit apart from what older apps read
    const content = draft?.big ? bigBox(text, files?.[0]) : files ? { text, files } : { text }
    if (preview) content.preview = preview
    if (inviteCard) content.inviteCard = inviteCard
    if (sealed) Object.assign(content, sealed)
    const box = seal(content, secret, this.room.messageKeys._aad(id))
    // Where the wrapped copies are is part of what the message signs
    const wrapped = this.room.keybox ? await this.room.keybox.wrap(id, secret) : null
    if (wrapped !== null) clear.wrapped = wrapped
    const proof = this.room.identity
      ? this.room.identity.sign(signable.sealed(this.room.hex, id, clear, box))
      : null
    await this.room.keys.set(id, secret)
    const record = { id, text: '', info: clear, proof, box }
    // An append resolves with the writer's length, so the message's block is the one before
    const length = await this.room._append(Dispatch.encode('@capy/add-message', record))
    this.room.emit('keys', [{ id, secret }])
    // The one place a chat message is written, so each push is sent once
    this.room.emit('posted', id, length - 1)
    return id
  }

  // Sealed ones opened, `locked` while the secret isn't here, a deleted one only `deleted`
  async getMessage(id) {
    const record = await this.room.base.view.get('@capy/messages', { id })
    const message = this._readable(record, await this._editOf(id))
    return (await this._cardsShown([message]))[0]
  }

  // One dated more than an hour ahead of this clock waits until then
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

  // The clock only moves forward, so two changes in one millisecond stay in order
  async setReaction(id, emoji, on) {
    this.room._clock = Math.max(Date.now(), (this.room._clock || 0) + 1)
    const record = this.room.meetings._sign({ id, emoji, on, at: this.room._clock }, 'reaction')
    await this.room._append(Dispatch.encode('@capy/set-reaction', record))
  }

  // From the id `since` on, taken back ones included (`on` false)
  async getReactions(since = '') {
    return await this.room.base.view.find('@capy/reactions', { gte: { id: since } }).toArray()
  }

  async getMyReactions(id) {
    const records = await this.room.base.view.find('@capy/reactions', { gte: { id }, lte: { id } })
    return (await records.toArray()).filter(
      (record) => record.on && b4a.equals(record.key, this.room.identity.key)
    )
  }

  // Newer than the room's change, whatever another device's clock said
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

  // A preview a modified app wrote wrong is dropped and the message kept
  _readable(message, edit = null) {
    if (!message || !message.box || message.deleted) return message
    const info = { ...message.info }
    delete info.files // a sealed message's files are in its box
    delete info.preview
    if (edit) return this._editedReadable(message, info, edit)
    const opened = this.room.messageKeys._contentOf(message)
    if (opened === null) return { ...message, info, locked: true }
    const content = typeof info.big === 'string' ? boxOf(opened) : opened
    // Apply can't read a box to cap its text, so every device caps it once it opens it
    if (typeof content.text !== 'string' || content.text.length > TEXT.message.max) {
      const { clip, kind, sticker, mentions, big, ...rest } = info
      return { ...message, text: '', info: rest, sealed: true, refused: 'long' }
    }
    if (Array.isArray(content.files) && !this.room.secure) info.files = content.files
    const readable = { ...message, text: content.text, info, sealed: true }
    const preview = this.room.secure ? null : previewOf(content.preview, content.text)
    if (preview) readable.preview = preview
    // from opened, not content: boxOf drops inviteCard from a big file's box
    const inviteCard = inviteCardOf(opened.inviteCard, content.text)
    if (inviteCard) readable.inviteCard = inviteCard
    const poll = info.poll === undefined ? null : votes.pollOf(content, info)
    if (poll) readable.poll = poll
    return readable
  }

  // Reads as the newest edit's box; what the message signed stays in `info` for verifyMessage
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

  // `messages` are _readable's own objects, so deleting from them is safe
  async _cardsShown(messages) {
    for (const message of messages) {
      if (!message?.preview) continue
      const removed = await this.room.base.view.get('@capy/hidden-previews', { id: message.id })
      if (removed || this.room.hidden.has(message.id)) delete message.preview
    }
    return messages
  }

  // Counts only from someone who may delete the message, as apply checks on every peer
  async removePreview(id) {
    const record = this.room.meetings._sign({ id, at: Date.now() }, 'hidePreview')
    await this.room._append(Dispatch.encode('@capy/hide-preview', record))
  }

  async hidePreviewHere(id) {
    await this.room.hidden.add(id, [])
  }

  // An edited message's text waits for its newest edit's secret, any other's for its own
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

  // Muted by the identity its device is, or by the identity that signed it
  async _silenced(view, from, message) {
    if (!(await anyMute(view))) return false
    const device =
      (await readRow(view, '@capy/claims', { key: from })) ||
      (await view.get('@capy/writers', { key: from }))
    if (device && (await mutedIn(view, device.identity))) return true
    const signer = message.proof ? this.verifyMessage(message) : null
    return signer !== null && (await mutedIn(view, b4a.from(signer, 'hex')))
  }

  // signedIn also refuses a lineage the room keeps revoked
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
