// The engine of the PDF worker (workers/pdf.js runs it, lib/pdf.js does the rest):
// PDFium compiled to WebAssembly (addons/pdfium, built into pdfium/capy-pdfium.wasm.js), which
// bare-wasm-abi runs as a Bare addon, and bare-media's JPEG encoder for the pages' pictures. A memory
// bug a hostile PDF finds in PDFium stays in that addon's own linear memory (bare-wasm-abi's threat
// model); the addon is given no file, stream, randomness or network, only the clocks it reads its
// deadline from (bare-wasi's default), and it imports nothing of libjs that reaches the realm (no
// call into JavaScript, no global, no property it isn't handed: test/pdf-wasm.js holds the list).
// Bare-only (bare-wasm-abi, bare-media), so it lives outside workers/lib as previews.js does.
const instantiate = require('bare-wasm-abi')
const { image } = require('bare-media')
const b4a = require('b4a')

// The module's bytes, read the first time someone presents. They are a base64 string in a module of
// their own, not a .wasm file: the phone's bundle (bare-pack's .bundle.js) is a UTF-8 string, which
// carries text intact but would mangle a binary import's bytes, and every file after it
const wasm = b4a.from(require('./pdfium/capy-pdfium.wasm.js'), 'base64')

// A new instance of the addon, with its own linear memory: one per document
exports.instantiate = () => instantiate(wasm, { wasi: { version: 'preview1' } })

// A page's RGBA pixels ({ width, height, data }) as a JPEG of that quality (1 to 100)
exports.encode = (rgba, quality) => image.encode(rgba, { mimetype: 'image/jpeg', quality })
