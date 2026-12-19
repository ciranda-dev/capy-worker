const fs = require('bare-fs')
const path = require('bare-path')
const { detectOne, detectMultiple } = require('@qvac/langdetect-text')
const translation = require('./lib/translate')
const asr = require('./lib/asr')
const fit = require('./lib/fit')
const { send } = require('./qvac-pipe')
const qvac = require('./qvac-sdk')
const { PHONE, MODELS_DIR, config, nmt, loadsAsked, cancelled, boot, queue } = qvac
const { cancelError, coded, cacheList, isCached } = qvac
const { ensure, progressOf, watching, cancelsEarly } = require('./qvac-models')
const { preempt } = require('./qvac-live')

const MAX_NMT = 2 // Bergamot models kept loaded: a pair through English takes two
const MAX_DOWNLOADS = 4 // Bergamot models (about 30 MB each) captions may download in one run
const MAX_NMT_NAMES = 256 // Bergamot constants one nmt-status asks about
let downloads = 0 // Bergamot models that weren't cached, fetched for captions this run
let nmtLoading = null

async function bergamot({ model, from, to }) {
  const known = nmt.get(model)
  if (known) {
    nmt.delete(model)
    nmt.set(model, known)
    return known
  }
  while (nmt.size >= MAX_NMT) {
    const [oldest, modelId] = nmt.entries().next().value
    nmt.delete(oldest)
    await qvac.sdk.unloadModel({ modelId })
  }
  const modelId = await qvac.sdk.loadModel({
    modelSrc: qvac.sdk[model],
    modelConfig: { engine: 'Bergamot', from, to },
    modelFitPolicy: 'log',
    onProgress: progressOf('nmt')
  })
  nmt.set(model, modelId)
  send({ t: 'loaded', kind: 'nmt', model })
  return modelId
}

// langdetect says 'und' for a line too short to tell: no guess
function sourceOf(from, line) {
  const given = translation.langOf(from)
  if (given) return given
  const { code } = detectOne(line)
  return code === 'und' ? '' : translation.langOf(code)
}

// The line comes from other people, any of whom may run a modified app: it is only ever text for
// a model, and it can't make this computer download much (MAX_DOWNLOADS, the LLM only if here)
async function translate(id, text, from, to) {
  const line = translation.captionOf(text)
  const target = translation.langOf(to)
  if (!target) throw new Error('to must be a language code')
  await boot()
  const source = sourceOf(from, line)
  const plan = source ? translation.planTranslation(source, target, Object.keys(qvac.sdk)) : null
  const asIs = () => {
    send({ t: 'translated', id, text: line, from: source || null, to: target, via: null })
  }
  if (!plan || plan.same) return asIs()
  if (
    // a phone: Bergamot models already on it, never the LLM nor a download of its own
    PHONE &&
    (plan.llm || plan.steps.some((step) => !nmt.has(step.model) && !nmtHere(step.model)))
  ) {
    return asIs()
  }
  if (plan.llm && !isCached(qvac.sdk[config.llm.model])) return asIs()
  if (plan.steps) {
    const fresh = plan.steps.filter(
      (step) => !nmt.has(step.model) && !isCached(qvac.sdk[step.model])
    )
    if (downloads + fresh.length > MAX_DOWNLOADS) return asIs()
    downloads += fresh.length
  }
  if (plan.llm) {
    preempt()
    const out = await queue('llm', async () => {
      const modelId = await ensure('llm')
      const run = qvac.sdk.translate({
        modelId,
        text: line,
        from: source,
        to: target,
        stream: false,
        modelType: 'llm'
      })
      return translation.cleanTranslation(await fit.once(() => run.text))
    })
    send({ t: 'translated', id, text: out || line, from: source, to: target, via: 'llm' })
    return
  }
  const out = await queue('nmt', async () => {
    let current = line
    for (const step of plan.steps) {
      const modelId = await bergamot(step)
      const run = qvac.sdk.translate({
        modelId,
        text: current,
        stream: false,
        modelType: 'nmtcpp-translation'
      })
      current = translation.cleanTranslation(await run.text) || current
    }
    return current
  })
  send({ t: 'translated', id, text: out, from: source, to: target, via: 'bergamot' })
}

