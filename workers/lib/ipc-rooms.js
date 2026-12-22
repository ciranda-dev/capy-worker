const { isClipId, clipChunk, clipKindOf, clipMetaOf } = require('./rules')
const { fileStart, fileChunk, filePathOf, filesMessage, isUploadId } = require('./files')
const { extrasIn } = require('./actions')
const { photoFromView } = require('./trust')

module.exports = function roomsMessages({ session, reply }) {
  const bigStatus = async (msg) => {
    const account = session.requireAccount()
    const run = {
      'big-status': 'bigStatus',
      'big-download': 'downloadBig',
      'big-pause': 'pauseBig',
      'big-cancel': 'cancelBig'
    }[msg.type]
    const status = await account.transfers[run](msg.roomId, msg.messageId)
    reply({ type: 'big-file', roomId: msg.roomId, messageId: msg.messageId, ...status })
  }

  const watchFiles = async (msg) => {
    const account = session.requireAccount()
    const run = msg.type === 'watch-files' ? 'watchFiles' : 'retryFiles'
    const status = await account.transfers[run](msg.roomId, msg.messageId)
    reply({ type: 'file-progress', roomId: msg.roomId, messageId: msg.messageId, ...status })
  }

  return {
    'add-room': async (msg) => {
      await session
        .requireAccount()
        .roomList.addRoom(msg.name, { at: Date.now() }, roomOptionsOf(msg))
    },
    'erase-room': async (msg) => {
      await session
        .requireAccount()
        .roomSettings.eraseRoom(msg.roomId, { everyone: msg.everyone === true })
    },
    'verify-member': async (msg) => {
      await session.requireAccount().messages.setVerified(msg.roomId, msg.key, msg.verified)
    },
    'join-room': async (msg) => {
      try {
        await session.requireAccount().roomList.joinRoom(msg.invite)
      } catch (err) {
        if (!err.cancelled) throw err
      }
    },
    'cancel-join': async (msg) => {
      await session.requireAccount().roomList.cancelJoin(msg.invite)
    },
    'add-message': async (msg) => {
      await session
        .requireAccount()
        .messages.addMessage(msg.roomId, msg.text, { at: Date.now(), ...extrasIn(msg) })
    },
    'link-preview': async (msg) => {
      const preview = await session.requireAccount().messages.makeLinkPreview(msg.roomId, msg.url)
      reply({ type: 'link-preview', roomId: msg.roomId, url: msg.url, preview })
    },
    'set-reaction': async (msg) => {
      await session
        .requireAccount()
        .messages.setReaction(msg.roomId, msg.messageId, msg.emoji, msg.on)
    },
    older: async (msg) => {
      const messages = await session.requireAccount().messages.getOlder(msg.roomId, msg.before)
      reply({ type: 'older', roomId: msg.roomId, messages })
    },
    'want-keys': async (msg) => {
      await session.requireAccount().messages.wantKeys(msg.roomId, msg.ids)
    },
    typing: (msg) => {
      session.requireAccount().transfers.typing(msg.roomId)
    },
    read: (msg) => {
      session.requireAccount().readState.markRead(msg.roomId, msg.until)
    },
    'set-room-pinned': async (msg) => {
      await session.requireAccount().readState.setRoomPrefs(msg.roomId, { pinned: msg.pinned })
    },
    'set-room-muted': async (msg) => {
      await session.requireAccount().readState.setRoomPrefs(msg.roomId, { muted: msg.muted })
    },
    'migrate-room-prefs': async (msg) => {
      const done = await session.requireAccount().readState.migrateRoomPrefs({
        pinned: msg.pinned,
        muted: msg.muted,
        lastRead: msg.lastRead
      })
      reply({ type: 'room-prefs-migrated', done })
    },
    pin: async (msg) => {
      await session.requireAccount().messages.pin(msg.roomId, msg.messageId, msg.pinned)
    },
    'get-contacts': async () => {
      reply({
        type: 'contacts',
        contacts: await session.requireAccount().contactBook.getContacts()
      })
    },
    'set-contact': async (msg) => {
      await session.requireAccount().contactBook.setContact(msg.key, {
        verified: msg.verified,
        blocked: msg.blocked,
        // saving someone is a request: contact-save
        saved: msg.saved === false ? false : undefined,
        ignored: msg.ignored,
        nickname: msg.nickname,
        note: msg.note
      })
      reply({ type: 'contact-set', key: msg.key })
    },
    'contact-save': async (msg) => {
      const key = await session.requireAccount().contactBook.saveContact(msg.link)
      reply({ type: 'contact-saved', key, link: msg.link })
    },
    'contact-add-to-room': async (msg) => {
      const adds = await session.requireAccount().contactBook.addToRoom(msg.roomId, msg.keys)
      reply({ type: 'contact-adds', roomId: msg.roomId, ...adds })
    },
    'contact-direct': async (msg) => {
      const roomId = await session.requireAccount().contactBook.directRoom(msg.key, msg.text)
      reply({ type: 'contact-room', roomId, key: msg.key })
    },
    'get-contact-offers': () => {
      reply({ type: 'contact-offers', offers: session.requireAccount().contactBook.getOffers() })
    },
    'contact-offer-answer': async (msg) => {
      const roomId = await session.requireAccount().contactBook.answerOffer(msg.id, msg.accept)
      reply({ type: 'contact-offer-answered', id: msg.id, roomId })
    },
    'get-contact-card': async () => {
      const card = await session.requireAccount().contactBook.getContactCard()
      reply({ type: 'contact-card', ...card })
    },
    'reset-contact-link': async () => {
      const card = await session.requireAccount().contactBook.getContactCard({ reset: true })
      reply({ type: 'contact-card', ...card })
    },
    'get-invite-qr': async (msg) => {
      const qr = await session.requireAccount().contactBook.getInviteQr(msg.roomId)
      reply({ type: 'invite-qr', roomId: msg.roomId, ...qr })
    },
    'clip-start': async (msg) => {
      const clipId = await session.requireAccount().transfers.startClip(msg.roomId, {
        kind: clipKindOf(msg),
        ...(msg.comment !== undefined && { comment: msg.comment })
      })
      reply({ type: 'clip-started', roomId: msg.roomId, clipId })
    },
    'clip-chunk': async (msg) => {
      const chunk = clipChunk(msg)
      await session.requireAccount().transfers.addClipChunk(msg.roomId, chunk.clipId, chunk.data)
    },
    'clip-end': async (msg) => {
      await session.requireAccount().transfers.endClip(msg.roomId, clipIdOf(msg), clipMetaOf(msg))
    },
    'file-add': async (msg) => {
      const { roomId, ref } = msg
      const file = await session.requireAccount().transfers.addFilePath(roomId, filePathOf(msg), {
        onProgress: (bytes, rate) => reply({ type: 'file-progress', roomId, ref, bytes, ...rate }),
        draft: sendRefOf(msg.draft),
        ref: sendRefOf(ref)
      })
      reply({ type: 'file-done', roomId, ref, file })
    },
    'file-cancel': async (msg) => {
      await session.requireAccount().transfers.cancelFile(msg.roomId, sendRefOf(msg.draft))
    },
    'file-start': async (msg) => {
      const file = fileStart(msg)
      const uploadId = await session
        .requireAccount()
        .transfers.startFile(msg.roomId, file, { draft: sendRefOf(msg.draft) })
      reply({ type: 'file-started', roomId: msg.roomId, ref: msg.ref, uploadId })
    },
    'file-chunk': async (msg) => {
      const chunk = fileChunk(msg)
      const account = session.requireAccount()
      const bytes = await account.transfers.writeFile(msg.roomId, chunk.uploadId, chunk.data)
      reply({ type: 'file-progress', roomId: msg.roomId, ref: msg.ref, bytes })
    },
    'file-end': async (msg) => {
      const file = await session.requireAccount().transfers.endFile(msg.roomId, uploadIdOf(msg))
      reply({ type: 'file-done', roomId: msg.roomId, ref: msg.ref, file })
    },
    'file-abort': (msg) => {
      session.requireAccount().transfers.abortFile(msg.roomId, uploadIdOf(msg))
    },
    'add-files': async (msg) => {
      const message = { ...filesMessage(msg), ...extrasIn(msg) }
      if (msg.studio !== undefined) message.studio = msg.studio
      if (msg.recording !== undefined) message.recording = msg.recording
      const account = session.requireAccount()
      const messageId = await account.transfers.addFiles(msg.roomId, message, sendRefOf(msg.ref))
      reply({ type: 'files-added', roomId: msg.roomId, ref: msg.ref, messageId })
    },
    'delete-message': async (msg) => {
      await session.requireAccount().messages.deleteMessage(msg.roomId, msg.messageId)
    },
    'edit-message': async (msg) => {
      const { roomId, messageId, text, preview, mentions, sticker } = msg
      const fields = { preview, mentions, sticker }
      const edited = await session
        .requireAccount()
        .messages.editMessage(roomId, messageId, text, fields)
      reply({ type: 'message-edited', roomId, messageId, ...edited })
    },
    'remove-preview': async (msg) => {
      await session.requireAccount().messages.removePreview(msg.roomId, msg.messageId)
    },
    'hide-preview': async (msg) => {
      await session.requireAccount().messages.hidePreview(msg.roomId, msg.messageId)
    },
    report: async (msg) => {
      const { roomId, key, messageId = null, reason, note = '' } = msg
      const id = await session
        .requireAccount()
        .members.report(roomId, { key, messageId, reason, note })
      reply({ type: 'reported', roomId, id, key, messageId })
    },
    'get-reports': async (msg) => {
      const reports = await session.requireAccount().members.getReports(msg.roomId)
      reply({ type: 'reports', roomId: msg.roomId, reports })
    },
    'dismiss-report': async (msg) => {
      await session.requireAccount().members.dismissReport(msg.roomId, msg.id)
    },
    'remove-files': async (msg) => {
      const { roomId, messageId } = msg
      const { blocks, freed } = await session
        .requireAccount()
        .messages.removeFiles(roomId, messageId)
      reply({ type: 'files-removed', roomId, messageId, blocks, freed })
    },
    'restore-files': async (msg) => {
      const got = await session.requireAccount().messages.restoreFiles(msg.roomId, msg.messageId)
      reply({ type: 'files-restored', roomId: msg.roomId, messageId: msg.messageId, ...got })
    },
    'set-role': async (msg) => {
      await session.requireAccount().members.setRole(msg.roomId, msg.key, msg.role ?? null)
    },
    'set-banned': async (msg) => {
      await session.requireAccount().members.setBanned(msg.roomId, msg.key, msg.banned)
    },
    'set-muted': async (msg) => {
      await session.requireAccount().members.setMuted(msg.roomId, msg.key, msg.muted)
    },
    'leave-room': async (msg) => {
      await session.requireAccount().roomSettings.leaveRoom(msg.roomId)
    },
    'rename-room': async (msg) => {
      await session.requireAccount().roomSettings.renameRoom(msg.roomId, msg.name)
    },
    'set-room-photo': async (msg) => {
      await session
        .requireAccount()
        .roomSettings.setRoomPhoto(
          msg.roomId,
          photoFromView(msg.photo === null ? null : String(msg.photo))
        )
    },
    'get-file-space': async (msg) => {
      const space = await session.requireAccount().messages.getFileSpace(msg.roomId, msg.messageId)
      reply({ type: 'file-space', roomId: msg.roomId, messageId: msg.messageId, ...space })
    },
    'big-status': bigStatus,
    'big-download': bigStatus,
    'big-pause': bigStatus,
    'big-cancel': bigStatus,
    'big-save': async (msg) => {
      const account = session.requireAccount()
      const size = await account.transfers.saveBig(msg.roomId, msg.messageId, filePathOf(msg))
      reply({ type: 'big-saved', roomId: msg.roomId, messageId: msg.messageId, size })
    },
    'get-files': async (msg) => {
      const files = await session.requireAccount().transfers.getFiles(msg.roomId, msg.messageId)
      reply({ type: 'files', roomId: msg.roomId, messageId: msg.messageId, files })
    },
    'watch-files': watchFiles,
    'retry-files': watchFiles,
    'unwatch-files': (msg) => {
      session.requireAccount().transfers.unwatchFiles(msg.roomId, msg.messageId)
    },
    'download-files': async (msg) => {
      const { roomId, messageId } = msg
      const status = await session.requireAccount().transfers.downloadFiles(roomId, messageId)
      reply({ type: 'files-asked', roomId, messageId })
      reply({ type: 'file-progress', roomId, messageId, ...status })
    },
    'get-clip': async (msg) => {
      const clip = await session.requireAccount().transfers.getClip(msg.roomId, clipIdOf(msg))
      reply({ type: 'clip', roomId: msg.roomId, clipId: msg.clipId, ...clip })
    }
  }
}

function roomOptionsOf({ secure, capacity }) {
  if (secure !== true) return {}
  return { secure, capacity }
}

function sendRefOf(ref) {
  return typeof ref === 'string' && ref.length <= 100 ? ref : ''
}

function uploadIdOf({ uploadId }) {
  if (!isUploadId(uploadId)) throw new Error('uploadId must be an upload id')
  return uploadId
}

function clipIdOf({ clipId }) {
  if (!isClipId(clipId)) throw new Error('clipId must be a video message id')
  return clipId
}
