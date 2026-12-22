const { performance } = require('perf_hooks')
const fs = require('bare-fs')
const os = require('bare-os')
const modelfit = require('./lib/modelfit')
const asr = require('./lib/asr')
const photoEdit = require('./lib/photo-edit')
const phone = require('./lib/phone')
const { pairOf } = require('./lib/translate')
const io = require('./qvac-pipe')
const { send } = io
const qvac = require('./qvac-sdk')
const { PHONE, KINDS, ENGINES, config, loaded, nmt, loadsAsked, boot, queue } = qvac
const { configOf, cacheList, isCached, readerHere, catalogOf, bergamotHere, vadSrc } = qvac

const FIT_WAIT = 3 * 60 * 1000

const fits = new modelfit.FitCache({
  machine: modelfit.machineOf({ platform: os.platform(), arch: os.arch(), totalmem: totalMemory() })
})
let fitAsked = []

async function status() {
  await boot()
  const list = cacheList()
  send({
    t: 'status',
    asr: statusOf('asr', list),
    llm: statusOf('llm', list),
    embed: statusOf('embed', list),
    ...(!PHONE && { ocr: readerOf(list) }),
    memory: totalMemory(),
    ...(!PHONE && { fit: fitNow(list) })
  })
}

function downloadedOf(kind, list) {
  return Object.keys(qvac.sdk).filter((name) => {
    const modelSrc = qvac.sdk[name]
    return (
      name !== asr.VAD &&
      // the photo's text encoder is an llm-engine gguf, not a chat model
      !photoEdit.FILES.includes(name) &&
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

function readerOf(list) {
  const here = readerHere(list)
  const sizes = [config.ocr.model, config.ocr.detector].map((name) => qvac.sdk[name]?.expectedSize)
  return {
    model: config.ocr.model,
    loaded: loaded.ocr?.model === config.ocr.model,
    cached: here,
    size: sizes.every(Number.isFinite) ? sizes[0] + sizes[1] : null,
    downloaded: here ? [config.ocr.model] : []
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
  if (catalogOf(name)) return 'nmt'
  const modelSrc = name === asr.VAD ? null : qvac.sdk?.[name]
  if (!modelSrc || typeof modelSrc !== 'object') return null
  return KINDS.find((kind) => ENGINES[kind].includes(modelSrc.engine)) ?? null
}

function here(name, list) {
  return kindOfModel(name) === 'nmt' ? bergamotHere(name, list) : isCached(qvac.sdk[name], list)
}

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
      fresh: !here(model, list)
    })
  }
  return out
}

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
        if (!modelfit.askable(set, (name) => here(name, list), asked)) continue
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
  return (
    held('llm') || held('image') || set.kinds.some(held) || set.names.some((name) => nmt.has(name))
  )
}

async function assess(set, list) {
  const sourceOf = (modelSrc) =>
    modelfit.sourceOf(modelSrc, asr.fileOf(modelSrc, list, os.platform()))
  const vad = sourceOf(vadSrc())
  const candidates = set.names.map((name, i) =>
    modelfit.candidateOf(
      sourceOf(qvac.sdk[name]),
      set.kinds[i] === 'nmt'
        ? { engine: 'Bergamot', ...pairOf(name) }
        : configOf(set.kinds[i], qvac.sdk[name], { gpu: asr.GPU.has(name), vad })
    )
  )
  const at = performance.now()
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
  const other = set.names[1 - at]
  const partner =
    set.kinds[1 - at] === 'nmt' ? asr.setSizeOf(catalogOf(other)) : sizeOf(qvac.sdk[other], list)
  return modelfit.countEncoder(reading, { takes, encoder, partner: partner ?? 0 })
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

async function noteFit(model, modelId, alone) {
  try {
    if (typeof qvac.sdk.getLoadedModelInfo !== 'function') return
    const info = await qvac.sdk.getLoadedModelInfo({ modelId })
    const probe = info?.fitProbe
    console.error('qvac: fit at load of', model + ':', modelfit.logOf(probe))
    const reading = modelfit.probeReadingOf(probe, performance.now())
    if (reading.verdict === 'fits' || (reading.verdict === 'too-large' && alone)) {
      fits.noteLoad(model, reading)
    }
  } catch {}
}

module.exports = { FIT_WAIT, status, askFit, noteFit }
