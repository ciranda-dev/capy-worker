const instantiate = require('bare-wasm-abi')
const { image } = require('bare-media')
const b4a = require('b4a')

const wasm = b4a.from(require('./pdfium/capy-pdfium.wasm.js'), 'base64')

exports.instantiate = () => instantiate(wasm, { wasi: { version: 'preview1' } })

exports.encode = (rgba, quality) => image.encode(rgba, { mimetype: 'image/jpeg', quality })
