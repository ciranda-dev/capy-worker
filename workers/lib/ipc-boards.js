module.exports = function boardsMessages({ session, reply }) {
  return {
    // The call's canvas: live edits and cursors, kept elements, a board to watch
    'canvas-live': (msg) => {
      session.requireAccount().boards.sendCanvas(msg.roomId, msg)
    },
    'canvas-save': async (msg) => {
      await session.requireAccount().boards.saveCanvas(msg.roomId, msg)
    },
    'get-canvas': async (msg) => {
      const account = session.requireAccount()
      const elements = await account.boards.getCanvas(msg.roomId, msg.boardId)
      const lock = await account.boards.getCanvasLock(msg.roomId, msg.boardId)
      reply({ type: 'canvas', roomId: msg.roomId, boardId: msg.boardId, elements, lock })
    },
    // A board locked or unlocked for everyone; `canvas` then says so
    'canvas-lock': async (msg) => {
      await session.requireAccount().boards.lockCanvas(msg.roomId, msg)
    },
    // The room's library of saved boards
    'save-board': async (msg) => {
      const account = session.requireAccount()
      const id = await account.boards.saveBoard(msg.roomId, msg)
      reply({ type: 'board-saved', roomId: msg.roomId, id, ref: msg.ref })
      const boards = await account.boards.getBoards(msg.roomId)
      reply({ type: 'boards', roomId: msg.roomId, boards })
    },
    'get-boards': async (msg) => {
      const boards = await session.requireAccount().boards.getBoards(msg.roomId)
      reply({ type: 'boards', roomId: msg.roomId, boards })
    },
    'remove-board': async (msg) => {
      const account = session.requireAccount()
      await account.boards.removeBoard(msg.roomId, msg.id)
      const boards = await account.boards.getBoards(msg.roomId)
      reply({ type: 'boards', roomId: msg.roomId, boards })
    },
    'watch-canvas': (msg) => {
      session.requireAccount().boards.watchCanvas(msg.roomId, msg.boardId)
    },
    'unwatch-canvas': (msg) => {
      session.requireAccount().boards.unwatchCanvas(msg.roomId, msg.boardId)
    },
    // The call's shared notes: where you are typing, blocks that settled, the
    // document, a checkbox made a task, and the document to watch
    'note-live': (msg) => {
      session.requireAccount().boards.sendNote(msg.roomId, msg)
    },
    'note-save': async (msg) => {
      await session.requireAccount().boards.saveNote(msg.roomId, msg)
      // a save the view waits on (a checkbox becoming a task) says when it is in the room
      if (msg.ref !== undefined) {
        reply({ type: 'note-saved', roomId: msg.roomId, callId: msg.callId, ref: msg.ref })
      }
    },
    'get-note': async (msg) => {
      const blocks = await session.requireAccount().boards.getNote(msg.roomId, msg.callId)
      reply({ type: 'note', roomId: msg.roomId, callId: msg.callId, blocks })
    },
    'note-task': async (msg) => {
      const taskId = await session.requireAccount().boards.noteTask(msg.roomId, msg)
      reply({ type: 'note-task', roomId: msg.roomId, callId: msg.callId, id: msg.id, taskId })
    },
    'watch-note': (msg) => {
      session.requireAccount().boards.watchNote(msg.roomId, msg.callId)
    },
    'unwatch-note': (msg) => {
      session.requireAccount().boards.unwatchNote(msg.roomId, msg.callId)
    }
  }
}
