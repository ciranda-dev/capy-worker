const MESSAGES = [
  require('./ipc-identity'),
  require('./ipc-settings'),
  require('./ipc-rooms'),
  require('./ipc-calls'),
  require('./ipc-boards'),
  require('./ipc-meetings'),
  require('./ipc-room-files')
]

// Routes what the renderer writes on the pipe. The updater's legacy strings stay plain;
// app messages are JSON { type }, named as in the docs' multi-rooms chat. Identity messages
// go to the session; room messages need someone logged in and go to their account; the
// blind peers go to the mirror; Settings → Network asks the network (lib/network.js).
// A failing app message answers { type: 'error', request, roomId, message }.
module.exports = function createIPCHandler({
  session,
  pear,
  // Applying an update and saying how it goes (lib/updates.js)
  updates,
  mirror,
  relays = null,
  network = null,
  feedback,
  // What seals a secure room's file with the keychain (lib/seal.js): main's answers
  sealer = null,
  write,
  exit,
  announce = null,
  log = console.log,
  warn = console.error // the worker's stderr, which main keeps in its log
}) {
  const reply = (message) => write(JSON.stringify(message))

  // A page that went away never says Stop: its recordings end here, and a failure never keeps
  // the next page from its answer
  const endRecordings = async (why) => {
    try {
      await session.account?.roomSettings.endRecordings()
    } catch (err) {
      warn(why + ': ' + messageOf(err))
    }
  }

  const handlers = Object.assign(
    {},
    ...MESSAGES.map((messages) =>
      messages({
        session,
        updates,
        reply,
        mirror,
        relays,
        network,
        feedback,
        sealer,
        announce,
        endRecordings,
        log
      })
    )
  )

  return async (data) => {
    const message = data.toString()

    // Restart now: the apply never hangs. It answers the legacy string once the new
    // version is in place, or update-failed with a reason the window words; the worker tries
    // again by itself (lib/updates.js)
    // This handler is a pipe listener: nothing awaits it, so whatever goes wrong is answered
    // here, never thrown (Bare stops the worker on an unhandled rejection)
    if (message === 'pear:applyUpdate') {
      try {
        await pear.ready()
        const result = await updates.apply()
        if (result.ok) write('pear:updateApplied')
        else reply({ type: 'update-failed', ...result })
      } catch (err) {
        reply({ type: 'update-failed', ok: false, reason: 'unknown', message: messageOf(err) })
      }
      return
    }
    // Sent by the main process when the app quits
    if (message === 'pear:shutdown') {
      exit()
      return
    }

    let msg
    try {
      msg = JSON.parse(message)
    } catch {
      log(message) // plain text, e.g. 'Hello from renderer'
      return
    }

    // A window or phone from before the voice filter left Capy still sends voice-filter,
    // voice-try and voice-live*: like any message no handler takes, nothing answers
    try {
      if (typeof msg.type === 'string' && Object.hasOwn(handlers, msg.type)) {
        await handlers[msg.type](msg)
      }
    } catch (err) {
      const error = {
        type: 'error',
        request: msg?.type,
        roomId: msg?.roomId,
        message: messageOf(err)
      }
      // A big file's error says which message
      if (typeof msg?.type === 'string' && msg.type.startsWith('big-')) {
        error.messageId = msg.messageId
      }
      reply(error)
    }
  }
}

// What an error says, whatever was thrown (a modified module may throw anything, null too)
function messageOf(err) {
  return String(err?.message ?? err)
}
