// The room's library of saved boards: a board someone saves from a call's canvas so the
// room can start another call's canvas from it. Its elements are canvas records under an
// id of its own, shaped like a call's, so the room keeps them as it keeps any board; a
// `saved-board` record names it. Its author renames or removes it (the first copy of an id is
// theirs), a removal is final, and a person keeps PER_PERSON boards at most. Pure: the account
// and the tests call it with the room's data.
const b4a = require('b4a')
const { isLine, isTime, oneLine } = require('./tasks')
const { isCallId } = require('./rules')

const { TEXT, COUNT } = require('./limits') // every limit's number, in one place

const NAME_MAX = TEXT.boardName.max
const PER_PERSON = COUNT.savedBoards // saved boards one person has in a room, removed ones included
const MAX_ELEMENTS = COUNT.savedBoardElements // elements one saved board keeps
const TEMPLATE = /^[a-z][a-z0-9-]{0,23}$/

// What the view saves: { name, template, from, elements }; elements as the canvas sends them
function savedOf(fields) {
  if (!fields || typeof fields !== 'object') throw new Error('a board must be an object')
  const { name, template = '', from = '', elements } = fields
  if (typeof name !== 'string' || !oneLine(name) || oneLine(name).length > NAME_MAX) {
    throw new Error(`name must be 1 to ${NAME_MAX} characters`)
  }
  if (typeof template !== 'string' || (template !== '' && !TEMPLATE.test(template))) {
    throw new Error('template must be a template’s name or empty')
  }
  if (from !== '' && !isCallId(from)) throw new Error('from must be a call id or empty')
  if (!Array.isArray(elements) || elements.length === 0 || elements.length > MAX_ELEMENTS) {
    throw new Error(`a board keeps 1 to ${MAX_ELEMENTS} elements`)
  }
  return { name: oneLine(name), template, from, elements }
}

// A saved-board record this app could have written: apply takes nothing else
function isBoardRecord(record) {
  return (
    isCallId(record.id) &&
    isLine(record.name, record.deleted ? 0 : 1, NAME_MAX) &&
    (record.template === '' || TEMPLATE.test(record.template)) &&
    (record.from === '' || isCallId(record.from)) &&
    Number.isSafeInteger(record.count) &&
    record.count >= 0 &&
    record.count <= MAX_ELEMENTS &&
    typeof record.deleted === 'boolean' &&
    isTime(record.at)
  )
}

// What a saved board may become: only its author changes it, newer, and a removed one stays so
function mayReplace(current, next) {
  if (current === null) return true
  return b4a.equals(current.key, next.key) && !current.deleted && next.at > current.at
}

// The library as the view lists it, newest first: [{ id, name, template, from, count, at, by }]
function libraryOf(records) {
  return records
    .filter((record) => !record.deleted)
    .map((record) => ({
      id: record.id,
      name: record.name,
      template: record.template,
      from: record.from,
      count: record.count,
      at: record.at,
      by: b4a.toString(record.key, 'hex')
    }))
    .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))
}

module.exports = { savedOf, isBoardRecord, mayReplace, libraryOf, PER_PERSON, MAX_ELEMENTS }
