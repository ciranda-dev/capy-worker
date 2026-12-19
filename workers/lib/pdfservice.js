// The PDF worker's side of its pipe (workers/pdf.js wires it to the pipe): one JSON
// object per frame, `type` the tag, and `id` the request's, given back in its answer. One document
// is open at a time; a new one lets the one before go.
//
//   open { id, path, name? }  → opened { id, ok: true, name, pages } or { id, ok: false, reason }
//   page { id, page }         → page { id, ok: true, page, width, height, data } (data: the JPEG in
//                               base64) or { id, ok: false, page, reason }
//   close { id }              → closed { id }
//   config { id, pageTime }   → configured { id, pageTime }: the time PDFium has for a page (ms)
//
// The reasons are lib/pdf.js's ('unavailable', 'not-pdf', 'too-big', 'password', 'unreadable',
// 'page', 'slow', 'closed', 'broken'), or 'failed'. A document that broke (its addon trapped) is let
// go here; the view kills this worker after one anyway (it may hold memory a trap left).
const b4a = require('b4a')
const { PdfError } = require('./pdf')

const PAGE_TIME = { min: 100, max: 60000 } // what config may set, ms

function createPdfService({ reader, send }) {
  let doc = null

  function close() {
    if (doc) doc.close()
    doc = null
  }

  async function open(id, msg) {
    close()
    try {
      const name = typeof msg.name === 'string' ? msg.name : null
      doc = await reader.openFile(msg.path, { name })
      send({ type: 'opened', id, ok: true, name: doc.name, pages: doc.pages })
    } catch (err) {
      send({ type: 'opened', id, ok: false, reason: reasonOf(err) })
    }
  }

  async function page(id, msg) {
    const number = Number.isInteger(msg.page) ? msg.page : null
    const current = doc
    if (!current) {
      send({ type: 'page', id, ok: false, page: number, reason: 'closed' })
      return
    }
    try {
      const picture = await current.page(number)
      send({
        type: 'page',
        id,
        ok: true,
        page: number,
        width: picture.width,
        height: picture.height,
        data: b4a.toString(picture.data, 'base64')
      })
    } catch (err) {
      if (current.broken && doc === current) doc = null
      send({ type: 'page', id, ok: false, page: number, reason: reasonOf(err) })
    }
  }

  return async (msg) => {
    if (!msg || typeof msg !== 'object') return
    const id = Number.isInteger(msg.id) ? msg.id : null
    if (msg.type === 'open') await open(id, msg)
    else if (msg.type === 'page') await page(id, msg)
    else if (msg.type === 'close') {
      close()
      send({ type: 'closed', id })
    } else if (msg.type === 'config') {
      const ms = msg.pageTime
      if (Number.isInteger(ms) && ms >= PAGE_TIME.min && ms <= PAGE_TIME.max) {
        reader.limits.pageTime = ms
      }
      send({ type: 'configured', id, pageTime: reader.limits.pageTime })
    }
  }
}

function reasonOf(err) {
  return err instanceof PdfError ? err.reason : 'failed'
}

module.exports = { createPdfService, PAGE_TIME }
