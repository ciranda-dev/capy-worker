// Presenting a PDF in a call, read since 1.0.21 by the PDF worker (workers/pdf.js), a Bare
// process (a worklet on a phone) of its own that holds no key, no store and no swarm, and that the
// view kills when an answer is late: the computer and the phone open the document the same way, with
// PDFium compiled to WebAssembly (workers/pdf-engine.js). Before, the desktop's main process drew
// each page in Chromium's PDF viewer, and a phone couldn't present at all. Nothing of the file leaves
// this device: the PDF worker reads it from the path the system's file dialog gave, copies it into
// the addon's memory a piece at a time, and draws the pages asked for as JPEGs (what deck.js carries,
// and what apps from before 1.0.21 read); the view hands them to the main worker, which never reads
// a PDF. Each document has an addon instance of its own, let go when it closes, so a
// document's memory goes with it, and a trap in one (a memory bug a hostile file found) takes only
// that document down: it's said as 'broken' and the presentation ends.
//
// Every limit holds here, whatever the file says: its size (limits.js BYTES.deckFile), its pages
// (deck.js MAX_PAGES), a page's picture (SIDE pixels on its long side, at most MAX_SEND bytes, a
// smaller picture when the JPEG is bigger) and the time PDFium has to draw a page (PAGE_TIME,
// checked between the things it paints; the addon also refuses a page over 4096 × 4096 pixels).
const fs = require('fs')
const b4a = require('b4a')
const { BYTES } = require('./limits')
const { MAX_PAGES } = require('./deck')

const SIDE = 1920 // pixels of a page's picture on its long side, as the desktop's viewer drew it
const MAX_SEND = 480 * 1024 // bytes of a page's JPEG: deck.js takes 900 KB, and a person waits for each
const QUALITIES = [82, 70, 58, 46] // the JPEG's quality, tried in turn until it fits
const SHRINK = 0.8 // a page drawn smaller when even the lowest quality is too big…
const SHRINKS = 6 // …this many times at most
// ms PDFium has to draw a page, checked between the things it paints: under the 5 s the view gives
// an answer before it kills the worker, so a slow page says so rather than costs the document
const PAGE_TIME = 4000
const CHUNK = 1024 * 1024 // bytes of the file copied into the addon at a time
const KEEP = 8 // pages' pictures kept, so several people asking for one draw it once
const HEAD = 1024 // the first bytes, where a PDF says it is one ('%PDF-')

// Why a PDF can't be presented, or a page can't be drawn, in words the view has a sentence for:
// 'unavailable' (this device has no WebAssembly: an iPhone's Bare), 'not-pdf', 'too-big' (over
// BYTES.deckFile, or more pages than a presentation has), 'password', 'unreadable', 'page' (that
// page couldn't be drawn), 'slow' (PDFium ran out of time on it), 'closed' and 'broken' (the
// addon trapped: the document is gone)
class PdfError extends Error {
  constructor(reason, message = reason) {
    super(message)
    this.reason = reason
  }
}

// What PDFium's codes (the addon's) say, as a reason
const REASONS = {
  PDF_PASSWORD: 'password',
  PDF_FORMAT: 'unreadable',
  PDF_FILE: 'unreadable',
  PDF_SECURITY: 'unreadable',
  PDF_UNKNOWN: 'unreadable',
  PDF_MEMORY: 'too-big',
  PDF_LIMIT: 'page',
  PDF_PAGE: 'page',
  PDF_TIMEOUT: 'slow',
  PDF_CLOSED: 'closed',
  PDF_BUSY: 'broken',
  PDF_ARGUMENT: 'broken'
}

// An error from the addon as a PdfError: one with a code is PDFium's answer; anything else is the
// engine's (a RuntimeError, or a call into an instance that trapped before), which is a trap
function fromAddon(err) {
  if (err instanceof PdfError) return err
  const code = err && typeof err.code === 'string' ? err.code : ''
  if (Object.hasOwn(REASONS, code)) return new PdfError(REASONS[code], err.message)
  return new PdfError('broken', err && err.message ? err.message : 'The PDF reader stopped')
}

// The reader. `engine()` gives { instantiate(), encode(rgba, quality) } (workers/pdf.js), loaded the
// first time a PDF opens; null where this Bare has no WebAssembly. `limits` changes the numbers
// above (tests)
class PdfReader {
  constructor(engine, limits = {}) {
    this._engine = engine
    this._loaded = null
    this.limits = {
      file: BYTES.deckFile,
      side: SIDE,
      maxSend: MAX_SEND,
      pageTime: PAGE_TIME,
      chunk: CHUNK,
      keep: KEEP,
      ...limits
    }
  }

  // Whether this device has an engine to read a PDF with (WebAssembly)
  get available() {
    return typeof this._engine === 'function'
  }

  // Whether the engine loads here, so a PDF can be presented: the view asks before it offers it.
  // It loads the engine (once)
  supported() {
    try {
      this._load()
      return true
    } catch {
      return false
    }
  }

  _load() {
    if (!this.available) throw new PdfError('unavailable', 'This device has no WebAssembly')
    if (!this._loaded) {
      try {
        this._loaded = this._engine()
      } catch (err) {
        throw new PdfError('unavailable', err.message)
      }
    }
    return this._loaded
  }

