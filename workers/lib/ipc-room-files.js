module.exports = function roomFilesMessages({ session, reply }) {
  return {
    'get-room-files': async (msg) => {
      const files = await session.requireAccount().roomFiles.getRoomFiles(msg.roomId)
      reply({ type: 'room-files', roomId: msg.roomId, ...files })
    },
    'get-file-versions': async (msg) => {
      const versions = await session.requireAccount().roomFiles.getFileVersions(msg.roomId, msg.id)
      reply({ type: 'file-versions', roomId: msg.roomId, id: msg.id, versions })
    },
    'check-room-files': async (msg) => {
      const same = await session.requireAccount().roomFiles.checkRoomFiles(msg.roomId, msg)
      reply({ type: 'room-files-check', roomId: msg.roomId, ref: msg.ref, same })
    },
    'set-room-files-keep': async (msg) => {
      const kept = await session.requireAccount().roomFiles.setRoomFilesKeep(msg.roomId, msg.keep)
      reply({ type: 'room-files-keep', roomId: msg.roomId, ...kept })
    },
    'add-room-files': async (msg) => {
      const added = await session.requireAccount().roomFiles.addRoomFiles(msg.roomId, msg)
      reply({ type: 'room-files-added', roomId: msg.roomId, ref: msg.ref, ...added })
    },
    'add-file-version': async (msg) => {
      await session.requireAccount().roomFiles.addFileVersion(msg.roomId, msg)
      reply({
        type: 'room-files-added',
        roomId: msg.roomId,
        ref: msg.ref,
        files: 1,
        folders: 0
      })
    },
    'add-room-folder': async (msg) => {
      const id = await session.requireAccount().roomFiles.addRoomFolder(msg.roomId, msg)
      reply({ type: 'room-folder-added', roomId: msg.roomId, ref: msg.ref, id })
    },
    'rename-room-file': async (msg) => {
      await session.requireAccount().roomFiles.renameRoomFile(msg.roomId, msg)
    },
    'move-room-file': async (msg) => {
      await session.requireAccount().roomFiles.moveRoomFile(msg.roomId, msg)
    },
    'delete-room-file': async (msg) => {
      const freed = await session.requireAccount().roomFiles.deleteRoomFile(msg.roomId, msg)
      reply({ type: 'room-file-deleted', roomId: msg.roomId, id: msg.id, ...freed })
    },
    'restore-file-version': async (msg) => {
      await session.requireAccount().roomFiles.restoreFileVersion(msg.roomId, msg)
    },
    'remove-room-file-here': async (msg) => {
      const freed = await session.requireAccount().roomFiles.removeRoomFileHere(msg.roomId, msg)
      reply({ type: 'room-file-removed', roomId: msg.roomId, id: msg.id, ...freed })
    },
    'download-room-file': async (msg) => {
      await session.requireAccount().roomFiles.downloadRoomFile(msg.roomId, msg)
    },
    'control-download': async (msg) => {
      await session.requireAccount().roomFiles.controlDownload(msg.roomId, msg)
    },
    'save-room-file': async (msg) => {
      const saved = await session.requireAccount().roomFiles.saveRoomFile(msg.roomId, msg)
      reply({
        type: 'room-file-saved',
        roomId: msg.roomId,
        id: msg.id,
        ref: msg.ref,
        path: saved
      })
    },
    search: async (msg) => {
      const results = await session.requireAccount().tasks.search(msg.roomId, msg.query)
      reply({ type: 'search-results', roomId: msg.roomId, query: msg.query, ...results })
    },
    'get-index-docs': async (msg) => {
      const docs = await session.requireAccount().tasks.getIndexDocs(msg.roomId)
      reply({ type: 'index-docs', roomId: msg.roomId, docs })
    },
    'get-voice-pending': async (msg) => {
      const clips = await session.requireAccount().tasks.getVoicePending(msg.skip)
      reply({ type: 'voice-pending', clips })
    },
    'set-voice-text': async (msg) => {
      await session.requireAccount().tasks.setVoiceText(msg.roomId, msg.clipId, msg.text)
      reply({ type: 'voice-text', roomId: msg.roomId, clipId: msg.clipId })
    },
    'get-picture-pending': async (msg) => {
      const pictures = await session.requireAccount().tasks.getPicturePending(msg.skip)
      reply({ type: 'picture-pending', pictures })
    },
    'set-picture-text': async (msg) => {
      const { roomId, messageId, text } = msg
      await session.requireAccount().tasks.setPictureText(roomId, messageId, text)
      reply({ type: 'picture-text', roomId, messageId })
    }
  }
}
