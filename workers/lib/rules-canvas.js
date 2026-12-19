const limits = require('./limits')
const { ELEMENT_ID, KEY, isCallId, isElementId } = require('./rules-ids')

const { TEXT, COUNT, BYTES } = limits

const MAX_ELEMENT = BYTES.canvasElement // characters of one element's data, as JSON
const MAX_OPS = COUNT.canvasOps // elements in one live message or one save
const MAX_SELECTED = 100
// The elements a room keeps of one board. Each id counts once, from its first record that
// the room takes, removed ones included, so editing or removing never frees a place. A person
// has MAX_CANVAS_PER_AUTHOR of a board's ids, everyone together MAX_CANVAS_ELEMENTS: far above
// a real board (a template puts some 60 elements, a library board holds 1000 at most, every pen
// stroke, sticky, dot vote and reaction is one), and what keeps a modified app from filling one
// board's part of everyone's room without end
const MAX_CANVAS_ELEMENTS = COUNT.canvasElements
const MAX_CANVAS_PER_AUTHOR = COUNT.canvasPerAuthor
// The fields an element's data may have: what the canvas draws, edits and exports
// (renderer/js/views/call/canvas: model.js, boards.js, board.js, draw.js). Any other is not kept
// (a live message, a save, the room's apply), so nobody hangs a payload of their own on a board
const ELEMENT_FIELDS = new Set([
  // what it is, where, and how it looks (every shape, line and pen stroke)
  'type',
  'x',
  'y',
  'w',
  'h',
  'z',
  'stroke',
  'fill',
  'width',
  'font',
  'text',
  'hint',
  'kind',
  'points',
  'start',
  'end',
  'group',
  'locked',
  // Cards and lanes
  'task',
  'owner',
  'due',
  'labels',
  'checklist',
  'limit',
  'done',
  // Frames and stickies of the templates
  'column',
  'goal',
  // what is kept with the board: its template and dots, the retro's round, the timer, a Ready
  // mark, a dot vote, a comment and a reaction
  'template',
  'dots',
  'countdown',
  'revealed',
  'running',
  'elapsedMs',
  'ready',
  'count',
  'n',
  'on',
  'target',
  'emoji',
  'made'
])

// An element's data with its known fields only (a copy; the same object when it had no other)
function canvasDataOf(data) {
  const keys = Object.keys(data)
  if (keys.every((key) => ELEMENT_FIELDS.has(key))) return data
  const out = {}
  for (const key of keys) if (ELEMENT_FIELDS.has(key)) out[key] = data[key]
  return out
}

function canvasElementOf({ id, data, at, deleted = false } = {}) {
  if (typeof id !== 'string' || !ELEMENT_ID.test(id)) throw new Error('id must be an element id')
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('data must be an object')
  }
  if (JSON.stringify(data).length > MAX_ELEMENT) {
    throw new Error(`data must be up to ${MAX_ELEMENT} characters as JSON`)
  }
  if (!Number.isSafeInteger(at) || at < 0) throw new Error('at must be a time')
  if (typeof deleted !== 'boolean') throw new Error('deleted must be true or false')
  return { id, data: canvasDataOf(data), at, deleted }
}

function canvasOpsOf(ops) {
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_OPS) {
    throw new Error(`ops must be 1 to ${MAX_OPS} elements`)
  }
  return ops.map(canvasElementOf)
}

// Where someone's pointer is on a board, and what they have selected; null: they left it.
// it may say the pointer is a laser (`laser: true`, drawn as a fading trail) and,
// while someone asks everyone to follow them, the part of the board they see (`lead`: { x, y,
// w, h } in the board's units); an app from before drops both and sees a plain cursor
const MAX_VIEW = 1e7
function cursorOf(cursor) {
  if (cursor === null) return null
  const { x, y, sel = [], laser, lead } = cursor || {}
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('cursor needs x and y')
  if (!Array.isArray(sel) || sel.length > MAX_SELECTED || !sel.every(isElementId)) {
    throw new Error('sel must be element ids')
  }
  const out = { x, y, sel }
  if (laser !== undefined) {
    if (typeof laser !== 'boolean') throw new Error('laser must be true or false')
    if (laser) out.laser = true
  }
  if (lead !== undefined && lead !== null) out.lead = viewOf(lead)
  return out
}

function viewOf(view) {
  const { x, y, w, h } = view || {}
  const inRange = (n) => Number.isFinite(n) && Math.abs(n) <= MAX_VIEW
  if (![x, y, w, h].every(inRange) || !(w > 0) || !(h > 0)) {
    throw new Error('lead must be a part of the board: x, y, w and h')
  }
  return { x, y, w, h }
}

// A live canvas message, to or from the people in the call: { boardId, ops } or
// { boardId, cursor }; and, { boardId, note } for where someone is typing in the
// call's shared notes (an app from before it takes that for a message it doesn't understand)
function canvasLiveOf({ boardId, ops, cursor, note } = {}) {
  if (!isCallId(boardId)) throw new Error('boardId must be a call id')
  if (ops !== undefined) return { boardId, ops: canvasOpsOf(ops) }
  if (cursor !== undefined) return { boardId, cursor: cursorOf(cursor) }
  if (note !== undefined) return { boardId, note: noteDraftOf(note) }
  throw new Error('a canvas message carries ops, a cursor or a note')
}

