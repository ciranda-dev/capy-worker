const test = require('brittle')
const b4a = require('b4a')
const { createPdfService, PAGE_TIME } = require('../workers/lib/pdfservice')
const { PdfError } = require('../workers/lib/pdf')

function setup(opts = {}) {
  const sent = []
  const closed = []
  const docs = []
  const reader = {
    limits: { pageTime: 4000 },
    async openFile(path, { name }) {
      if (opts.open) await opts.open(path)
      const doc = {
        name: name || 'Plan',
        pages: 3,
        broken: false,
        close: () => closed.push(doc),
        page(n) {
          if (opts.page) return Promise.resolve().then(() => opts.page(n, doc))
          return Promise.resolve({ width: 10, height: 20, data: b4a.from('jpeg') })
        },
        text(n) {
          if (opts.text) return Promise.resolve().then(() => opts.text(n, doc))
          return Promise.resolve('Page ' + n)
        }
      }
      docs.push(doc)
      return doc
    }
  }
  const handle = createPdfService({ reader, send: (msg) => sent.push(msg) })
  return { handle, sent, closed, docs, reader }
}

test('should open a PDF, draw its pages and answer each request with its id', async (t) => {
  const { handle, sent, closed, docs } = setup()
  await handle({ type: 'page', id: 1, page: 1 })
  await handle({ type: 'open', id: 2, path: '/a.pdf', name: 'Roadmap' })
  await handle({ type: 'page', id: 3, page: 2 })
  await handle({ type: 'page', id: 'x', page: 'two' })
  await handle({ type: 'open', id: 4, path: '/b.pdf', name: 7 })
  await handle({ type: 'close', id: 5 })
  await handle({ type: 'close' })
  await handle(null)
  await handle('open')
  await handle({ type: 'unknown', id: 6 })
  t.alike(sent, [
    { type: 'page', id: 1, ok: false, page: 1, reason: 'closed' },
    { type: 'opened', id: 2, ok: true, name: 'Roadmap', pages: 3 },
    { type: 'page', id: 3, ok: true, page: 2, width: 10, height: 20, data: 'anBlZw==' },
    { type: 'page', id: null, ok: true, page: null, width: 10, height: 20, data: 'anBlZw==' },
    { type: 'opened', id: 4, ok: true, name: 'Plan', pages: 3 },
    { type: 'closed', id: 5 },
    { type: 'closed', id: null }
  ])
  t.alike(closed, [docs[0], docs[1]], 'a new document let the first go, close the second')
})

test('should say why a PDF or a page fails, and let a broken document go', async (t) => {
  const { handle, sent } = setup({
    open: (path) => {
      if (path === '/locked.pdf') throw new PdfError('password')
      if (path === '/odd.pdf') throw new Error('something else')
    },
    page: (n, doc) => {
      if (n === 2) throw new PdfError('slow')
      doc.broken = true
      throw new PdfError('broken')
    }
  })
  await handle({ type: 'open', id: 1, path: '/locked.pdf' })
  await handle({ type: 'open', id: 2, path: '/odd.pdf' })
  await handle({ type: 'open', id: 3, path: '/a.pdf' })
  await handle({ type: 'page', id: 4, page: 2 })
  await handle({ type: 'page', id: 5, page: 3 })
  await handle({ type: 'page', id: 6, page: 1 })
  t.alike(sent, [
    { type: 'opened', id: 1, ok: false, reason: 'password' },
    { type: 'opened', id: 2, ok: false, reason: 'failed' },
    { type: 'opened', id: 3, ok: true, name: 'Plan', pages: 3 },
    { type: 'page', id: 4, ok: false, page: 2, reason: 'slow' },
    { type: 'page', id: 5, ok: false, page: 3, reason: 'broken' },
    { type: 'page', id: 6, ok: false, page: 1, reason: 'closed' }
  ])
})

test('should keep a page whose document was replaced while it was drawn apart', async (t) => {
  let release
  const { handle, sent } = setup({
    page: (n, doc) => {
      doc.broken = true
      return new Promise((resolve, reject) => {
        release = () => reject(new PdfError('broken'))
      })
    }
  })
  await handle({ type: 'open', id: 1, path: '/a.pdf' })
  const drawing = handle({ type: 'page', id: 2, page: 1 })
  await handle({ type: 'open', id: 3, path: '/b.pdf' })
  release()
  await drawing
  await handle({ type: 'close', id: 4 })
  t.alike(
    sent.map((msg) => [msg.type, msg.id, msg.ok, msg.reason]),
    [
      ['opened', 1, true, undefined],
      ['opened', 3, true, undefined],
      ['page', 2, false, 'broken'],
      ['closed', 4, undefined, undefined]
    ],
    'the new document stays open'
  )
})

test("should set PDFium's time for a page only within its bounds", async (t) => {
  const { handle, sent, reader } = setup()
  await handle({ type: 'config', id: 1, pageTime: 60000 })
  await handle({ type: 'config', id: 2, pageTime: 60001 })
  await handle({ type: 'config', id: 3, pageTime: PAGE_TIME.min - 1 })
  await handle({ type: 'config', id: 4, pageTime: '500' })
  await handle({ type: 'config', id: 5, pageTime: PAGE_TIME.min })
  t.alike(
    sent.map((msg) => msg.pageTime),
    [60000, 60000, 60000, 60000, 100]
  )
  t.is(reader.limits.pageTime, 100)
})

test('should read a page’s text for the slides, and say why it can’t', async (t) => {
  const { handle, sent } = setup({
    text: (n, doc) => {
      if (n === 1) return 'Roadmap'
      if (n === 2 || n === null) throw new PdfError('page')
      doc.broken = true
      throw new PdfError('broken')
    }
  })
  await handle({ type: 'text', id: 1, page: 1 })
  await handle({ type: 'open', id: 2, path: '/a.pdf' })
  await handle({ type: 'text', id: 3, page: 1 })
  await handle({ type: 'text', id: 4, page: 2 })
  await handle({ type: 'text', id: 5, page: '2' })
  await handle({ type: 'text', id: 6, page: 3 })
  await handle({ type: 'text', id: 7, page: 1 })
  t.alike(sent, [
    { type: 'text', id: 1, ok: false, page: 1, reason: 'closed' },
    { type: 'opened', id: 2, ok: true, name: 'Plan', pages: 3 },
    { type: 'text', id: 3, ok: true, page: 1, text: 'Roadmap' },
    { type: 'text', id: 4, ok: false, page: 2, reason: 'page' },
    { type: 'text', id: 5, ok: false, page: null, reason: 'page' },
    { type: 'text', id: 6, ok: false, page: 3, reason: 'broken' },
    { type: 'text', id: 7, ok: false, page: 1, reason: 'closed' }
  ])
})
