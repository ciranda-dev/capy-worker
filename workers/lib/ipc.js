const { CODES } = require('./bootstrap')

const MESSAGES = [
  require('./ipc-identity'),
  require('./ipc-settings'),
  require('./ipc-rooms'),
  require('./ipc-calls'),
  require('./ipc-boards'),
  require('./ipc-meetings'),
  require('./ipc-room-files'),
  require('./ipc-ai-tools')
]

module.exports = function createIPCHandler({
  session,
  pear,
  updates,
  mirror,
  relays = null,
  network = null,
  bootstrapNodes = null,
  lan = null,
  feedback,
  sealer = null,
  write,
  exit,
  announce = null,
  mcp = null,
  log = console.log,
  warn = console.error
}) {
  const reply = (message) => write(JSON.stringify(message))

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
        bootstrapNodes,
        lan,
        feedback,
        sealer,
        announce,
        endRecordings,
        mcp,
        log
      })
    )
  )

  return async (data) => {
    const message = data.toString()

    // answer errors here, never throw: Bare stops the worker on an unhandled rejection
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
    if (message === 'pear:shutdown') {
      exit()
      return
    }

    let msg
    try {
      msg = JSON.parse(message)
    } catch {
      log(message)
      return
    }

    try {
      if (typeof msg.type !== 'string') return
      if (Object.hasOwn(handlers, msg.type)) {
        await handlers[msg.type](msg)
      } else if (session.account && session.extension) {
        // installed and signed in, so the window waits for an answer
        const account = session.requireAccount()
        if (!account.extension) throw new Error('Capy Enterprise did not open on this account')
        const answer = await account.extension.request(msg)
        if (answer && session.account === account) reply(answer)
      }
    } catch (err) {
      const error = {
        type: 'error',
        request: msg?.type,
        roomId: msg?.roomId,
        message: messageOf(err)
      }
      if (msg?.orgId !== undefined) error.orgId = msg.orgId
      if (typeof msg?.ask === 'string' && msg.ask.length <= 64) error.ask = msg.ask
      if (typeof msg?.type === 'string' && msg.type.startsWith('big-')) {
        error.messageId = msg.messageId
      }
      if (typeof msg?.type === 'string' && msg.type.startsWith('recording-')) {
        error.id = msg.id
        error.source = msg.source
      }
      if (typeof msg?.type === 'string' && /^(set-)?contact/.test(msg.type)) {
        if (msg.key !== undefined) error.key = msg.key
        if (msg.id !== undefined) error.id = msg.id
        if (typeof msg.link === 'string') error.link = msg.link
      }
      if (msg?.type === 'question-ask') error.ask = msg.request
      if (CODES.includes(err?.code)) error.code = err.code
      reply(error)
    }
  }
}

function messageOf(err) {
  return String(err?.message ?? err)
}