// The shared notes of a call: a document of blocks, kept as signed records under the
// call (the meeting). A block is { id, kind, text, done, owner, task, pos, deleted, base }:
// kind a heading, a line of text, a bullet or a checkbox; owner the identity (hex) an @name in
// a checkbox made its owner, or ''; task the task the checkbox became, or ''; pos where
// it stands, a short string that sorts (noteBetween); base the version of the block (its `at`)
// that whoever wrote this one was looking at, 0 for a block that is new. The caps keep a
// document bounded however modified a member's app is: MAX_NOTE_BLOCKS lines to see,
// MAX_NOTE_RECORDS in all (removed ones stay as tombstones), MAX_NOTE_TEXT characters a line,
// MAX_NOTE_EDITS of one person per call, MAX_NOTE_OPS blocks in one save
const NOTE_KINDS = ['heading', 'text', 'bullet', 'check']
const MAX_NOTE_BLOCKS = COUNT.noteBlocks
const MAX_NOTE_RECORDS = COUNT.noteRecords
const MAX_NOTE_TEXT = TEXT.noteBlock.max
const MAX_NOTE_EDITS = COUNT.noteEdits
const MAX_NOTE_OPS = COUNT.noteOps
const NOTE_POS = /^[0-9a-z]{1,24}$/
const NOTE_CONTROL = /[\u0000-\u001f\u007f]/
const TASK_OF_CALL = /^\d{15}-[0-9a-f]{8}\.[0-9a-f]{8}$/

function noteBlockOf(fields) {
  if (fields === null || typeof fields !== 'object') throw new Error('a block must be an object')
  const { id, kind, text, done = false, owner = '', task = '', pos, deleted = false } = fields
  const { base = 0 } = fields
  if (!isElementId(id)) throw new Error('id must be a block id')
  if (!NOTE_KINDS.includes(kind)) throw new Error(`kind must be one of ${NOTE_KINDS.join(', ')}`)
  if (typeof text !== 'string' || text.length > MAX_NOTE_TEXT || NOTE_CONTROL.test(text)) {
    throw new Error(`text must be one line of up to ${MAX_NOTE_TEXT} characters`)
  }
  if (typeof done !== 'boolean' || typeof deleted !== 'boolean') {
    throw new Error('done and deleted must be true or false')
  }
  if (done && kind !== 'check') throw new Error('only a checkbox can be done')
  if (typeof owner !== 'string' || (owner !== '' && !KEY.test(owner))) {
    throw new Error('owner must be an identity key, or empty')
  }
  if (typeof task !== 'string' || (task !== '' && !TASK_OF_CALL.test(task))) {
    throw new Error('task must be a task of the call, or empty')
  }
  if (typeof pos !== 'string' || !NOTE_POS.test(pos)) throw new Error('pos must be a place')
  if (!Number.isSafeInteger(base) || base < 0) throw new Error('base must be a time, or 0')
  return { id, kind, text, done, owner, task, pos, deleted, base }
}

// The blocks of one save from the view, no id twice
function noteOpsOf(ops) {
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_NOTE_OPS) {
    throw new Error(`ops must be 1 to ${MAX_NOTE_OPS} blocks`)
  }
  const blocks = ops.map(noteBlockOf)
  if (new Set(blocks.map((block) => block.id)).size !== blocks.length) {
    throw new Error('a save names each block once')
  }
  return blocks
}

// Where someone is typing, over presence: the block and what it says as they type it, or null
// when they left it
function noteDraftOf(draft) {
  if (draft === null) return null
  const { id, text } = draft || {}
  if (!isElementId(id)) throw new Error('id must be a block id')
  if (typeof text !== 'string' || text.length > MAX_NOTE_TEXT || NOTE_CONTROL.test(text)) {
    throw new Error(`text must be one line of up to ${MAX_NOTE_TEXT} characters`)
  }
  return { id, text }
}

// A place between two others (before may be null for the start of the document, after for the
// end): strings of 0-9a-z compared as text, so a block goes between two without touching any
// other. Null when the gap is used up (24 characters): the view then spreads the places of the
// whole document again (noteSpread)
const NOTE_DIGITS = '0123456789abcdefghijklmnopqrstuvwxyz'
function noteBetween(before, after) {
  const low = before || ''
  const append = typeof after !== 'string' // at the end: one step at a time, so a long run stays short
  let bounded = !append
  let out = ''
  for (let i = 0; i < 24; i++) {
    const a = i < low.length ? NOTE_DIGITS.indexOf(low[i]) : 0
    const b = bounded ? (i < after.length ? NOTE_DIGITS.indexOf(after[i]) : 0) : 36
    if (b - a > 1) return out + NOTE_DIGITS[append ? a + 1 : (a + b) >> 1]
    out += NOTE_DIGITS[a]
    if (b > a) bounded = false // below the upper place from here on
  }
  return null
}

// `count` places, evenly, in order (none ends in 0, which nothing can go below)
function noteSpread(count) {
  const places = []
  for (let i = 0; i < count; i++) places.push((i * 1296 + 1314).toString(36).padStart(4, '0'))
  return places
}

// Blocks of a call's notes in order: by place, and the same place by id
function byPlace(a, b) {
  if (a.pos !== b.pos) return a.pos < b.pos ? -1 : 1
  return a.id < b.id ? -1 : 1
}

module.exports = {
  MAX_ELEMENT,
  MAX_OPS,
  MAX_SELECTED,
  MAX_CANVAS_ELEMENTS,
  MAX_CANVAS_PER_AUTHOR,
  ELEMENT_FIELDS,
  canvasDataOf,
  canvasElementOf,
  canvasOpsOf,
  MAX_VIEW,
  cursorOf,
  viewOf,
  canvasLiveOf,
  NOTE_KINDS,
  MAX_NOTE_BLOCKS,
  MAX_NOTE_RECORDS,
  MAX_NOTE_TEXT,
  MAX_NOTE_EDITS,
  MAX_NOTE_OPS,
  NOTE_POS,
  NOTE_CONTROL,
  TASK_OF_CALL,
  noteBlockOf,
  noteOpsOf,
  noteDraftOf,
  NOTE_DIGITS,
  noteBetween,
  noteSpread,
  byPlace
}
