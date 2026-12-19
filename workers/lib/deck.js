// Presenting a PDF in a call: one person shows a document page by page and everyone
// else follows their page, or looks ahead and comes back. Nobody hosts it: anyone in the call may
// start a presentation, and one started while another is on takes its place on every device, the
// same way, by a rule all of them apply (`compare`), so no device is a leader and no clock is
// compared. It lives only in the call's presence (never in the room's log, nothing is kept) and
// goes when the call does. The PDF itself never leaves the presenter's computer: only the images
// of the pages somebody asks for go, to the person who asked (`wantOf`, `pageOf`).
//
// A state is { gen, deck, by, name, pages, page, rev, ended }:
//   gen    which presentation of the call it is; a new one is the one after the latest this device
//          knows, so it replaces the ones before it
//   deck   drawn by whoever starts it; two started at once have the same gen: the smaller deck
//          wins (a draw, no clock)
//   by     the presenter's identity key; a state only counts when it comes from them
//   name   the file's name, as the presenter chose to show it
//   pages  how many pages the document has
//   page   the page the presenter is on (1 to pages)
//   rev    changes while it goes on (a page turned, the end)
//   ended  the presenter stopped it
//   dev    which of the presenter's devices presents it: drawn
//          once per device's call, 8 to 32 hex digits. The same person on two devices is one
//          identity key, so `by` alone can't say a PDF your other device presents isn't
//          this device's own: without it, that one was dropped as "ours" and never shown. An app
//          that sends none is read as before (a state of your own identity with no `dev` is
//          dropped), and an older app reading a state skips the field
// A state outranks another when its gen is higher, then its deck smaller, then its rev higher, then
// an end over a page, and last its content smaller as a string, so "the best state so far" is the
// same on every device whatever order the messages came in.
const b4a = require('b4a')
const { TEXT } = require('./limits') // every limit's number, in one place

const MAX_PAGES = 2000
const MAX_COUNT = 1000000 // gen and rev
const MAX_NAME = TEXT.deckName.max
const MAX_SIDE = 8192 // pixels of a page image
// The pixels a page's JPEG may say it has, whatever its message says: twice what the
// presenter renders (electron/pdf.js: 1920 on the long side), so a 900 KB file can't make the
// window decode a picture of gigabytes
const MAX_AREA = 2 * 1920 * 1920
const MAX_PAGE_BYTES = 900 * 1024 // bytes of one page image
const MAX_PAGE_CHARS = Math.ceil(MAX_PAGE_BYTES / 3) * 4 + 512 // a page message's JSON, base64
const GRACE = 4000 // ms the presenter may be out of the call before the presentation closes
const BEAT = 10000 // ms between the presenter repeating the state, to heal a message that was lost

const HEX = /^[0-9a-f]+$/

// A deck's id: 8 to 32 hex digits
function isDeckId(value) {
  return typeof value === 'string' && value.length >= 8 && value.length <= 32 && HEX.test(value)
}

// What a peer sent, as a state, or null if it isn't one. Any peer may run a modified app
function deckOf(value) {
  if (!value || typeof value !== 'object') return null
  const { gen, deck, by, name, pages, page, rev, ended, dev } = value
  if (!count(gen) || !count(rev) || typeof ended !== 'boolean') return null
  if (!isDeckId(deck)) return null
  if (typeof by !== 'string' || by.length !== 64 || !HEX.test(by)) return null
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_NAME) return null
  if (!Number.isInteger(pages) || pages < 1 || pages > MAX_PAGES) return null
  if (!Number.isInteger(page) || page < 1 || page > pages) return null
  if (dev !== undefined && !isDeckId(dev)) return null
  const state = { gen, deck, by, name, pages, page, rev, ended }
  if (dev !== undefined) state.dev = dev
  return state
}

// A page somebody wants: { deck, page }, or null
function wantOf(value) {
  if (!value || typeof value !== 'object') return null
  const { deck, page } = value
  if (!isDeckId(deck)) return null
  if (!Number.isInteger(page) || page < 1 || page > MAX_PAGES) return null
  return { deck, page }
}

