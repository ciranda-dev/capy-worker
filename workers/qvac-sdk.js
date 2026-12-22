const { performance } = require('perf_hooks')
const os = require('bare-os')
const path = require('bare-path')
const { isBareKit } = require('./lib/runtime')
const live = require('./lib/live')
const asr = require('./lib/asr')
const translation = require('./lib/translate')
const phone = require('./lib/phone')

const PHONE = isBareKit
// the phone's app never asks to read a screen or a picture
const KINDS = PHONE ? ['asr', 'llm', 'embed'] : ['asr', 'llm', 'embed', 'ocr']
const ENGINES = {
  asr: asr.ENGINES,
  llm: ['llamacpp-completion'],
  embed: ['llamacpp-embedding'],
  ocr: ['ggml-ocr']
}
const MODELS_DIR = path.join(PHONE ? phoneHome() : os.homedir(), '.qvac', 'models')

function phoneHome() {
  try {
    const { HOME_DIR: home } = JSON.parse(Bare.argv[2])
    if (typeof home === 'string' && path.isAbsolute(home)) return home
  } catch {}
  return os.homedir()
}

const config = {
  asr: { model: PHONE ? phone.DEFAULTS.asr : 'WHISPER_BASE_Q8_0', language: 'auto' },
  llm: {
    model: PHONE ? phone.DEFAULTS.llm : 'QWEN3_1_7B_INST_Q4',
    ctxSize: PHONE ? phone.CTX : 8192
  },
  embed: { model: PHONE ? phone.DEFAULTS.embed : 'EMBEDDINGGEMMA_300M_Q4_0' },
  ocr: { model: 'OCR_DOCTR_RECOGNIZER', detector: 'OCR_DOCTR_DETECTOR' }
}

let sdk = null
let booting = null
const loaded = { asr: null, llm: null, embed: null, image: null, ocr: null }
const nmt = new Map()
const loadsAsked = new Set()
const queues = {
  asr: Promise.resolve(),
  llm: Promise.resolve(),
  nmt: Promise.resolve(),
  embed: Promise.resolve(),
  image: Promise.resolve(),
  tts: Promise.resolve(),
  ocr: Promise.resolve(),
  fit: Promise.resolve()
}
const inflight = new Map()
const cancelled = new Set()
let primed = null
let primeTimer = null

function boot() {
  if (!booting) {
    booting = (async () => {
      const imported = await import('@qvac/inference')
      const { whisperPlugin } = await import('@qvac/inference/whispercpp-transcription/plugin')
      if (PHONE) {
        const { llmPlugin } = await import('@qvac/inference/llamacpp-completion/plugin')
        const { nmtPlugin } = await import('@qvac/inference/nmtcpp-translation/plugin')
        const { embeddingsPlugin } = await import('@qvac/inference/llamacpp-embedding/plugin')
        imported.registerPlugin(whisperPlugin)
        imported.registerPlugin(llmPlugin)
        imported.registerPlugin(nmtPlugin)
        imported.registerPlugin(embeddingsPlugin)
        sdk = imported
        return sdk
      }
      const { llmPlugin } = await import('@qvac/inference/llamacpp-completion/plugin')
      const { nmtPlugin } = await import('@qvac/inference/nmtcpp-translation/plugin')
      const { embeddingsPlugin } = await import('@qvac/inference/llamacpp-embedding/plugin')
      const { parakeetPlugin } = await import('@qvac/inference/parakeet-transcription/plugin')
      imported.registerPlugin(whisperPlugin)
      imported.registerPlugin(parakeetPlugin)
      imported.registerPlugin(llmPlugin)
      imported.registerPlugin(nmtPlugin)
      imported.registerPlugin(embeddingsPlugin)
      sdk = imported
      await forgetPrime()
      return sdk
    })()
    booting.catch(() => {
      booting = null
    })
  }
  return booting
}

let ocr = null

// imported on the first picture read, so a build without the reader's addon starts all the same
function readerPlugin() {
  ocr ??= import('@qvac/inference/ggml-ocr/plugin')
    .then(({ ocrPlugin }) => sdk.registerPlugin(ocrPlugin))
    .catch((err) => {
      ocr = null
      throw err
    })
  return ocr
}

function queue(kind, job) {
  const run = queues[kind].then(job)
  queues[kind] = run.catch(noop)
  return run
}

