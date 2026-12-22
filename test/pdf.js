const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const { PdfReader, PdfError, fromAddon, titleOf, SIDE } = require('../workers/lib/pdf')
const { MAX_PAGES } = require('../workers/lib/deck')

const PDF = b4a.from('%PDF-1.7\n' + 'x'.repeat(200) + '\n%%EOF\n')

const throws = (err) => () => {
  throw err
}

function coded(code) {
  const err = new Error('PDFium says ' + code)
  err.code = code
  return err
}

function engine(opts = {}) {
  const {
    pages = 3,
    size = () => [612, 792],
    render = null,
    open = null,
    close = null,
    reserve = null,
    instantiate = null,
    sizeOf = () => 1000,
    gate = null,
    text = () => ''
  } = opts
  const seen = { instantiate: 0, closed: [], renders: [], encodes: [], bytes: null }
  const make = () => {
    seen.instantiate++
    if (instantiate) instantiate()
    let bytes = null
    return {
      reserve(n) {
        if (reserve) reserve(n)
        bytes = b4a.alloc(n)
        return 5
      },
      fill(handle, at, piece) {
        b4a.copy(piece, bytes, at)
        seen.bytes = bytes
      },
      open(handle) {
        if (open) open(handle)
      },
      pageCount: () => (typeof pages === 'function' ? pages() : pages),
      pageSize: (handle, index) => size(index),
      render(handle, index, width, height, ms) {
        seen.renders.push([index + 1, width, height, ms])
        if (render) render(index + 1, width, height)
        return new ArrayBuffer(width * height * 4)
      },
      text: (handle, index, max) => text(index + 1, max),
      close(handle) {
        seen.closed.push(handle)
        if (close) close(handle)
      }
    }
  }
  const loaded = {
    instantiate: make,
    async encode({ width, height, data }, quality) {
      seen.encodes.push([width, height, quality, data.byteLength])
      if (gate) await gate()
      return b4a.alloc(sizeOf(width, height, quality))
    }
  }
  seen.engine = () => loaded
  return seen
}

async function file(t, bytes = PDF, name = 'Roadmap.pdf') {
  const dir = await t.tmp()
  const at = path.join(dir, name)
  fs.writeFileSync(at, bytes)
  return at
}

async function rejects(t, promise, reason, message) {
  try {
    await promise
    t.fail(message + ': it resolved')
  } catch (err) {
    t.ok(err instanceof PdfError, message + ': a PdfError')
    t.is(err.reason, reason, message)
  }
}

test('should say where a PDF can be read: an engine, and one that loads', async (t) => {
  const none = new PdfReader(null)
  t.absent(none.available, 'no WebAssembly: nothing to read with')
  t.absent(none.supported())
  await rejects(t, none.openFile('/x.pdf'), 'unavailable', 'opening one says so')

  let loads = 0
  const broken = new PdfReader(() => {
    loads++
    throw new Error('MODULE_NOT_FOUND: bare-media')
  })
  t.ok(broken.available, 'an engine to load')
  t.absent(broken.supported(), "that doesn't load")
  await rejects(t, broken.openFile('/x.pdf'), 'unavailable', 'opening one says so too')

  const seen = engine()
  let made = 0
  const reader = new PdfReader(() => {
    made++
    return seen.engine()
  })
  t.ok(reader.supported(), 'one that loads')
  t.ok(reader.supported())
  const doc = await reader.openFile(await file(t))
  doc.close()
  t.is(made, 1, 'loaded once')
  t.ok(loads >= 2, 'one that failed is tried again')
})

test('should take only a PDF of a sane size, from a file it can read', async (t) => {
  const seen = engine()
  const reader = new PdfReader(seen.engine, { file: 300 })

  await rejects(t, reader.openFile(''), 'unreadable', 'no path')
  await rejects(t, reader.openFile(42), 'unreadable', 'not a path')
  await rejects(t, reader.openFile(path.join(await t.tmp(), 'gone.pdf')), 'unreadable', 'missing')
  await rejects(t, reader.openFile(await t.tmp()), 'not-pdf', 'a folder')
  await rejects(t, reader.openFile(await file(t, b4a.from('%PDF-'))), 'not-pdf', 'too short')
  await rejects(
    t,
    reader.openFile(await file(t, b4a.alloc(400, 'a'))),
    'too-big',
    'over the size it takes'
  )
  await rejects(
    t,
    reader.openFile(await file(t, b4a.from('PNG and nothing else, long enough'))),
    'not-pdf',
    "its first bytes don't say PDF, whatever its name"
  )
  t.is(seen.instantiate, 0, 'none of them reached PDFium')
})

