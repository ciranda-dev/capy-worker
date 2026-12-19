// Capy's PDF worker: the one place a presented PDF is read, in a Bare process of its
// own (a computer's: one more worker of the app, '/workers/pdf.js', which requires this file; a
// phone's: a worklet of its own). It holds no key, no store, no swarm and nothing of the rooms, and
// it never requires the room worker's code: it reads the file the view names over its pipe, draws
// the pages it is asked for, and answers (lib/pdfservice.js). The view hands those pages to the
// main worker, which never reads a PDF, and kills this worker when an answer is late, after a trap,
// and when presenting stops, then starts a fresh one when it needs one.
//
// PDFium runs compiled to WebAssembly (pdf-engine.js), where a memory bug a hostile file finds stays
// in the addon's linear memory, and its imports reach nothing of this realm. Once its native addons
// are loaded (the engine's, the JPEG codec's, the file system's), the process is sealed: Bare loads
// no native code into it after that (Bare.Addon.seal; what is compiled into the runtime stays).
// No argv is read: what it needs comes over the pipe.
const FramedStream = require('framed-stream')
const os = require('bare-os')
const { PdfReader } = require('./lib/pdf')
const { createPdfService } = require('./lib/pdfservice')
const { watchParent, aliveOf } = require('./lib/orphan')
const { isBareKit } = require('which-runtime')

const pipe = new FramedStream(Bare.IPC)
const send = (msg) => {
  if (!pipe.destroyed) pipe.write(JSON.stringify(msg))
}

// WebAssembly is missing where V8 runs without it (an iPhone's Bare): then nothing is read here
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
  // the app went away however it went (lib/orphan.js), as the AI worker does
  watchParent({ pipe, ppid: () => os.ppid(), alive: aliveOf(os.kill), gone: stop })
}

start()

async function start() {
  let available = false
  if (engine) {
    try {
      // an instance (the module compiles: WebAssembly is there), and the JPEG codec, which
      // bare-media loads the first time it encodes: both before the seal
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