// A page's image as it travels: { deck, page, width, height, data } with `data` the JPEG in
// base64. Returns it with `data` as bytes, or null. A JPEG starts with FF D8 FF
function pageOf(value) {
  const want = wantOf(value)
  if (!want) return null
  const { width, height, data } = value
  if (!Number.isInteger(width) || width < 1 || width > MAX_SIDE) return null
  if (!Number.isInteger(height) || height < 1 || height > MAX_SIDE) return null
  if (typeof data !== 'string' || data.length === 0 || data.length > MAX_PAGE_CHARS) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 !== 0) return null
  const bytes = b4a.from(data, 'base64')
  if (bytes.length === 0 || bytes.length > MAX_PAGE_BYTES) return null
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null
  const size = jpegSize(bytes) // what the picture itself says, not the message
  if (size === null || size.width > MAX_SIDE || size.height > MAX_SIDE) return null
  if (size.width * size.height > MAX_AREA) return null
  return { ...want, width, height, data: bytes }
}

// The size a JPEG's frame header says ({ width, height }), or null when it has none before its
// scan or is cut short: its segments are walked from the start (ITU T.81, B.1.1.3: each marker
// is FF and a code, then a 2-byte length; a frame header, SOF0 to SOF15 but DHT, JPG and DAC,
// holds the precision, the height and the width)
function jpegSize(bytes) {
  let at = 2
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null
    const marker = bytes[at + 1]
    if (marker === 0xff) {
      at++ // fill bytes
      continue
    }
    if (marker === 0xd9 || marker === 0xda) return null // the end, or the scan, before a frame
    const length = (bytes[at + 2] << 8) | bytes[at + 3]
    if (length < 2) return null
    const frame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)
    if (frame) {
      if (at + 9 > bytes.length) return null
      const height = (bytes[at + 5] << 8) | bytes[at + 6]
      const width = (bytes[at + 7] << 8) | bytes[at + 8]
      return width > 0 && height > 0 ? { width, height } : null
    }
    at += 2 + length
  }
  return null
}

function count(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_COUNT
}

// Positive when `a` outranks `b`, negative when `b` outranks `a`, 0 when they're the same state
function compare(a, b) {
  if (a.gen !== b.gen) return a.gen - b.gen
  if (a.deck !== b.deck) return a.deck < b.deck ? 1 : -1
  if (a.rev !== b.rev) return a.rev - b.rev
  if (a.ended !== b.ended) return a.ended ? 1 : -1
  const x = content(a)
  const y = content(b)
  if (x === y) return 0
  return x < y ? 1 : -1
}

function content(state) {
  return JSON.stringify([state.by, state.name, state.pages, state.page])
}

// This device's copy of the call's presentation. `onSend(wire)` hands a state to the other
// people in the call; `onChange(view)` hands the view the new state (null: nothing is being
// presented). `roster(keys, { yours })` says who is in the call, this device's person included, and
// how many other devices of this person are in it (presence.js `mine`): the presentation
// closes once its presenter has been out of the call for `grace` ms; one your other device presents,
// once none of your other devices is in the call. Only this device's own presentation is ever said
// to anyone (`wire`): a state somebody else presents is theirs to repeat.
class Deck {
  constructor({ me, onSend, onChange, random, now = Date.now, grace = GRACE, beat = BEAT }) {
    this.me = me
    this.onSend = onSend
    this.onChange = onChange
    this.random = random
    this.now = now
    this.grace = grace
    this.state = null
    this.dev = null // which of this person's devices this is, drawn when it first presents
    this.keys = new Set() // who is in the call
    this.yours = 0 // how many other devices of this person are in the call
    this.gone = null // when this device saw the presenter had left
    this.seen = 'null' // the view as it was last told
    this.closed = false
    this.timer = null
    this.beat = setInterval(() => this._beat(), beat)
    this.beat.unref() // a presentation never keeps the worker alive
  }

  // The presentation as the view draws it, or null
  get view() {
    const state = this.state
    if (!state || state.ended || this._left()) return null
    return {
      deck: state.deck,
      by: state.by,
      name: state.name,
      pages: state.pages,
      page: state.page,
      mine: this._own(state)
    }
  }

  // This device's own presentation as a message to the people in the call, or null: another's
  // (another person's, or your other device's) is never repeated from here
  wire() {
    return this.state && this._own(this.state) ? { ...this.state } : null
  }

  // Whether a state is this device's own presentation: this person's, and, once they present from
  // more than one device, this device's (`dev`)
  _own(state) {
    if (state.by !== this.me) return false
    return state.dev === undefined || state.dev === this.dev
  }