test('should copy the file into the addon a piece at a time and open it', async (t) => {
  const seen = engine({ pages: 7 })
  const reader = new PdfReader(seen.engine, { chunk: 16 })
  const doc = await reader.openFile(await file(t), { name: '  Plan for Q3.pdf  ' })
  t.alike(seen.bytes, PDF, 'every byte, where it goes')
  t.is(doc.pages, 7)
  t.is(doc.name, 'Plan for Q3', 'the name given, without .pdf')
  t.is(seen.instantiate, 1, 'an instance of its own')
  doc.close()
  doc.close()
  t.alike(seen.closed, [5], 'let go once')

  const other = await reader.openFile(await file(t, PDF, 'Budget.PDF'))
  t.is(other.name, 'Budget', "the file's name when none is given")
  t.is(seen.instantiate, 2, 'and another instance for the next document')
  other.close()
})

test("should say a file that got shorter while it was read can't be read", async (t) => {
  const seen = engine()
  const reader = new PdfReader(seen.engine, { chunk: 64 })
  const at = await file(t)
  const read = fs.read
  let calls = 0
  fs.read = (fd, buffer, offset, length, position, cb) => {
    if (++calls > 2) return cb(null, 0)
    return read(fd, buffer, offset, length, position, cb)
  }
  try {
    await rejects(t, reader.openFile(at), 'unreadable', 'the file got shorter')
  } finally {
    fs.read = read
  }
  t.alike(seen.closed, [5], 'what went in is let go')
})

test("should turn PDFium's answers into reasons", async (t) => {
  const at = await file(t)
  const cases = [
    [{ open: throws(coded('PDF_PASSWORD')) }, 'password', 'a password'],
    [{ open: throws(coded('PDF_FORMAT')) }, 'unreadable', 'damaged'],
    [{ open: throws(coded('PDF_SECURITY')) }, 'unreadable', 'a security handler'],
    [{ open: throws(new Error('unreachable')) }, 'broken', 'a trap'],
    [
      { open: throws(new Error('unreachable')), close: throws(new Error('crashed')) },
      'broken',
      'a trap, and an instance that refuses everything after'
    ],
    [{ reserve: throws(coded('PDF_MEMORY')) }, 'too-big', 'no memory for it'],
    [{ instantiate: throws(new Error('CompileError')) }, 'broken', 'no instance'],
    [{ pages: 0 }, 'unreadable', 'no pages'],
    [{ pages: () => 'many' }, 'unreadable', 'not a count'],
    [{ pages: MAX_PAGES + 1 }, 'too-big', 'more pages than a presentation has']
  ]
  for (const [opts, reason, message] of cases) {
    const seen = engine(opts)
    await rejects(t, new PdfReader(seen.engine).openFile(at), reason, message)
    if (!opts.reserve && !opts.instantiate) t.alike(seen.closed, [5], message + ': let go')
    else t.alike(seen.closed, [], message + ': nothing to let go')
  }
  const doc = await new PdfReader(engine({ pages: MAX_PAGES }).engine).openFile(at)
  t.is(doc.pages, MAX_PAGES, 'as many pages as a presentation has')
  doc.close()
})

