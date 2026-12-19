const fs = require('bare-fs')
const os = require('bare-os')
const modelfit = require('./lib/modelfit')
const asr = require('./lib/asr')
const phone = require('./lib/phone')
const io = require('./qvac-pipe')
const { send } = io
const qvac = require('./qvac-sdk')
const { PHONE, KINDS, ENGINES, config, loaded, loadsAsked, boot, queue } = qvac
const { configOf, cacheList, isCached, vadSrc } = qvac

const FIT_WAIT = 3 * 60 * 1000 // ms one set may take: QVAC's stubs have 40 s, its fitter 30 s each

const fits = new modelfit.FitCache({
  machine: modelfit.machineOf({ platform: os.platform(), arch: os.arch(), totalmem: totalMemory() })
})
let fitAsked = [] // the models the window last asked about

async function status() {
  await boot()
  const list = cacheList()
  send({
    t: 'status',
    asr: statusOf('asr', list),
    llm: statusOf('llm', list),
    embed: statusOf('embed', list),
    memory: totalMemory(),
    ...(!PHONE && { fit: fitNow(list) })
  })
}

// The registry's models of a kind that are all on disk: Settings marks each choice that's here
function downloadedOf(kind, list) {
  return Object.keys(qvac.sdk).filter((name) => {
    const modelSrc = qvac.sdk[name]
    return (
      name !== asr.VAD &&
      modelSrc !== null &&
      typeof modelSrc === 'object' &&
      ENGINES[kind].includes(modelSrc.engine) &&
      isCached(modelSrc, list)
    )
  })
}

function statusOf(kind, list) {
  const model = config[kind].model
  const modelSrc = qvac.sdk[model]
  const downloaded = PHONE
    ? phone.downloadedOn(kind, downloadedOf(kind, list))
    : downloadedOf(kind, list)
  if (!modelSrc || typeof modelSrc !== 'object') {
    return { model, loaded: false, cached: false, size: null, downloaded }
  }
  const size = modelSrc.expectedSize ?? null
  return {
    model,
    loaded: loaded[kind]?.model === model,
    cached: isCached(modelSrc, list),
    size,
    downloaded
  }
}

function totalMemory() {
  try {
    const bytes = os.totalmem()
    return Number.isFinite(bytes) && bytes > 0 ? bytes : null
  } catch {
    return null
  }
}

function kindOfModel(name) {
  const modelSrc = name === asr.VAD ? null : qvac.sdk?.[name]
  if (!modelSrc || typeof modelSrc !== 'object') return null
  return KINDS.find((kind) => ENGINES[kind].includes(modelSrc.engine)) ?? null
}

// The model of each kind Capy runs now, when on this computer: what the others are asked beside
function partnersOf(list) {
  const out = {}
  for (const kind of KINDS) {
    const model = config[kind].model
    out[kind] = kindOfModel(model) === kind && isCached(qvac.sdk[model], list) ? model : null
  }
  return out
}

function fitNow(list) {
  const partners = partnersOf(list)
  const out = {}
  for (const model of fitAsked) {
    const kind = kindOfModel(model)
    if (!kind) continue
    out[model] = modelfit.answerOf({
      cache: fits,
      kind,
      model,
      partners,
      uncounted: modelfit.uncountedOf(qvac.sdk[model], os.platform()),
      fresh: !isCached(qvac.sdk[model], list)
    })
  }
  return out
}

// QVAC measures the memory free now, where a model Capy holds counts as used: a set is asked only
// while Capy holds no model of its kinds and no LLM. A model not on this computer is asked only
// when a person clicked it (`msg.ask`), since QVAC fetches its description. Resolves with whether
// a set of a clicked model was left for another time
async function askFit(msg) {
  await boot()
  const { shown, asked } = modelfit.requestOf(msg, kindOfModel)
  fitAsked = shown
  if (typeof qvac.sdk.assessModelFit !== 'function') return false
  let held = false
  await queue('fit', async () => {
    let next = modelfit.setsFor(shown, kindOfModel, partnersOf(cacheList()))
    for (let pass = 0; pass < 2 && next.length > 0; pass++) {
      const again = []
      for (const set of next) {
        if (io.quitting || !fits.due(set)) continue
        const list = cacheList()
        if (!modelfit.askable(set, (name) => isCached(qvac.sdk[name], list), asked)) continue
        if (heldBy(set)) {
          held ||= set.names.some((name) => asked.includes(name))
          continue
        }
        const said = await assess(set, list)
        fits.set(set, await withEncoder(set, said, list))
        if (said.verdict === 'unknown') again.push(set)
        else await status()
      }
      next = again
    }
    await status()
  })
  return held
}

