const FramedStream = require('framed-stream')
const os = require('bare-os')
const { PdfReader } = require('./lib/pdf')
const { createPdfService } = require('./lib/pdfservice')
const { watchParent, aliveOf } = require('./lib/orphan')
const { isBareKit } = require('./lib/runtime')

const pipe = new FramedStream(Bare.IPC)
const send = (msg) => {
  if (!pipe.destroyed) pipe.write(JSON.stringify(msg))
}

let engine = null
if (typeof WebAssembly !== 'undefined') {
  try {
    engine = require('./pdf-engine')
  } catch (err) {
    console.error('pdf engine:', err.message)
  }
}
const reader = new PdfReader(engine ? () => engine : null)
const handle = createPdfService({ reader, send })

function stop() {
  Bare.exit(0)
}

pipe.on('error', noop)
if (isBareKit) pipe.on('end', stop)
else {
  watchParent({ pipe, ppid: () => os.ppid(), alive: aliveOf(os.kill), gone: stop })
}

start()

async function start() {
  let available = false
  if (engine) {
    try {
      engine.instantiate()
      await engine.encode({ width: 1, height: 1, data: new Uint8Array(4) }, 80)
      available = reader.supported()
    } catch (err) {
      console.error('pdf engine:', err.message)
    }
  }
  let sealed = false
  if (typeof Bare.Addon.seal === 'function') {
    Bare.Addon.seal()
    sealed = true
  }
  pipe.on('data', (data) => {
    const text = data.toString()
    if (text === 'pear:shutdown') return stop()
    let msg
    try {
      msg = JSON.parse(text)
    } catch {
      return
    }
    handle(msg).catch((err) => console.error('pdf:', err.message))
  })
  send({ type: 'ready', available, sealed })
}

function noop() {}
