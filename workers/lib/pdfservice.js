const b4a = require('b4a')
const { PdfError } = require('./pdf')

const PAGE_TIME = { min: 100, max: 60000 }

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

  async function text(id, msg) {
    const number = Number.isInteger(msg.page) ? msg.page : null
    const current = doc
    if (!current) {
      send({ type: 'text', id, ok: false, page: number, reason: 'closed' })
      return
    }
    try {
      send({ type: 'text', id, ok: true, page: number, text: await current.text(number) })
    } catch (err) {
      if (current.broken && doc === current) doc = null
      send({ type: 'text', id, ok: false, page: number, reason: reasonOf(err) })
    }
  }

  return async (msg) => {
    if (!msg || typeof msg !== 'object') return
    const id = Number.isInteger(msg.id) ? msg.id : null
    if (msg.type === 'open') await open(id, msg)
    else if (msg.type === 'page') await page(id, msg)
    else if (msg.type === 'text') await text(id, msg)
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