function heldBy(set) {
  const held = (kind) => !!loaded[kind] || loadsAsked.has(kind)
  return held('llm') || set.kinds.some(held)
}

// A model on this computer, and the voice activity model a Whisper loads with, is given by its
// file, so QVAC fetches nothing of it; anything that goes wrong is no answer
async function assess(set, list) {
  const sourceOf = (modelSrc) =>
    modelfit.sourceOf(modelSrc, asr.fileOf(modelSrc, list, os.platform()))
  const vad = sourceOf(vadSrc())
  const candidates = set.names.map((name, i) =>
    modelfit.candidateOf(
      sourceOf(qvac.sdk[name]),
      configOf(set.kinds[i], qvac.sdk[name], { gpu: asr.GPU.has(name), vad })
    )
  )
  const at = Date.now()
  if (candidates.includes(null)) return modelfit.readingOf(null, at)
  let timer = null
  try {
    const answer = await Promise.race([
      qvac.sdk.assessModelFit(modelfit.inputOf(candidates)),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), FIT_WAIT)
      })
    ])
    const reading = modelfit.readingOf(answer, at)
    if (reading.verdict === 'unknown') {
      const why = modelfit.reasonOf(answer).slice(0, 200)
      console.error('qvac: no fit answer for', set.names.join('+') + ':', why)
    }
    return reading
  } catch (err) {
    console.error('qvac: no fit answer for', set.names.join('+'), err?.message)
    return modelfit.readingOf(null, at)
  } finally {
    clearTimeout(timer)
  }
}

// A Mac's Parakeet: QVAC's fitter saw the GGUF alone, so its Core ML encoder is counted from its
// files on disk, and the GGUF's load from @qvac/asr-ggml's assessFit, once QVAC found it fits.
// Both fitters run in this worker: one that crashes ends it, and the window's next request starts it again
async function withEncoder(set, reading, list) {
  const at = set.names.findIndex((name) => modelfit.uncountedOf(qvac.sdk[name], os.platform()))
  if (at === -1) return reading
  const parakeet = qvac.sdk[set.names[at]]
  const file = asr.fileOf(parakeet, list, os.platform())
  const encoder = file ? asr.companionBytesOf(parakeet, list, os.platform()) : null
  let takes = null
  if (file && encoder !== null && reading?.verdict === 'fits') {
    try {
      const ASRGgml = require('@qvac/asr-ggml')
      takes = modelfit.takesOfFit(await ASRGgml.assessFit({ engine: 'parakeet', modelPath: file }))
    } catch (err) {
      console.error('qvac: no fit of the Parakeet file:', err?.message)
    }
  }
  if (set.names.length === 1) return modelfit.countEncoder(reading, { takes, encoder })
  const other = qvac.sdk[set.names[1 - at]]
  return modelfit.countEncoder(reading, { takes, encoder, partner: sizeOf(other, list) ?? 0 })
}

function sizeOf(modelSrc, list) {
  const file = asr.fileOf(modelSrc, list, os.platform())
  if (!file) return null
  try {
    return fs.statSync(file).size
  } catch {
    return null
  }
}

// "Doesn't fit" is kept only for a load nothing else of Capy's was beside, since the fitter
// counts what is loaded; what it said is no reason for a load to fail
async function noteFit(model, modelId, alone) {
  try {
    if (typeof qvac.sdk.getLoadedModelInfo !== 'function') return
    const info = await qvac.sdk.getLoadedModelInfo({ modelId })
    const probe = info?.fitProbe
    console.error('qvac: fit at load of', model + ':', modelfit.logOf(probe))
    const reading = modelfit.probeReadingOf(probe, Date.now())
    if (reading.verdict === 'fits' || (reading.verdict === 'too-large' && alone)) {
      fits.noteLoad(model, reading)
    }
  } catch {}
}

module.exports = { status, askFit, noteFit }
