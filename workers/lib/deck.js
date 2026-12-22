const { performance } = require('perf_hooks')
const b4a = require('b4a')
const { TEXT, COUNT } = require('./limits')

const MAX_PAGES = COUNT.deckPages
const MAX_COUNT = 1000000
const MAX_NAME = TEXT.deckName.max
const MAX_SIDE = 8192
// cap decoded pixels so a 900 KB file can't make the window decode gigabytes
const MAX_AREA = 2 * 1920 * 1920
const MAX_PAGE_BYTES = 900 * 1024
const MAX_PAGE_CHARS = Math.ceil(MAX_PAGE_BYTES / 3) * 4 + 512
const GRACE = 4000
const BEAT = 10000

const HEX = /^[0-9a-f]+$/

function isDeckId(value) {
  return typeof value === 'string' && value.length >= 8 && value.length <= 32 && HEX.test(value)
}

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

function wantOf(value) {
  if (!value || typeof value !== 'object') return null
  const { deck, page } = value
  if (!isDeckId(deck)) return null
  if (!Number.isInteger(page) || page < 1 || page > MAX_PAGES) return null
  return { deck, page }
}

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
  const size = jpegSize(bytes)
  if (size === null || size.width > MAX_SIDE || size.height > MAX_SIDE) return null
  if (size.width * size.height > MAX_AREA) return null
  return { ...want, width, height, data: bytes }
}

function jpegSize(bytes) {
  let at = 2
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null
    const marker = bytes[at + 1]
    if (marker === 0xff) {
      at++
      continue
    }
    if (marker === 0xd9 || marker === 0xda) return null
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

class Deck {
  constructor({
    me,
    onSend,
    onChange,
    random,
    now = () => performance.now(),
    grace = GRACE,
    beat = BEAT
  }) {
    this.me = me
    this.onSend = onSend
    this.onChange = onChange
    this.random = random
    this.now = now
    this.grace = grace
    this.state = null
    this.dev = null
    this.keys = new Set()
    this.yours = 0
    this.gone = null
    this.seen = 'null'
    this.closed = false
    this.timer = null
    this.beat = setInterval(() => this._beat(), beat)
    this.beat.unref() // unref so a presentation never keeps the worker alive
  }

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

  wire() {
    return this.state && this._own(this.state) ? { ...this.state } : null
  }

  _own(state) {
    if (state.by !== this.me) return false
    return state.dev === undefined || state.dev === this.dev
  }

  _yours(state) {
    return state.by === this.me && state.dev !== undefined && state.dev !== this.dev
  }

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

  go(page) {
    const state = this._mine()
    if (!Number.isInteger(page) || page < 1 || page > state.pages) {
      throw new Error('That page is not in the document')
    }
    if (page === state.page) return
    this._set({ ...state, page, rev: state.rev + 1 })
  }

  stop() {
    const state = this._mine()
    this._set({ ...state, ended: true, rev: state.rev + 1 })
  }

  receive(wire, from) {
    const state = deckOf(wire)
    if (!state || state.by !== from) return
    if (state.by === this.me && !this._yours(state)) return
    if (this.state && compare(state, this.state) <= 0) return
    this._set(state)
  }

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

  // the loop clock can run a ms ahead of this clock, so an early timer waits the rest
  _wait(ms) {
    this.timer = setTimeout(() => {
      const rest = this.grace - (this.now() - this.gone)
      if (rest > 0) this._wait(rest)
      else this._emit()
    }, ms)
    this.timer.unref()
  }

  close() {
    this.closed = true
    clearInterval(this.beat)
    clearTimeout(this.timer)
    this.state = null
    this.gone = null
  }

  _here(state) {
    if (this._own(state)) return true
    if (state.by === this.me) return this.yours > 0
    return this.keys.has(state.by)
  }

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

  _set(state) {
    this.state = state
    this.gone = null
    clearTimeout(this.timer)
    this.roster(this.keys)
    if (this._own(state)) this.onSend(this.wire())
  }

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
