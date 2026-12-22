const { performance } = require('perf_hooks')
const fs = require('bare-fs')
const os = require('bare-os')
const { detectMultiple } = require('@qvac/langdetect-text')
const modelfit = require('./lib/modelfit')
const asr = require('./lib/asr')
const speech = require('./lib/speech')
const { sureLanguage } = require('./lib/translate')
const { send } = require('./qvac-pipe')
const qvac = require('./qvac-sdk')
const { PHONE, inflight, cancelled, loadsAsked, boot, queue, cancelError, coded } = qvac
const { cacheList } = qvac
const { progressOf, watching, cancelsEarly } = require('./qvac-models')

const IDLE = 60 * 1000
let plugin = null
let voice = null
let idle = null
let fit = null
let downloading = false
let used = 0

function ready() {
  plugin ||= (async () => {
    await boot()
    const { ttsPlugin } = await import('@qvac/inference/tts-ggml/plugin')
    qvac.sdk.registerPlugin(ttsPlugin)
    const modelSrc = qvac.sdk[speech.MODEL]
    if (!modelSrc || typeof modelSrc !== 'object') throw new Error('Unknown model: ' + speech.MODEL)
    return modelSrc
  })()
  plugin.catch(() => {
    plugin = null
  })
  return plugin
}

// the voice needs no Silero VAD, which qvac.isCached asks of every model but Parakeet
function here(modelSrc) {
  return asr.isCached(modelSrc, cacheList(), os.platform())
}

async function speechStatus(withFit) {
  const modelSrc = await ready()
  if (withFit && !PHONE && (!fit || performance.now() - fit.at >= modelfit.TTL)) {
    fit = await queue('fit', () => assess(modelSrc))
  }
  send({
    t: 'speech-status',
    model: speech.MODEL,
    size: modelSrc.expectedSize ?? null,
    cached: here(modelSrc),
    loaded: voice !== null,
    ...(fit && { fit: { verdict: fit.verdict, need: fit.need, free: fit.free } })
  })
}

async function assess(modelSrc) {
  const at = performance.now()
  const file = asr.fileOf(modelSrc, cacheList(), os.platform())
  const candidate = modelfit.candidateOf(
    modelfit.sourceOf(modelSrc, file),
    speech.configOf('en', speech.voiceOf())
  )
  try {
    return modelfit.readingOf(await qvac.sdk.assessModelFit(modelfit.inputOf([candidate])), at)
  } catch (err) {
    console.error('qvac: no fit answer for the voice:', err?.message)
    return modelfit.readingOf(null, at)
  }
}

async function speechLoad() {
  if (downloading) throw new Error('The voice is downloading')
  downloading = true
  loadsAsked.add('tts')
  try {
    const modelSrc = await ready()
    if (!here(modelSrc)) {
      const op = qvac.sdk.loadModel({
        modelSrc,
        modelConfig: speech.configOf('en', speech.voiceOf()),
        modelFitPolicy: 'log',
        onProgress: progressOf('tts')
      })
      const modelId = await watching('tts', op, { modelSrc })
      await qvac.sdk.unloadModel({ modelId })
    }
    send({ t: 'loaded', kind: 'tts', model: speech.MODEL })
  } finally {
    downloading = false
    loadsAsked.delete('tts')
    cancelsEarly.delete('tts')
  }
}

async function speechDelete() {
  if (downloading) throw new Error('The voice is downloading: cancel it first')
  const modelSrc = await ready()
  await queue('tts', async () => {
    if (downloading) throw new Error('The voice is downloading: cancel it first')
    await unloadVoice()
    for (const entry of asr.entriesOf(modelSrc, cacheList(), os.platform())) {
      await fs.promises.rm(entry.path, { force: true, recursive: true })
    }
  })
  fit = null
  await speechStatus(false)
}

const WHY = {
  secure: 'A secure room has no AI',
  empty: 'There is nothing to read aloud',
  language: 'Capy can’t read this language aloud'
}

async function speak(id, msg) {
  // 'auto' trusts detection only when sure, as translation does, else the app's language
  const plan = speech.checkOf(msg, (text) => sureLanguage(detectMultiple(text, 3)))
  if (plan.why) throw coded(WHY[plan.why], plan.why)
  const { pieces, language } = plan
  const modelSrc = await ready()
  const missing = () =>
    coded(PHONE ? 'No voice on this phone' : 'No voice on this computer', 'no-model')
  if (!here(modelSrc)) throw missing()
  clearTimeout(idle)
  try {
    await queue('tts', async () => {
      if (cancelled.has(id)) throw cancelError()
      if (!here(modelSrc)) throw missing()
      const modelId = await voiced(modelSrc, language, plan.voice)
      for (const text of pieces) {
        if (cancelled.has(id)) throw cancelError()
        const run = qvac.sdk.textToSpeech({ modelId, text, stream: false })
        inflight.set(id, run.requestId)
        const pcm = Int16Array.from(await run.buffer)
        if ((await run.stopReason) === 'cancelled') throw cancelError()
        const rate = (await run.sampleRate) || speech.RATE
        if (pcm.length > 0) send({ t: 'speech', id, rate, pcm: speech.base64Of(pcm) })
      }
      used = performance.now()
    })
    send({ t: 'spoken', id })
  } finally {
    inflight.delete(id)
    cancelled.delete(id)
    clearTimeout(idle)
    idle = setTimeout(() => queue('tts', rest).catch(unloadFailed), IDLE)
  }
}

async function voiced(modelSrc, language, name) {
  if (voice && voice.language === language && voice.name === name) return voice.modelId
  await unloadVoice()
  const modelId = await qvac.sdk.loadModel({
    modelSrc,
    modelConfig: speech.configOf(language, name),
    modelFitPolicy: 'log'
  })
  voice = { modelId, language, name }
  return modelId
}

// an earlier read's timer can fire while a later read still runs
async function rest() {
  if (performance.now() - used >= IDLE) await unloadVoice()
}

async function unloadVoice() {
  clearTimeout(idle)
  if (!voice) return
  const { modelId } = voice
  voice = null
  await qvac.sdk.unloadModel({ modelId })
}

function unloadFailed(err) {
  console.error('qvac: could not unload the voice:', err?.message)
}

module.exports = { speechStatus, speechLoad, speechDelete, speak, unloadVoice, unloadFailed }