  // The document at `file` (a path), opened: its name (`name`, or the file's without .pdf) and how
  // many pages it has. Rejects with a PdfError
  async openFile(file, { name = null } = {}) {
    const engine = this._load()
    if (typeof file !== 'string' || file === '') throw new PdfError('unreadable', 'No file')
    let fd
    try {
      fd = await call(fs.open, file, 'r')
    } catch (err) {
      throw new PdfError('unreadable', err.message)
    }
    try {
      const stat = await call(fs.fstat, fd)
      if (!stat.isFile() || stat.size < 8) throw new PdfError('not-pdf')
      if (stat.size > this.limits.file) throw new PdfError('too-big')
      const head = await readAt(fd, Math.min(HEAD, stat.size), 0)
      if (!b4a.includes(head, '%PDF-')) throw new PdfError('not-pdf')
      return await this._open(engine, fd, stat.size, titleOf(name, file))
    } finally {
      await call(fs.close, fd).catch(noop)
    }
  }

  async _open(engine, fd, size, name) {
    let addon
    let handle = null
    try {
      addon = engine.instantiate()
      handle = addon.reserve(size)
      for (let at = 0; at < size; at += this.limits.chunk) {
        const piece = await readAt(fd, Math.min(this.limits.chunk, size - at), at)
        if (piece.byteLength === 0) throw new PdfError('unreadable', 'The file got shorter')
        addon.fill(handle, at, piece)
      }
      addon.open(handle)
      const pages = addon.pageCount(handle)
      if (!Number.isInteger(pages) || pages < 1) throw new PdfError('unreadable', 'No pages')
      if (pages > MAX_PAGES) throw new PdfError('too-big', 'More pages than a presentation has')
      return new PdfDocument(this, addon, handle, { name, pages })
    } catch (err) {
      if (addon && handle !== null) attempt(() => addon.close(handle))
      throw fromAddon(err)
    }
  }
}

// One open document. `page(n)` draws page n (1 to pages) as { width, height, data } (a JPEG), one
// page at a time, keeping the last few; close() lets the addon go
class PdfDocument {
  constructor(reader, addon, handle, { name, pages }) {
    this.limits = reader.limits
    this.encode = (rgba, quality) => reader._loaded.encode(rgba, quality)
    this.addon = addon
    this.handle = handle
    this.name = name
    this.pages = pages
    this.closed = false
    this.broken = false
    this._pictures = new Map() // page -> its picture, the oldest first
    this._queue = Promise.resolve()
  }

  page(n) {
    if (!Number.isInteger(n) || n < 1 || n > this.pages) {
      return Promise.reject(new PdfError('page', 'That page is not in the document'))
    }
    const kept = this._pictures.get(n)
    if (kept) return Promise.resolve(kept)
    const job = this._queue.then(() => this._draw(n))
    this._queue = job.catch(noop)
    return job
  }

  async _draw(n) {
    if (this.closed) throw new PdfError(this.broken ? 'broken' : 'closed')
    const kept = this._pictures.get(n) // asked twice while it was drawn the first time
    if (kept) return kept
    try {
      const [w, h] = this.addon.pageSize(this.handle, n - 1)
      if (!(w > 0 && h > 0)) throw new PdfError('page', 'The page has no size')
      const scale = this.limits.side / Math.max(w, h)
      let width = Math.max(1, Math.round(w * scale))
      let height = Math.max(1, Math.round(h * scale))
      for (let step = 0; step <= SHRINKS; step++) {
        const rgba = this.addon.render(this.handle, n - 1, width, height, this.limits.pageTime)
        // what the encoder reads is exactly the picture asked for, whatever the addon returned
        if (!(rgba instanceof ArrayBuffer) || rgba.byteLength !== width * height * 4) {
          throw new PdfError('broken', 'The reader returned a picture of another size')
        }
        for (const quality of QUALITIES) {
          const data = await this.encode({ width, height, data: new Uint8Array(rgba) }, quality)
          if (this.closed) throw new PdfError('closed') // let go while it was encoded
          if (data.byteLength <= this.limits.maxSend) return this._keep(n, { width, height, data })
        }
        width = Math.max(1, Math.round(width * SHRINK))
        height = Math.max(1, Math.round(height * SHRINK))
      }
      throw new PdfError('page', 'The page is too detailed to send')
    } catch (err) {
      const failed = fromAddon(err)
      if (failed.reason === 'broken') {
        this.broken = true
        this.close()
      }
      throw failed
    }
  }

  _keep(n, picture) {
    this._pictures.set(n, picture)
    for (const old of this._pictures.keys()) {
      if (this._pictures.size <= this.limits.keep) break
      this._pictures.delete(old)
    }
    return picture
  }

  close() {
    if (this.closed) return
    this.closed = true
    this._pictures.clear()
    const addon = this.addon
    this.addon = null
    if (!this.broken) attempt(() => addon.close(this.handle))
  }
}

// The name a presentation shows: the one given, or the file's, without its .pdf
function titleOf(name, file) {
  const given = typeof name === 'string' ? name.trim() : ''
  const base = given || file.split(/[\\/]/).pop()
  return base.replace(/\.pdf$/i, '').trim() || 'PDF'
}

// `length` bytes of the file at `position` (fewer at its end)
async function readAt(fd, length, position) {
  const buffer = b4a.alloc(length)
  const read = await call(fs.read, fd, buffer, 0, length, position)
  return buffer.subarray(0, read)
}

// fs's callback functions as promises, the same in Node and in Bare
function call(fn, ...args) {
  return new Promise((resolve, reject) => {
    fn(...args, (err, value) => (err ? reject(err) : resolve(value)))
  })
}

function attempt(fn) {
  try {
    fn()
  } catch {}
}

function noop() {}

module.exports = {
  PdfReader,
  PdfDocument,
  PdfError,
  fromAddon,
  titleOf,
  SIDE,
  MAX_SEND,
  PAGE_TIME,
  CHUNK,
  KEEP
}
