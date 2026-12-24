const b4a = require('b4a')
const { editKeyId } = require('./shred')
const { isSecure } = require('./blind')

// keys of the messages older than before ('' for the newest), newest first; null for a room not open here
async function historyOf(room, before, limit) {
  if (!room) return null
  if (await isSecure(room)) return { before, last: true, keys: [] }
  const query = before === '' ? {} : { lt: { id: before } }
  const messages = await room.base.view
    .find('@capy/messages', query, { reverse: true, limit })
    .toArray()
  const keys = []
  for (const message of messages) {
    if (!message.box || message.deleted) continue
    const edit = await room.messages._editOf(message.id)
    const id = edit ? editKeyId(edit) : message.id
    const secret = room.keys.get(id)
    const author = room.messages.verifyMessage(message)
    if (!secret || !author) continue
    const writer = b4a.from(message.info.from, 'hex')
    keys.push({ id, secret, author: b4a.from(author, 'hex'), writer })
  }
  const last = messages.length < limit
  return { before: last ? before : messages[messages.length - 1].id, last, keys }
}

module.exports = { historyOf }
