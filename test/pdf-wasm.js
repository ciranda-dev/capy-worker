// The real PDF reader: PDFium compiled to WebAssembly (workers/pdfium/
// capy-pdfium.wasm.js, addons/pdfium) through bare-wasm-abi, and bare-media's JPEG encoder
// (workers/pdf-engine.js), under lib/pdf.js. A document is written here, opened, drawn and decoded again;
// a damaged one and a page too heavy to draw in time are refused; and the picture is one deck.js
// takes from the wire. Bare-only (bare-wasm-abi, bare-media); in Node it is skipped.
const test = require('brittle')

if (typeof Bare === 'undefined') {
  test.skip('the WebAssembly PDF reader runs in Bare', () => {})
} else {
  run()
}

function run() {
  const fs = require('fs')
  const path = require('path')
  const b4a = require('b4a')
  const { image } = require('bare-media')
  const engine = require('../workers/pdf-engine')
  const { PdfReader } = require('../workers/lib/pdf')
  const { pageOf } = require('../workers/lib/deck')

  // A PDF of one page per content stream (or { content, box }): Helvetica (one of the 14 fonts
  // every reader has) and a Letter page unless `box` says otherwise
  function pdfOf(pages) {
    const contents = pages.map((page) => (typeof page === 'string' ? page : page.content))
    const boxes = pages.map((page) => (typeof page === 'string' ? null : page.box))
    const kids = contents.map((_, i) => `${3 + i * 2} 0 R`).join(' ')
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      `<< /Type /Pages /Kids [${kids}] /Count ${contents.length} >>`
    ]
    contents.forEach((content, i) => {
      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [${(boxes[i] || [0, 0, 612, 792]).join(' ')}] ` +
          `/Contents ${4 + i * 2} 0 R ` +
          '/Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> >>'
      )
      objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`)
    })
    let out = '%PDF-1.4\n'
    const offsets = objects.map((object, i) => {
      const at = out.length
      out += `${i + 1} 0 obj\n${object}\nendobj\n`
      return at
    })
    const xref = out.length
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    for (const at of offsets) out += String(at).padStart(10, '0') + ' 00000 n \n'
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
    return b4a.from(out)
  }

  async function write(t, bytes, name = 'Plan.pdf') {
    const at = path.join(await t.tmp(), name)
    fs.writeFileSync(at, bytes)
    return at
  }

  test('should draw a real page with the WebAssembly PDFium, as a JPEG the call takes', async (t) => {
    const reader = new PdfReader(() => engine)
    t.ok(reader.supported(), 'the addon loads: it imports nothing but the ABI and WASI')
    const red = '1 0 0 rg 0 0 306 792 re f'
    const words = 'BT /F1 48 Tf 0 0 1 rg 72 600 Td (Capy) Tj ET'
    const landscape = '0 0.5 0 rg 0 0 792 612 re f'
    const file = await write(
      t,
      pdfOf([red + '\n' + words, { content: landscape, box: [0, 0, 792, 612] }])
    )
    const doc = await reader.openFile(file)
    t.is(doc.pages, 2)
    t.is(doc.name, 'Plan')

    const first = await doc.page(1)
    t.alike([first.width, first.height], [1484, 1920], 'a Letter page to fit 1920 pixels')
    t.alike([...first.data.subarray(0, 3)], [0xff, 0xd8, 0xff], 'a JPEG')
    const rgba = await image.decode(first.data)
    const at = (x, y) => [
      ...rgba.data.subarray((y * rgba.width + x) * 4, (y * rgba.width + x) * 4 + 3)
    ]
    const [r, g, b] = at(100, 1800)
    t.ok(r > 200 && g < 60 && b < 60, 'the left half is red: ' + [r, g, b])
    const [r2, g2, b2] = at(1400, 1800)
    t.ok(r2 > 230 && g2 > 230 && b2 > 230, 'the right half is the white page: ' + [r2, g2, b2])

    const wire = pageOf({
      deck: 'ab'.repeat(8),
      page: 1,
      width: first.width,
      height: first.height,
      data: b4a.toString(first.data, 'base64')
    })
    t.ok(wire, 'the picture is one deck.js takes from the wire (and apps before 1.0.21 too)')

    const second = await doc.page(2)
    t.alike([second.width, second.height], [1920, 1484], 'a landscape page')
    doc.close()
  })

  // What the addon may call: these libjs functions and WASI preview 1, nothing else. None of them
  // calls into JavaScript, reads a global or a property it wasn't handed, or compiles code, so
  // even a PDFium a hostile file took over can only answer wrong or run out of time (the view
  // kills it then): it can't reach this realm. A new import here is a decision, not a rebuild
  test('should import nothing of the realm but what the binding needs', (t) => {
    const { Module } = require('bare-wasm')
    const bytes = b4a.from(require('../workers/pdfium/capy-pdfium.wasm.js'), 'base64')
    const imports = Module.imports(new Module(bytes))
    const libjs = imports
      .filter((entry) => entry.module === 'env')
      .map((entry) => entry.name)
      .sort()
    t.alike(libjs, [
      'js_create_array_with_length',
      'js_create_arraybuffer',
      'js_create_double',
      'js_create_function',
      'js_create_int32',
      'js_create_uint32',
      'js_get_callback_info',
      'js_get_typedarray_info',
      'js_get_value_string_utf8',
      'js_get_value_uint32',
      'js_is_number',
      'js_is_typedarray',
      'js_set_element',
      'js_set_named_property',
      'js_throw_error',
      'js_typeof'
    ])
    const others = imports.filter(
      (entry) => entry.module !== 'env' && entry.module !== 'wasi_snapshot_preview1'
    )
    t.alike(others, [], 'and WASI preview 1, which bare-wasi gives only the clocks')
  })

  test('should refuse a damaged PDF, and give up on a page past its time', async (t) => {
    const reader = new PdfReader(() => engine, { pageTime: 30 })
    const good = pdfOf(['0 0 1 rg 10 10 100 100 re f'])
    const damaged = b4a.concat([good.subarray(0, 40), b4a.alloc(200, 0x20)])
    try {
      await reader.openFile(await write(t, damaged))
      t.fail('a damaged PDF opened')
    } catch (err) {
      t.is(err.reason, 'unreadable', 'a damaged PDF')
    }

    let lines = '0.1 w\n'
    for (let i = 0; i < 120000; i++) {
      lines += `${(i * 7) % 600} ${(i * 13) % 780} m ${(i * 11) % 600} ${(i * 17) % 780} l S\n`
    }
    const heavy = await reader.openFile(await write(t, pdfOf([lines]), 'Heavy.pdf'))
    try {
      await heavy.page(1)
      t.fail('the heavy page was drawn in 30 ms')
    } catch (err) {
      t.is(err.reason, 'slow', 'past its time: PDFium stops between what it paints')
    }
    t.absent(heavy.closed, 'and the document goes on')
    heavy.close()
  })
}
