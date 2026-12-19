const os = require('bare-os')
const path = require('bare-path')
const { isBareKit } = require('which-runtime')
const live = require('./lib/live')
const asr = require('./lib/asr')
const phone = require('./lib/phone')

const PHONE = isBareKit // a react-native-bare-kit worklet on iOS or Android
const KINDS = ['asr', 'llm', 'embed']
// The engines each kind's models carry in QVAC's registry (the constants' `engine`)
const ENGINES = {
  asr: asr.ENGINES,
  llm: ['llamacpp-completion'],
  embed: ['llamacpp-embedding']
}
const MODELS_DIR = path.join(PHONE ? phoneHome() : os.homedir(), '.qvac', 'models')

// QVAC's home on a phone: the HOME_DIR of the JSON in the worklet's third argument, as QVAC's own
// engine reads it under bare-kit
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
  embed: { model: PHONE ? phone.DEFAULTS.embed : 'EMBEDDINGGEMMA_300M_Q4_0' }
}

let sdk = null
let booting = null
// kind -> { modelId, model, language | ctxSize }
const loaded = { asr: null, llm: null, embed: null }
const nmt = new Map() // Bergamot model constant -> modelId, the last used last
const loadsAsked = new Set() // kinds with a load asked for and not over (queued, or going)
const queues = {
  asr: Promise.resolve(),
  llm: Promise.resolve(),
  nmt: Promise.resolve(),
  embed: Promise.resolve(),
  fit: Promise.resolve()
}
const inflight = new Map() // request id -> the SDK's requestId, for cancel
const cancelled = new Set()
let primed = null // { callId, model, ctxSize, language, at, modelId }: the call read ahead
let primeTimer = null

// The SDK is ESM-only and this worker is CommonJS, so it comes in through a dynamic import.
// Plugins are explicit; a phone's bundle leaves Parakeet's addon out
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
      // a catch-up read ahead by a worker that didn't get to quit goes first
      await forgetPrime()
      return sdk
    })()
    booting.catch(() => {
      booting = null // a later request tries again
    })
  }
  return booting
}

function queue(kind, job) {
  const run = queues[kind].then(job)
  queues[kind] = run.catch(noop)
  return run
}

// Whisper's audio, language and voice activity model, the LLM's context, the embedding plugin's
// defaults (normalized vectors, as cosine needs); also what QVAC's fit is asked with
function configOf(kind, modelSrc, { gpu = false, language = config.asr.language, vad } = {}) {
  if (kind === 'asr') return asr.loadConfig(modelSrc, language, { gpu, vad: vad ?? vadSrc() })
  if (kind === 'llm') return { ctxSize: config.llm.ctxSize }
  return {}
}

// What was read ahead goes, QVAC's file of it too (also one a read cut short left). Called on the
// LLM's turn, never in the middle of a request on it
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

// An error the window answers in its own words: `why` is the frame's `code`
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

// ~/.qvac/models/<hash>_<file>, and sets/<key>/ for a model with companions; read again each
// time, as downloads and removals change it
function cacheList() {
  return asr.listing(MODELS_DIR)
}

// A part-downloaded file isn't cached, nor a Whisper without its voice activity model
function isCached(modelSrc, list = cacheList()) {
  return asr.isCached(modelSrc, list, os.platform(), vadSrc())
}

function vadSrc() {
  const src = sdk?.[asr.VAD]
  return src !== null && typeof src === 'object' ? src : null
}

// One request for JSON of a shape: broken or cut JSON gets a second try. `kvCache`: the QVAC
// cache key it starts from; `timing.first`: ms from asking to the model's first token
async function askJson(id, modelId, history, format, parse, params, { kvCache, timing } = {}) {
  let failure = null
  for (let attempt = 0; attempt < 2; attempt++) {
    if (cancelled.has(id)) throw cancelError()
    const asked = Date.now()
    const run = sdk.completion({
      modelId,
      history,
      captureThinking: true, // a thinking model's <think> block arrives apart: not the answer
      responseFormat: format,
      generationParams: params,
      ...(kvCache && { kvCache })
    })
    inflight.set(id, run.requestId)
    let text = ''
    try {
      for await (const event of run.events) {
        if (timing && timing.first === null && typeof event.text === 'string' && event.text) {
          timing.first = Date.now() - asked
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
