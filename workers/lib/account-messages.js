const b4a = require('b4a')
const {
  MAX_REACTIONS,
  isMessageId,
  isReactionEmoji,
  extrasOf,
  reactionsView,
  quoteOf
} = require('./actions')
const { record } = require('./checks')
const { previewOf, urlOf } = require('./linkpreview')
const { inviteIn } = require('./invitecard')
const { isSecureInvite, inviteTopic } = require('./secure')
const { MAX_TEXT, isValidText } = require('./rules')
const { askLocked, holds, toView } = require('./account-view')
const { noop } = require('./account-store')

const PAGE = 100
const WANTED = 200

module.exports = class AccountMessages {
  constructor(account) {
    this.account = account
  }

  async addMessage(roomId, text, { preview, ...info }) {
    if (!isValidText(text)) throw new Error(`text must be 1 to ${MAX_TEXT} characters`)
    const room = await this.account.roomOpen._posting(roomId)
    const extras = extrasOf(info, text)
    return await room.messages.addMessage(text, {
      ...info,
      ...extras,
      ...this._previewFor(room, preview, text),
      ...(await this._inviteCardFor(text))
    })
  }

  async editMessage(roomId, messageId, text, { preview, mentions, sticker } = {}) {
    if (!isMessageId(messageId)) throw new Error('messageId must be a message id')
    const room = await this.account.roomOpen._posting(roomId)
    if (!this.account.identity) throw new Error('Editing needs an identity')
    const message = await room.getMessage(messageId)
    if (!message) throw new Error('Message not found')
    const files = typeof message.info.media === 'string' || typeof message.info.big === 'string'
    if (files && (typeof text !== 'string' || text.length > MAX_TEXT)) {
      throw new Error(`text must be at most ${MAX_TEXT} characters`)
    }
    if (!files && !isValidText(text)) throw new Error(`text must be 1 to ${MAX_TEXT} characters`)
    const said = files ? text.trim() : text
    const extras = extrasOf({ mentions, sticker }, said, { files })
    return await room.edits.editMessage(messageId, said, {
      ...extras,
      ...this._previewFor(room, preview, said),
      ...(await this._inviteCardFor(said))
    })
  }

  _previewFor(room, preview, text) {
    if (preview === undefined || room.secure) return {}
    const checked = previewOf(preview, text)
    return checked ? { preview: checked } : {}
  }

  async _inviteCardFor(text) {
    const invite = inviteIn(text)
    if (!invite || isSecureInvite(invite)) return {}
    try {
      const id = await this.account.roomList._roomOf(inviteTopic(invite))
      if (!this.account.roomList._open(id)) return {}
      const room = this.account._live.get(id).room
      const [{ name }, photo] = await Promise.all([room.getRoomInfo(), room.details.getPhoto()])
      const inviteCard = { invite, name }
      if (photo) inviteCard.photo = b4a.toString(photo, 'base64')
      return { inviteCard }
    } catch {
      return {}
    }
  }

  async makeLinkPreview(roomId, link) {
    const room = this.account.roomOpen._room(roomId)
    if (!this.account.privacy.linkPreviews || room.secure || !this.account.linkPreview) return null
    if (typeof link !== 'string' || !urlOf(link) || inviteIn(link)) return null
    const made = await this.account.linkPreview(link)
    if (!made) return null
    const { image, ...card } = made
    return {
      ...card,
      image: image ? { type: image.type, base64: b4a.toString(image.data, 'base64') } : null
    }
  }

  async getOlder(roomId, before) {
    if (typeof before !== 'string') throw new Error('before must be a message id')
    const room = this.account.roomOpen._room(roomId)
    const live = this.account._live.get(roomId)
    const messages = await room.messages.getMessages({ before, limit: PAGE })
    askLocked(room, messages)
    if (messages.length > 0 && holds(live, messages[0].id)) live.push()
    const blocked = this.account.contactBook._blocked()
    return (await this._views(room, messages)).filter((view) => !blocked.has(view.from))
  }

  async wantKeys(roomId, ids) {
    const live = this.account._live.get(roomId)
    if (!live?.asking || !Array.isArray(ids)) return
    const wanted = await live.room.messages.keyIdsOf(ids.slice(0, WANTED).filter(isMessageId))
    live.room.messageKeys.wantKeys(wanted)
    live.asking.want(wanted)
  }

  async _views(room, messages) {
    const views = messages.map((message) => toView(message, room, this.account.me))
    for (const view of views) {
      if (view.invite) {
        const id = await this.account.roomList._roomOf(inviteTopic(view.invite.invite)).catch(noop)
        if (id && !this.account.refused.has(id)) view.invite.room = id
      }
      if (!view.reply) continue
      const original = await room.getMessage(view.reply)
      view.quote = original ? quoteOf(toView(original, room, this.account.me)) : null
    }
    return views
  }

  async setReaction(roomId, messageId, emoji, on) {
    if (!isMessageId(messageId)) throw new Error('messageId must be a message id')
    if (!isReactionEmoji(emoji)) throw new Error('emoji must be one emoji')
    if (typeof on !== 'boolean') throw new Error('on must be true or false')
    const room = this.account.roomOpen._room(roomId)
    if (!this.account.identity) throw new Error('Reacting needs an identity')
    if (on) await this.account.roomOpen._posting(roomId)
    if (!(await room.getMessage(messageId))) throw new Error('Message not found')
    const mine = await room.messages.getMyReactions(messageId)
    if (on && mine.length >= MAX_REACTIONS && !mine.some((record) => record.emoji === emoji)) {
      throw new Error(`A message takes up to ${MAX_REACTIONS} of your reactions`)
    }
    await room.messages.setReaction(messageId, emoji, on)
  }

  async getReactions(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (live.oldest === null) return {}
    return reactionsView(await live.room.messages.getReactions(live.oldest), this.account.me)
  }

  async deleteMessage(roomId, messageId) {
    if (typeof messageId !== 'string') throw new Error('messageId must be a message id')
    const room = this.account.roomOpen._room(roomId)
    if (!this.account.identity) throw new Error('Deleting needs an identity')
    if (!(await room.edits.mayDelete(messageId))) {
      throw new Error('Only its author, the room’s owner, an admin or a moderator can delete it')
    }
    await room.edits.deleteMessage(messageId)
  }

  async removeFiles(roomId, messageId) {
    const room = this.account.roomOpen._keeping(roomId)
    const big = typeof (await room.getMessage(messageId))?.info.big === 'string'
    const reclaims = [this.account.reclaim, big ? this.account.bigFiles?.reclaim : null].filter(
      Boolean
    )
    const before = reclaims.map((reclaim) => reclaim.freedAll)
    const blocks = await room.space.removeLocal(messageId)
    await this._pushMessage(roomId, room, messageId)
    if (reclaims.length === 0) return { blocks, freed: null }
    let freed = 0
    for (let i = 0; i < reclaims.length; i++) {
      await reclaims[i].run()
      freed += reclaims[i].freedAll - before[i]
    }
    return { blocks, freed }
  }

  async removePreview(roomId, messageId) {
    if (typeof messageId !== 'string') throw new Error('messageId must be a message id')
    const room = this.account.roomOpen._room(roomId)
    if (!this.account.identity) throw new Error('Removing a preview needs an identity')
    if (!(await room.edits.mayDelete(messageId))) {
      throw new Error('Only its author, the room’s owner, an admin or a moderator can remove it')
    }
    await room.messages.removePreview(messageId)
  }

  async hidePreview(roomId, messageId) {
    if (typeof messageId !== 'string') throw new Error('messageId must be a message id')
    const room = this.account.roomOpen._room(roomId)
    if (!(await room.getMessage(messageId))) throw new Error('Message not found')
    await room.messages.hidePreviewHere(messageId)
    await this._pushMessage(roomId, room, messageId)
  }

  async restoreFiles(roomId, messageId) {
    const room = this.account.roomOpen._keeping(roomId)
    const got = await room.space.restoreLocal(messageId)
    await this._pushMessage(roomId, room, messageId)
    return got
  }

  async _pushMessage(roomId, room, messageId) {
    const views = await this._views(room, [await room.getMessage(messageId)])
    this.account.emit('messages-changed', roomId, views)
  }

  async getFileSpace(roomId, messageId) {
    return await this.account.roomOpen._keeping(roomId).space.fileSpace(messageId)
  }

  async setVerified(roomId, key, verified) {
    if (typeof key !== 'string' || typeof verified !== 'boolean') {
      throw new Error('key must be an identity key and verified true or false')
    }
    const live = this.account.roomOpen._liveOf(roomId)
    if (!live.room.secure) throw new Error('Safety codes are for secure rooms')
    const { verified: checked } = this.account._spaces.get(roomId)
    if (verified) checked.add(key)
    else checked.delete(key)
    live.push()
    await this.account.roomList._keep(roomId)
  }

  async getReceipts(roomId) {
    const room = this.account.roomOpen._room(roomId)
    if (!this.account.privacy.readReceipts) return {}
    const receipts = {}
    for (const receipt of await room.people.getReceipts()) {
      const key = b4a.toString(receipt.key, 'hex')
      if (key !== this.account.me) receipts[key] = receipt.until
    }
    return receipts
  }

  async getDelivered(roomId) {
    const room = this.account.roomOpen._room(roomId)
    const delivered = {}
    for (const record of await room.people.getDelivereds()) {
      const key = b4a.toString(record.key, 'hex')
      if (key !== this.account.me) delivered[key] = record.until
    }
    return delivered
  }

  async pin(roomId, messageId, pinned) {
    if (typeof messageId !== 'string') throw new Error('messageId must be a message id')
    if (typeof pinned !== 'boolean') throw new Error('pinned must be true or false')
    const room = this.account.roomOpen._room(roomId)
    if (!this.account.identity) throw new Error('Pinning needs an identity')
    await room.messages.setPin(messageId, pinned)
  }

  async getPins(roomId) {
    const room = this.account.roomOpen._room(roomId)
    const pins = []
    for (const pin of await room.messages.getPins()) {
      const message = toView(await room.getMessage(pin.id), room, this.account.me)
      if (message.deleted) continue
      pins.push({
        id: message.id,
        text: message.text,
        from: message.from,
        at: message.at,
        by: b4a.toString(pin.key, 'hex'),
        pinnedAt: pin.at
      })
    }
    return pins
  }
}