test('should draw a page to fit, as a JPEG small enough to send, once', async (t) => {
  const seen = engine({ size: (index) => (index === 1 ? [792, 612] : [612, 792]) })
  const doc = await new PdfReader(seen.engine).openFile(await file(t))

  const first = await doc.page(1)
  t.alike([first.width, first.height], [1484, SIDE], 'a portrait page, SIDE pixels tall')
  t.is(first.data.byteLength, 1000)
  t.alike(seen.renders, [[1, 1484, SIDE, 4000]], 'drawn once, with 4 s to do it')
  t.alike(seen.encodes, [[1484, SIDE, 82, 1484 * SIDE * 4]], 'its RGBA, at the best quality')

  const landscape = await doc.page(2)
  t.alike([landscape.width, landscape.height], [SIDE, 1484], 'a landscape one, SIDE pixels wide')
  t.is(await doc.page(1), first, 'kept: drawn once')
  t.is(seen.renders.length, 2)

  const [a, b] = await Promise.all([doc.page(3), doc.page(3)])
  t.is(a, b, 'asked twice at once: drawn once')
  t.is(seen.renders.length, 3)

  for (const page of [0, 4, 1.5, '1']) {
    await rejects(t, doc.page(page), 'page', 'not a page of it: ' + page)
  }
  doc.close()
  await rejects(t, doc.page(2), 'closed', 'a closed document draws nothing')
})

test('should lower the quality, then the size, until a page fits what travels', async (t) => {
  const seen = engine({
    sizeOf: (width, height, quality) => (width > 1000 ? 900 * 1024 : quality > 60 ? 600 * 1024 : 1)
  })
  const doc = await new PdfReader(seen.engine).openFile(await file(t))
  const page = await doc.page(1)
  t.alike([page.width, page.height], [950, 1229], 'drawn smaller twice')
  t.alike(
    seen.encodes.map(([width, , quality]) => [width, quality]),
    [
      [1484, 82],
      [1484, 70],
      [1484, 58],
      [1484, 46],
      [1187, 82],
      [1187, 70],
      [1187, 58],
      [1187, 46],
      [950, 82],
      [950, 70],
      [950, 58]
    ]
  )
  doc.close()

  const huge = engine({ sizeOf: () => 2 * 1024 * 1024 })
  const never = await new PdfReader(huge.engine).openFile(await file(t))
  await rejects(t, never.page(1), 'page', 'a page no size makes small enough')
  t.is(huge.renders.length, 7, 'tried at seven sizes')
  t.absent(never.closed, 'the document goes on')
  never.close()
})

test("should say a page it can't draw, and go on with the others", async (t) => {
  const seen = engine({
    size: (index) => (index === 1 ? [0, 0] : [612, 792]),
    render: (page) => {
      if (page === 3) throw coded('PDF_TIMEOUT')
    }
  })
  const doc = await new PdfReader(seen.engine).openFile(await file(t))
  await rejects(t, doc.page(2), 'page', 'a page with no size')
  await rejects(t, doc.page(3), 'slow', 'one PDFium ran out of time on')
  t.ok(await doc.page(1), 'and the others still draw')
  doc.close()
})

test('should take a document down when its addon traps', async (t) => {
  const seen = engine({
    render: (page) => {
      if (page === 2) throw new Error('RuntimeError: memory access out of bounds')
    }
  })
  const doc = await new PdfReader(seen.engine).openFile(await file(t))
  const [two, one] = await Promise.allSettled([doc.page(2), doc.page(1)])
  t.is(two.reason.reason, 'broken', 'the page that trapped')
  t.is(one.reason.reason, 'broken', 'and the one after it: the document is gone')
  t.ok(doc.closed && doc.broken)
  t.alike(seen.closed, [], 'a trapped instance is not called again')
  await rejects(t, doc.page(3), 'broken', 'nothing draws after')
})

test('should take a document down when its addon returns a picture of another size', async (t) => {
  const seen = engine()
  const doc = await new PdfReader(() => {
    const loaded = seen.engine()
    return {
      ...loaded,
      instantiate: () => ({ ...loaded.instantiate(), render: () => new ArrayBuffer(16) })
    }
  }).openFile(await file(t))
  await rejects(t, doc.page(1), 'broken', 'not the pixels asked for: never encoded')
  t.is(seen.encodes.length, 0)
  t.ok(doc.closed && doc.broken)
})