// Only Bergamot models already here, never the LLM nor a download; code, links and mentions stay
// as typed, and nothing of the text is kept
async function translateMessage(id, msg) {
  if (msg.secure !== false) throw coded('A secure room has no AI', 'secure')
  const pieces = translation.messagePieces(msg.text, msg.mentions)
  const target = translation.langOf(msg.to)
  if (!target) throw new Error('to must be a language code')
  const words = translation.proseOf(pieces)
  if (!words) throw coded('There is nothing to translate in this message', 'empty')
  await boot()
  // only when the detector is sure of it: "oi" reads as Finnish as easily as Portuguese
  const source = translation.langOf(msg.from) || translation.sureLanguage(detectMultiple(words, 3))
  if (!source) throw coded('Capy couldn’t tell which language this message is in', 'language')
  const plan = translation.planTranslation(source, target, Object.keys(qvac.sdk))
  if (plan.same) {
    send({ t: 'message-translated', id, text: msg.text, from: source, to: target, via: null })
    return
  }
  if (plan.llm) throw coded('No translation model goes between these languages', 'no-pair')
  const models = plan.steps.map((step) => step.model)
  const missing = models.filter((model) => !nmt.has(model) && !bergamotHere(model))
  if (missing.length > 0) {
    const where = PHONE
      ? 'No translation model on this phone'
      : 'No translation model on this computer'
    throw coded(where, 'no-model', { models: missing })
  }
  const translated = await queue('nmt', async () => {
    const out = []
    for (let i = 0; i < pieces.length; i++) {
      if (cancelled.has(id)) throw cancelError()
      let current = translation.wordsOf(pieces[i])
      if (current === null) continue
      for (const step of plan.steps) {
        const modelId = await bergamot(step)
        const run = qvac.sdk.translate({
          modelId,
          text: current,
          stream: false,
          modelType: 'nmtcpp-translation'
        })
        current = translation.cleanTranslation(await run.text) || current
      }
      out[i] = current
    }
    return out
  }).finally(() => cancelled.delete(id))
  send({
    t: 'message-translated',
    id,
    text: translation.joinTranslated(pieces, translated),
    from: source,
    to: target,
    via: 'bergamot',
    models
  })
}

function bergamotHere(name) {
  return nmtHere(name) || isCached(qvac.sdk[name])
}

// The exported constant names a Bergamot model's primary file only: the SDK's catalog has its set
function catalogOf(name) {
  const modelSrc = typeof name === 'string' && translation.pairOf(name) ? qvac.sdk?.[name] : null
  if (!modelSrc || typeof modelSrc !== 'object' || typeof qvac.sdk.getModelByPath !== 'function') {
    return null
  }
  const entry = qvac.sdk.getModelByPath(modelSrc.registryPath)
  return translation.isBergamot(name, entry) && asr.companionOf(entry) ? entry : null
}

function nmtHere(name) {
  const entry = catalogOf(name)
  return !!entry && asr.setHere(entry, cacheList())
}

function bergamotOf(name) {
  const entry = catalogOf(name)
  if (!entry) throw new Error('model must be a Bergamot model')
  return { modelSrc: qvac.sdk[name], entry }
}

async function nmtStatus(names) {
  await boot()
  const list = cacheList()
  const models = {}
  for (const name of (Array.isArray(names) ? names : []).slice(0, MAX_NMT_NAMES)) {
    const entry = catalogOf(name)
    if (!entry) continue
    models[name] = { size: asr.setSizeOf(entry), cached: asr.setHere(entry, list) }
  }
  send({ t: 'nmt-status', models })
}

// Loaded once (the SDK downloads it) and let go of again, so it waits on disk until needed
async function nmtLoad(name) {
  if (nmtLoading) throw new Error('Another translation model is downloading')
  nmtLoading = name
  loadsAsked.add('nmt')
  try {
    await boot()
    const { modelSrc, entry } = bergamotOf(name)
    if (!nmtHere(name)) {
      const { from, to } = translation.pairOf(name)
      const op = qvac.sdk.loadModel({
        modelSrc,
        modelConfig: { engine: 'Bergamot', from, to },
        modelFitPolicy: 'log',
        onProgress: progressOf('nmt', name)
      })
      const modelId = await watching('nmt', op, { modelSrc: entry, model: name })
      await qvac.sdk.unloadModel({ modelId })
    }
    send({ t: 'loaded', kind: 'nmt', model: name })
  } finally {
    nmtLoading = null
    loadsAsked.delete('nmt')
    cancelsEarly.delete('nmt')
  }
}

async function nmtDelete(name) {
  await boot()
  const { entry } = bergamotOf(name)
  if (nmtLoading === name) throw new Error('That model is downloading: cancel it first')
  await queue('nmt', async () => {
    const modelId = nmt.get(name)
    if (modelId) {
      nmt.delete(name)
      await qvac.sdk.unloadModel({ modelId })
    }
    const { setKey } = asr.companionOf(entry)
    await fs.promises.rm(path.join(MODELS_DIR, 'sets', setKey), { force: true, recursive: true })
  })
  send({
    t: 'nmt-status',
    models: { [name]: { size: asr.setSizeOf(entry), cached: nmtHere(name) } }
  })
}

module.exports = { translate, translateMessage, nmtStatus, nmtLoad, nmtDelete }
