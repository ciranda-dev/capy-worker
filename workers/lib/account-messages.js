// Account's methods for a room's messages: sending, editing, reactions, deletes, receipts and pins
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

const PAGE = 100 // older messages per page when the view scrolls up
const WANTED = 200 // locked messages on screen whose keys the view asks for at once

module.exports = class AccountMessages {
  constructor(account) {
    this.account = account
  }

  // Info: { at }, and what it replies to, mentions or is ({ reply, mentions, sticker },
  // actions.extrasOf). Resolves with the message's id
  // A link's preview goes in the message's box, checked as every device reads it, and
  // only where previews may be: one that doesn't check out is left out and the message goes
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

  // Edits one of this identity's messages (Room#editMessage): what it says, who it mentions,
  // the sticker it is and its link's card (checked as a message's is), never what it replies
  // to or its thread. A message with files may lose its caption (an empty text). Apply checks it
  // again on every device; nobody is notified of it. Resolves with { n, at }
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

  // { preview } for a message's box when the view sent one that checks out in a room that may
  // show it (not a secure one), and nothing otherwise
  _previewFor(room, preview, text) {
    if (preview === undefined || room.secure) return {}
    const checked = previewOf(preview, text)
    return checked ? { preview: checked } : {}
  }

  // { inviteCard } for a message's box when its text holds the invite of a room this identity is
  // in and that is open here: the room's name and photo, which the people reading it can't get.
  // Never a secure room's: its name would outlive it in this room's log
  async _inviteCardFor(text) {
    const invite = inviteIn(text)
    if (!invite || isSecureInvite(invite)) return {}
    try {
      const room = this.account.rooms.get(await this.account.roomList._roomOf(inviteTopic(invite)))
      if (!room?.opened) return {}
      const [{ name }, photo] = await Promise.all([room.getRoomInfo(), room.details.getPhoto()])
      const inviteCard = { invite, name }
      if (photo) inviteCard.photo = b4a.toString(photo, 'base64')
      return { inviteCard }
    } catch {
      return {} // its info not here yet, or the room closing meanwhile: the message goes plain
    }
  }

  // The card of a link typed in a room's composer: { url, title, description,
  // siteName, image: { type, base64 } | null }, made by this device's worker, or null when the
  // switch is off, the room is a secure one (it lets nothing out), or there is none. The view
  // makes the picture a small WebP before it sends the message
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

  // The page of messages before the message id `before`, for a view that scrolled up. The
  // reactions pushed from then on cover it too
  async getOlder(roomId, before) {
    if (typeof before !== 'string') throw new Error('before must be a message id')
    const room = this.account.roomOpen._room(roomId)
    const live = this.account._live.get(roomId)
    const messages = await room.messages.getMessages({ before, limit: PAGE })
    askLocked(room, messages)
    if (messages.length > 0 && holds(live, messages[0].id)) live.push()
    // Not from someone you blocked
    const blocked = this.account.contactBook._blocked()
    return (await this._views(room, messages)).filter((view) => !blocked.has(view.from))
  }

  // Messages the view still shows locked, on screen: their keys go first in the room's
  // next round, unless a round asked for them in the last 30 s (keyrounds.js). A room that isn't
  // open here (or still opening: no presence yet) asks nothing
  // an edited one's is its newest edit's key (room.messages.keyIdsOf)
  async wantKeys(roomId, ids) {
    const live = this.account._live.get(roomId)
    if (!live?.asking || !Array.isArray(ids)) return
    const wanted = await live.room.messages.keyIdsOf(ids.slice(0, WANTED).filter(isMessageId))
    live.room.messageKeys.wantKeys(wanted)
    live.asking.want(wanted)
  }

  // Messages as the view shows them, each reply with what it quotes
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

  // Put an emoji on a message, or take it back. Signed, so it needs an identity; one
  // device reacts with up to MAX_REACTIONS different emoji on a message
  async setReaction(roomId, messageId, emoji, on) {
    if (!isMessageId(messageId)) throw new Error('messageId must be a message id')
    if (!isReactionEmoji(emoji)) throw new Error('emoji must be one emoji')
    if (typeof on !== 'boolean') throw new Error('on must be true or false')
    const room = this.account.roomOpen._room(roomId)
    if (!this.account.identity) throw new Error('Reacting needs an identity')
    if (on) await this.account.roomOpen._posting(roomId) // taking one back is no post
    if (!(await room.getMessage(messageId))) throw new Error('Message not found')
    const mine = await room.messages.getMyReactions(messageId)
    if (on && mine.length >= MAX_REACTIONS && !mine.some((record) => record.emoji === emoji)) {
      throw new Error(`A message takes up to ${MAX_REACTIONS} of your reactions`)
    }
    await room.messages.setReaction(messageId, emoji, on)
  }

  // The reactions on the messages the view holds: the newest LATEST and the pages it asked for
  async getReactions(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (live.oldest === null) return {}
    return reactionsView(await live.room.messages.getReactions(live.oldest), this.account.me)
  }

  // Deletes a message for everyone: its author's or, for the room's owner, anyone's, and
  // for its admins and moderators too. Apply checks it again on every device
  async deleteMessage(roomId, messageId) {
    if (typeof messageId !== 'string') throw new Error('messageId must be a message id')
    const room = this.account.roomOpen._room(roomId)
    if (!this.account.identity) throw new Error('Deleting needs an identity')
    if (!(await room.edits.mayDelete(messageId))) {
      throw new Error('Only its author, the room’s owner, an admin or a moderator can delete it')
    }
    await room.edits.deleteMessage(messageId)
  }

  // "Free up space on this device" (the Remove from this device, Keet's Clear cache): a
  // message's files here are cleared, anyone's, yours too and stay cleared, after a
  // restart too, until restoreFiles. The view hears the message again (removedHere). Resolves
  // with { blocks } cleared
  async removeFiles(roomId, messageId) {
    const room = this.account.roomOpen._keeping(roomId)
    // What it clears goes to the stores' reclaims (onfreed, a big file's own), which
    // run now rather than in a while; the answer says how much this disk's stores shrank since
    // (null: nothing measures it)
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

  // A sent message's link preview. Remove: for everyone, as whoever may delete the
  // message (its author, the room's owner, an admin or a moderator); the message stays. Hide:
  // on this device only, anyone's, after a restart too. Either way the card is in the message's
  // sealed box, so nothing else is needed: it isn't shown any more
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

  // "Download again": the files of a message cleared here come back from a peer that has
  // them, or it rejects and they stay cleared. Resolves with { blocks, length }
  async restoreFiles(roomId, messageId) {
    const room = this.account.roomOpen._keeping(roomId)
    const got = await room.space.restoreLocal(messageId)
    await this._pushMessage(roomId, room, messageId)
    return got
  }

  // A message the view asked about, as it reads now (an older page's too, which the view has
  // but live.sent doesn't name)
  async _pushMessage(roomId, room, messageId) {
    const views = await this._views(room, [await room.getMessage(messageId)])
    this.account.emit('messages-changed', roomId, views)
  }

  // How much of a message's files this device holds: { blocks, length }
  async getFileSpace(roomId, messageId) {
    return await this.account.roomOpen._keeping(roomId).space.fileSpace(messageId)
  }

  // You read your safety code with someone in a secure room aloud, and it matched (or not).
  // Kept with the room, which keeps it until it's erased. Resolves once it's on disk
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

  // The other members' newest read message; nothing with my own receipts off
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

  // The other members' "this device has your messages up to here". It says the app has
  // the message, not that anyone read it, so it doesn't follow the read receipts switch; it
  // does follow online status (see readState._noteDelivered). No time is in it, or kept anywhere
  async getDelivered(roomId) {
    const room = this.account.roomOpen._room(roomId)
    const delivered = {}
    for (const record of await room.people.getDelivereds()) {
      const key = b4a.toString(record.key, 'hex')
      if (key !== this.account.me) delivered[key] = record.until
    }
    return delivered
  }

  // Pin or unpin a message for everyone in the room. It's signed, so it needs an identity
  async pin(roomId, messageId, pinned) {
    if (typeof messageId !== 'string') throw new Error('messageId must be a message id')
    if (typeof pinned !== 'boolean') throw new Error('pinned must be true or false')
    const room = this.account.roomOpen._room(roomId)
    if (!this.account.identity) throw new Error('Pinning needs an identity')
    await room.messages.setPin(messageId, pinned)
  }

  // The pinned messages, the most recently pinned first, with what the view needs to show
  // one that isn't loaded: { id, text, from, at, by (who pinned it), pinnedAt }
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