test('should keep only the last pages drawn', async (t) => {
  const seen = engine()
  const doc = await new PdfReader(seen.engine, { keep: 2 }).openFile(await file(t))
  await doc.page(1)
  await doc.page(2)
  await doc.page(3)
  await doc.page(1)
  t.alike(
    seen.renders.map(([page]) => page),
    [1, 2, 3, 1],
    'the oldest went'
  )
  doc.close()
})

test('should drop a page that was drawn while the document closed', async (t) => {
  let release
  const seen = engine({ gate: () => new Promise((resolve) => (release = resolve)) })
  const doc = await new PdfReader(seen.engine).openFile(await file(t))
  const page = doc.page(1)
  while (!release) await new Promise((resolve) => setImmediate(resolve))
  doc.close()
  release()
  await rejects(t, page, 'closed', 'closed while it was encoded')
})

test('should name a presentation and read what the addon throws', (t) => {
  t.is(titleOf(null, '/Users/x/Plan.pdf'), 'Plan')
  t.is(titleOf('', 'C:\\Docs\\Deck.Pdf'), 'Deck')
  t.is(titleOf('  ', '/a/.pdf'), 'PDF', 'nothing left: PDF')
  t.is(titleOf('Q3 review', '/a/b.pdf'), 'Q3 review')
  t.is(titleOf(7, '/a/notes'), 'notes')

  const mine = new PdfError('slow')
  t.is(fromAddon(mine), mine)
  t.is(fromAddon(coded('PDF_LIMIT')).reason, 'page')
  t.is(fromAddon(coded('PDF_CLOSED')).reason, 'closed')
  t.is(fromAddon(coded('PDF_BUSY')).reason, 'broken')
  t.is(fromAddon(coded('PDF_ARGUMENT')).reason, 'broken')
  t.is(fromAddon(coded('PDF_FILE')).reason, 'unreadable')
  t.is(fromAddon(coded('PDF_UNKNOWN')).reason, 'unreadable')
  t.is(fromAddon(coded('PDF_PAGE')).reason, 'page')
  t.is(fromAddon(coded('toString')).reason, 'broken', 'a code that is no answer of its own')
  t.is(fromAddon(null).reason, 'broken')
  t.is(fromAddon(null).message, 'The PDF reader stopped')
  t.is(fromAddon({}).message, 'The PDF reader stopped')
  t.is(new PdfError('page').message, 'page')
})

test('should read a page’s text as one plain line, cut to what a slide keeps', async (t) => {
  const asked = []
  const seen = engine({
    text: (page, max) => {
      asked.push([page, max])
      if (page === 2) return '  Road\uFFFEmap\r\n2027' + String.fromCharCode(2) + '\tbeta  '
      if (page === 3) return 'w'.repeat(1999) + '😀'.repeat(2)
      throw coded('PDF_PAGE')
    }
  })
  const doc = await new PdfReader(seen.engine).openFile(await file(t))
  t.is(
    await doc.text(2),
    'Roadmap 2027 beta',
    'a line-end hyphen joins the word; breaks, tabs and control characters are spaces'
  )
  t.is(await doc.text(3), 'w'.repeat(1999), 'cut to 2000, and never inside a pair')
  await rejects(t, doc.text(1), 'page', 'a page PDFium can’t read')
  await rejects(t, doc.text(4), 'page', 'a page past the end')
  await rejects(t, doc.text(0.5), 'page', 'no page at all')
  t.alike(asked, [
    [2, 4000],
    [3, 4000],
    [1, 4000]
  ])
  doc.close()
  await rejects(t, doc.text(2), 'closed', 'a closed document reads nothing')
})

test('should take a document down when its addon traps while reading text', async (t) => {
  let reads = 0
  const seen = engine({
    text: () => {
      reads++
      throw new Error('unreachable')
    }
  })
  const doc = await new PdfReader(seen.engine).openFile(await file(t))
  await rejects(t, doc.text(1), 'broken', 'a trap')
  await rejects(t, doc.text(1), 'broken', 'and it stays down')
  t.is(reads, 1, 'without reading again')
  t.ok(doc.broken)
  t.ok(doc.closed)
  t.alike(seen.closed, [], 'a trapped addon is not called again')
})