  // Whether a state of this person is one their other device presents
  _yours(state) {
    return state.by === this.me && state.dev !== undefined && state.dev !== this.dev
  }

  // This device's person starts presenting a document of `pages` pages. It replaces whatever is
  // being presented: the one after the latest this device knows
  start({ name, pages }) {
    if (typeof name !== 'string' || name.trim() === '') {
      throw new Error('A presentation needs a name')
    }
    const deck = this.random()
    if (this.dev === null) this.dev = this.random()
    const state = deckOf({
      gen: (this.state ? this.state.gen : 0) + 1,
      deck,
      by: this.me,
      name: name.trim().slice(0, MAX_NAME),
      pages,
      page: 1,
      rev: 0,
      ended: false,
      dev: this.dev
    })
    if (!state) throw new Error('A document has 1 to ' + MAX_PAGES + ' pages')
    this._set(state)
  }

  // The presenter turns to a page
  go(page) {
    const state = this._mine()
    if (!Number.isInteger(page) || page < 1 || page > state.pages) {
      throw new Error('That page is not in the document')
    }
    if (page === state.page) return
    this._set({ ...state, page, rev: state.rev + 1 })
  }

  // The presenter stops: it ends for everyone
  stop() {
    const state = this._mine()
    this._set({ ...state, ended: true, rev: state.rev + 1 })
  }

  // A state from someone in the call, `from` being who the channel it came on proved to be: it
  // only counts when it is their own. This person's own counts only from their other device, which
  // says which device it is (`dev`); the best one is kept
  receive(wire, from) {
    const state = deckOf(wire)
    if (!state || state.by !== from) return
    if (state.by === this.me && !this._yours(state)) return
    if (this.state && compare(state, this.state) <= 0) return
    this._set(state)
  }

  // Who is in the call now (this device's person too), and how many other devices of this person
  roster(keys, { yours = this.yours } = {}) {
    this.keys = new Set(keys)
    this.yours = Number.isInteger(yours) && yours > 0 ? yours : 0
    const state = this.state
    if (!state || state.ended || this._here(state)) {
      this.gone = null
      clearTimeout(this.timer)
    } else if (this.gone === null) {
      this.gone = this.now()
      this._wait(this.grace)
    }
    this._emit()
  }

  // The view is told the presentation closed once the grace is up by `now`, the clock `_left`
  // reads: a timer counts on the event loop's own clock, which can say the time went by a
  // millisecond before Date.now does, so one that fires before that waits the rest
  _wait(ms) {
    this.timer = setTimeout(() => {
      const rest = this.grace - (this.now() - this.gone)
      if (rest > 0) this._wait(rest)
      else this._emit()
    }, ms)
    this.timer.unref()
  }

  // This device left the call
  close() {
    this.closed = true
    clearInterval(this.beat)
    clearTimeout(this.timer)
    this.state = null
    this.gone = null
  }

  // Whether the presenter is in the call: this device, someone in it, or, for a state your other
  // device presents, one of your other devices
  _here(state) {
    if (this._own(state)) return true
    if (state.by === this.me) return this.yours > 0
    return this.keys.has(state.by)
  }

  // The presenter has been out of the call for longer than the grace
  _left() {
    const state = this.state
    if (!state || this._here(state)) return false
    return this.gone !== null && this.now() - this.gone >= this.grace
  }

  _mine() {
    const state = this.state
    if (!state || state.ended || !this._own(state)) throw new Error('You are not presenting')
    return state
  }

  // A new state, from here or from someone else's: shown, and said to the others if it is ours
  _set(state) {
    this.state = state
    this.gone = null
    clearTimeout(this.timer)
    this.roster(this.keys)
    if (this._own(state)) this.onSend(this.wire()) // a state only counts from its presenter
  }

  // The view, told only when it changed
  _emit() {
    if (this.closed) return
    const view = this.view
    const text = JSON.stringify(view)
    if (text === this.seen) return
    this.seen = text
    this.onChange(view)
  }

  _beat() {
    const state = this.state
    if (state && !state.ended && this._own(state)) this.onSend(this.wire())
  }
}

module.exports = {
  Deck,
  jpegSize,
  MAX_AREA,
  MAX_PAGES,
  MAX_NAME,
  MAX_SIDE,
  MAX_PAGE_BYTES,
  MAX_PAGE_CHARS,
  GRACE,
  deckOf,
  wantOf,
  pageOf,
  compare
}
