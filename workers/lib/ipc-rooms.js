const { isClipId, clipChunk, clipKindOf, clipMetaOf } = require('./rules')
const { fileStart, fileChunk, filePathOf, filesMessage, isUploadId } = require('./files')
const { extrasIn } = require('./actions')
const { photoFromView } = require('./trust')

module.exports = function roomsMessages({ session, reply }) {
  // Big files: where one is on this device, and its Download (or Resume), Pause,
  // Cancel and Save (to the path the person picked in the save dialog); each answers
  // big-file with how it is now, and the account sends big-file as it goes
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

  // A message's files on screen: their download and how far along it is (answered
  // with file-progress, then said as it goes), Try again, and off screen again
  const watchFiles = async (msg) => {
    const account = session.requireAccount()
    const run = msg.type === 'watch-files' ? 'watchFiles' : 'retryFiles'
    const status = await account.transfers[run](msg.roomId, msg.messageId)
    reply({ type: 'file-progress', roomId: msg.roomId, messageId: msg.messageId, ...status })
  }

  return {
    // A secure room: { secure: true, capacity }, erased when its call ends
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
    // An invite of a room you're in opens it ('room-existing'). a join called
    // off answers nothing, the window let it go already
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
    // A message may reply to another, mention people or be a sticker
    'add-message': async (msg) => {
      await session
        .requireAccount()
        .messages.addMessage(msg.roomId, msg.text, { at: Date.now(), ...extrasIn(msg) })
    },
    // A link typed in the composer: this worker fetches its page (the window never
    // does) and answers its card, or null (the switch off, a secure room, no card)
    'link-preview': async (msg) => {
      const preview = await session.requireAccount().messages.makeLinkPreview(msg.roomId, msg.url)
      reply({ type: 'link-preview', roomId: msg.roomId, url: msg.url, preview })
    },
    // A reaction to a message, on or off; the room's reactions come back as 'reactions'
    'set-reaction': async (msg) => {
      await session
        .requireAccount()
        .messages.setReaction(msg.roomId, msg.messageId, msg.emoji, msg.on)
    },
    older: async (msg) => {
      const messages = await session.requireAccount().messages.getOlder(msg.roomId, msg.before)
      reply({ type: 'older', roomId: msg.roomId, messages })
    },
    // Messages still locked on screen, whose keys are asked for again (keyrounds.js)
    'want-keys': async (msg) => {
      await session.requireAccount().messages.wantKeys(msg.roomId, msg.ids)
    },
    typing: (msg) => {
      session.requireAccount().transfers.typing(msg.roomId)
    },
    read: (msg) => {
      session.requireAccount().readState.markRead(msg.roomId, msg.until)
    },
    // A room pinned or muted follows the account to every device of yours (the rooms
    // list says it back), and the first start with it adds what this window kept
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
    // Identity and trust: who you share rooms with, their safety codes, verify and
    // block them; and a room's invite as a QR code
    'get-contacts': async () => {
      reply({
        type: 'contacts',
        contacts: await session.requireAccount().contactBook.getContacts()
      })
    },
    'set-contact': async (msg) => {
      await session.requireAccount().contactBook.setContact(msg.key, {
        verified: msg.verified,
        blocked: msg.blocked
      })
    },
    'get-invite-qr': async (msg) => {
      const qr = await session.requireAccount().contactBook.getInviteQr(msg.roomId)
      reply({ type: 'invite-qr', roomId: msg.roomId, ...qr })
    },
    // Video messages: one recording at a time, piece by piece, as base64. Voice
    // messages too: kind 'voice' at the start, its length and waveform at the end
    'clip-start': async (msg) => {
      const clipId = await session.requireAccount().transfers.startClip(msg.roomId, {
        kind: clipKindOf(msg)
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
    // Photos, videos and files: a picked or dropped file by its path, as the docs do,
    // or (pasted, no path) in pieces; then the message that shares them
    'file-add': async (msg) => {
      const { roomId, ref } = msg
      const file = await session.requireAccount().transfers.addFilePath(roomId, filePathOf(msg), {
        onProgress: (bytes, rate) => reply({ type: 'file-progress', roomId, ref, bytes, ...rate }),
        draft: sendRefOf(msg.draft),
        ref: sendRefOf(ref)
      })
      reply({ type: 'file-done', roomId, ref, file })
    },
    // A send given up while its file is read (a big file's Cancel)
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
      const message = { ...filesMessage(msg), ...extrasIn(msg) } // with a reply
      const account = session.requireAccount()
      // All of a send's files are in one core, sealed with its message's key
      const messageId = await account.transfers.addFiles(msg.roomId, message, sendRefOf(msg.ref))
      reply({ type: 'files-added', roomId: msg.roomId, ref: msg.ref, messageId })
    },
    // Deleting: for everyone, as its author, the room's owner or an admin or a
    // moderator (the view hears it as messages-changed), and anyone's files off this device
    // only, until they're downloaded again
    'delete-message': async (msg) => {
      await session.requireAccount().messages.deleteMessage(msg.roomId, msg.messageId)
    },
    // One of your messages edited, its text (and who it mentions, the sticker it is, its
    // link's card) replaced for everyone on 1.0.21 or later; the view hears the message again
    // as messages-changed, and this answer once it's in the room
    'edit-message': async (msg) => {
      const { roomId, messageId, text, preview, mentions, sticker } = msg
      const fields = { preview, mentions, sticker }
      const edited = await session
        .requireAccount()
        .messages.editMessage(roomId, messageId, text, fields)
      reply({ type: 'message-edited', roomId, messageId, ...edited })
    },
    // A sent message's link preview: removed for everyone (as whoever may delete
    // it), or hidden on this device only
    'remove-preview': async (msg) => {
      await session.requireAccount().messages.removePreview(msg.roomId, msg.messageId)
    },
    'hide-preview': async (msg) => {
      await session.requireAccount().messages.hidePreview(msg.roomId, msg.messageId)
    },
    // Reports: a message or a person reported to the room's owner and
    // admins (reported says it went), the reports they read here (also as 'reports' when they
    // change), and one let go of on this device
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
      reply({ type: 'files-removed', roomId, messageId, blocks, freed }) // freed: 1.0.12
    },
    'restore-files': async (msg) => {
      const got = await session.requireAccount().messages.restoreFiles(msg.roomId, msg.messageId)
      reply({ type: 'files-restored', roomId: msg.roomId, messageId: msg.messageId, ...got })
    },
    // Roles: the members list hears the change
    'set-role': async (msg) => {
      await session.requireAccount().members.setRole(msg.roomId, msg.key, msg.role ?? null)
    },
    // Moderating: remove someone from a room or let them back in, mute them in its
    // chat (since 1.0.12, 16bb, deleting every message they wrote there) or unmute them (the
    // members list hears it), and leave a room (room-left says it's gone)
    'set-banned': async (msg) => {
      await session.requireAccount().members.setBanned(msg.roomId, msg.key, msg.banned)
    },
    'set-muted': async (msg) => {
      await session.requireAccount().members.setMuted(msg.roomId, msg.key, msg.muted)
    },
    'leave-room': async (msg) => {
      await session.requireAccount().roomSettings.leaveRoom(msg.roomId)
    },
    // Renaming a room: the rooms list says its new name, on every member's app
    'rename-room': async (msg) => {
      await session.requireAccount().roomSettings.renameRoom(msg.roomId, msg.name)
    },
    // A room's picture: base64 of a WebP the window made, or null to take it off; the
    // rooms list shows it on every member's app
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
    // A card's Download: its links are asked for again ('files-asked'),
    // and what comes is said as file-progress, as for a message on screen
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

// What add-room says of a secure room; nothing for any other
function roomOptionsOf({ secure, capacity }) {
  if (secure !== true) return {}
  return { secure, capacity }
}

// Which send a file belongs to: the view's ref for it, or '' for one it didn't name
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