function configOf(kind, modelSrc, { gpu = false, language = config.asr.language, vad } = {}) {
  if (kind === 'asr') return asr.loadConfig(modelSrc, language, { gpu, vad: vad ?? vadSrc() })
  if (kind === 'llm') return { ctxSize: config.llm.ctxSize }
  return {}
}

async function forgetPrime() {
  clearTimeout(primeTimer)
  primeTimer = null
  primed = null
  if (PHONE || !sdk || typeof sdk.deleteCache !== 'function') return
  try {
    await sdk.deleteCache({ kvCacheKey: live.PRIME_KEY })
  } catch (err) {
    console.error('qvac: could not remove the catch-up read ahead:', err?.message)
  }
}

function keepPrime(read) {
  primed = read
  clearTimeout(primeTimer)
  primeTimer = setTimeout(() => queue('llm', forgetPrime).catch(noop), live.PRIME_TTL)
}

function cancelError() {
  const err = new Error('Cancelled')
  err.cancelled = true
  return err
}

function coded(message, why, extra = {}) {
  const err = new Error(message)
  err.why = why
  Object.assign(err, extra)
  return err
}

function inCallError() {
  const err = new Error(phone.IN_CALL)
  err.cancelled = true
  return err
}

function cancel(id) {
  cancelled.add(id)
  const requestId = inflight.get(id)
  if (requestId && sdk) sdk.cancel({ requestId }).catch(noop)
}

function cacheList() {
  return asr.listing(MODELS_DIR)
}

function isCached(modelSrc, list = cacheList()) {
  return asr.isCached(modelSrc, list, os.platform(), vadSrc())
}

// the SDK fetches the reader's detector beside it, so it is here only with both
function readerHere(list = cacheList()) {
  return isCached(sdk[config.ocr.model], list) && isCached(sdk[config.ocr.detector], list)
}

function catalogOf(name) {
  const modelSrc = typeof name === 'string' && translation.pairOf(name) ? sdk?.[name] : null
  if (!modelSrc || typeof modelSrc !== 'object' || typeof sdk.getModelByPath !== 'function') {
    return null
  }
  const entry = sdk.getModelByPath(modelSrc.registryPath)
  return translation.isBergamot(name, entry) && asr.companionOf(entry) ? entry : null
}

function nmtHere(name, list) {
  const entry = catalogOf(name)
  return !!entry && asr.setHere(entry, list ?? cacheList())
}

function bergamotHere(name, list) {
  return nmtHere(name, list) || isCached(sdk[name], list)
}

function vadSrc() {
  const src = sdk?.[asr.VAD]
  return src !== null && typeof src === 'object' ? src : null
}

async function askJson(id, modelId, history, format, parse, params, { kvCache, timing } = {}) {
  let failure = null
  for (let attempt = 0; attempt < 2; attempt++) {
    if (cancelled.has(id)) throw cancelError()
    const asked = performance.now()
    const run = sdk.completion({
      modelId,
      history,
      captureThinking: true,
      responseFormat: format,
      generationParams: params,
      ...(kvCache && { kvCache })
    })
    inflight.set(id, run.requestId)
    let text = ''
    try {
      for await (const event of run.events) {
        if (timing && timing.first === null && typeof event.text === 'string' && event.text) {
          timing.first = Math.round(performance.now() - asked)
        }
        if (event.type === 'contentDelta') text += event.text
      }
      const final = await run.final
      if (final.stopReason === 'length') {
        failure = new Error('The answer ran out of room in the context')
        continue
      }
    } catch (err) {
      if (err instanceof sdk.InferenceCancelledError) throw cancelError()
      throw err
    } finally {
      inflight.delete(id)
    }
    try {
      return parse(text)
    } catch (err) {
      failure = err
    }
  }
  throw failure
}

function noop() {}

module.exports = {
  PHONE,
  KINDS,
  ENGINES,
  MODELS_DIR,
  config,
  loaded,
  nmt,
  loadsAsked,
  inflight,
  cancelled,
  boot,
  queue,
  configOf,
  forgetPrime,
  keepPrime,
  cancelError,
  coded,
  inCallError,
  cancel,
  cacheList,
  isCached,
  readerHere,
  readerPlugin,
  catalogOf,
  nmtHere,
  bergamotHere,
  vadSrc,
  askJson,
  noop,
  get sdk() {
    return sdk
  },
  get primed() {
    return primed
  }
}
