const fs = require('fs')
const b4a = require('b4a')
const { BYTES, TEXT } = require('./limits')
const { MAX_PAGES } = require('./deck')

const SIDE = 1920
const MAX_SEND = 480 * 1024
const QUALITIES = [82, 70, 58, 46]
const SHRINK = 0.8
const SHRINKS = 6
const PAGE_TIME = 4000
const CHUNK = 1024 * 1024
const KEEP = 8
const HEAD = 1024
const MAX_TEXT = TEXT.slide.max

class PdfError extends Error {
  constructor(reason, message = reason) {
    super(message)
    this.reason = reason
  }
}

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

function fromAddon(err) {
  if (err instanceof PdfError) return err
  const code = err && typeof err.code === 'string' ? err.code : ''
  if (Object.hasOwn(REASONS, code)) return new PdfError(REASONS[code], err.message)
  return new PdfError('broken', err && err.message ? err.message : 'The PDF reader stopped')
}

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

  get available() {
    return typeof this._engine === 'function'
  }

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
    this._pictures = new Map()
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
    const kept = this._pictures.get(n)
    if (kept) return kept
    try {
      const [w, h] = this.addon.pageSize(this.handle, n - 1)
      if (!(w > 0 && h > 0)) throw new PdfError('page', 'The page has no size')
      const scale = this.limits.side / Math.max(w, h)
      let width = Math.max(1, Math.round(w * scale))
      let height = Math.max(1, Math.round(h * scale))
      for (let step = 0; step <= SHRINKS; step++) {
        const rgba = this.addon.render(this.handle, n - 1, width, height, this.limits.pageTime)
        if (!(rgba instanceof ArrayBuffer) || rgba.byteLength !== width * height * 4) {
          throw new PdfError('broken', 'The reader returned a picture of another size')
        }
        for (const quality of QUALITIES) {
          const data = await this.encode({ width, height, data: new Uint8Array(rgba) }, quality)
          if (this.closed) throw new PdfError('closed')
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

  text(n) {
    if (!Number.isInteger(n) || n < 1 || n > this.pages) {
      return Promise.reject(new PdfError('page', 'That page is not in the document'))
    }
    const job = this._queue.then(() => this._read(n))
    this._queue = job.catch(noop)
    return job
  }

  _read(n) {
    if (this.closed) throw new PdfError(this.broken ? 'broken' : 'closed')
    try {
      const text = this.addon.text(this.handle, n - 1, MAX_TEXT * 2)
      // PDFium marks a hyphen that ends a line, and a glyph it can't map, with U+FFFE
      const plain = text
        .replace(/\uFFFE/g, '')
        .replace(/[\s\p{Cc}]+/gu, ' ')
        .trim()
        .slice(0, MAX_TEXT)
      // a cut can leave a lone high surrogate, which UTF-8 turns into U+FFFD
      return plain.replace(/[\uD800-\uDBFF]$/, '').trimEnd()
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

function titleOf(name, file) {
  const given = typeof name === 'string' ? name.trim() : ''
  const base = given || file.split(/[\\/]/).pop()
  return base.replace(/\.pdf$/i, '').trim() || 'PDF'
}

async function readAt(fd, length, position) {
  const buffer = b4a.alloc(length)
  const read = await call(fs.read, fd, buffer, 0, length, position)
  return buffer.subarray(0, read)
}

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
