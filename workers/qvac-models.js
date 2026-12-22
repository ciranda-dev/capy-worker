const { performance } = require('perf_hooks')
const fs = require('bare-fs')
const os = require('bare-os')
const path = require('bare-path')
const { DownloadWatch, NO_SOURCE } = require('./lib/download-watch')
const asr = require('./lib/asr')
const phone = require('./lib/phone')
const { send } = require('./qvac-pipe')
const qvac = require('./qvac-sdk')
const { PHONE, KINDS, ENGINES, MODELS_DIR, config, loaded, nmt, loadsAsked, boot, queue } = qvac
const { configOf, forgetPrime, inCallError, cancel, cacheList, isCached, vadSrc, noop } = qvac
const { status, noteFit } = require('./qvac-fit')

const CANCEL_GRACE = 5000
const IDLE = 60 * 1000
const downloading = new Map()
const cancelsEarly = new Map()
let inCall = false
const modelJobs = new Set()
const idles = new Map()

function wanted(kind, language) {
  if (kind === 'asr') {
    const spoken = language || config.asr.language
    return {
      model: config.asr.model,
      language: asr.engineOf(qvac.sdk?.[config.asr.model]) === 'parakeet' ? '' : spoken
    }
  }
  if (kind === 'embed' || kind === 'ocr') return { model: config[kind].model }
  return { model: config.llm.model, ctxSize: config.llm.ctxSize }
}

function same(current, want) {
  return Object.keys(want).every((key) => current[key] === want[key])
}

async function ensure(kind, language) {
  if (PHONE && inCall && kind !== 'asr') throw inCallError()
  await boot()
  const want = wanted(kind, language)
  const current = loaded[kind]
  if (current && same(current, want)) return current.modelId
  if (current) await unloadNow(kind)
  if (kind === 'ocr') await qvac.readerPlugin()

  const modelSrc = qvac.sdk[want.model]
  if (!modelSrc || typeof modelSrc !== 'object') throw new Error('Unknown model: ' + want.model)
  // the SDK's peer lookup has no timeout we can set, so the download is watched here
  const begin = (gpu) =>
    qvac.sdk.loadModel({
      modelSrc,
      modelConfig: configOf(kind, modelSrc, { gpu, language: want.language }),
      modelFitPolicy: 'log',
      onProgress: progressOf(kind)
    })
  const cached = kind === 'ocr' ? qvac.readerHere() : isCached(modelSrc)
  const gpu = kind === 'asr' && asr.GPU.has(want.model)
  let modelId
  try {
    modelId = cached ? await begin(gpu) : await watching(kind, begin(gpu), { modelSrc })
  } catch (err) {
    if (!gpu || err.cancelled || !isCached(modelSrc)) throw err
    modelId = await begin(false)
  }
  const alone =
    !KINDS.some((other) => other !== kind && loaded[other]) && nmt.size === 0 && !loaded.image
  loaded[kind] = { modelId, ...want }
  send({ t: 'loaded', kind, model: want.model })
  await noteFit(want.model, modelId, alone)
  return modelId
}

function watching(kind, op, { modelSrc = null, model = null } = {}) {
  const entry = {
    watch: new DownloadWatch(),
    requestId: op.requestId,
    reason: null,
    timer: null,
    forced: null,
    stop: null,
    model
  }
  const stopped = new Promise((resolve, reject) => {
    entry.stop = () => {
      entry.forced = setTimeout(() => reject(new Error(entry.reason)), CANCEL_GRACE)
    }
  })
  entry.watch.start(performance.now())
  downloading.set(kind, entry)
  entry.timer = setInterval(() => {
    const step = entry.watch.tick(performance.now())
    if (step === 'waiting') send({ t: 'waiting', kind, ...(model && { model }) })
    else if (step === 'giveup') stopDownload(entry, NO_SOURCE)
  }, 1000)
  const early = cancelsEarly.get(kind)
  if (early !== undefined) {
    cancelsEarly.delete(kind)
    stopDownload(entry, early, true)
  }
  return Promise.race([op, stopped])
    .finally(() => {
      clearInterval(entry.timer)
      clearTimeout(entry.forced)
      if (downloading.get(kind) === entry) downloading.delete(kind)
    })
    .catch(async (err) => {
      if (modelSrc) {
        await dropPartial(modelSrc)
        status().catch(noop)
      }
      if (!entry.reason) throw err
      const error = new Error(entry.reason)
      if (entry.cancelled) error.cancelled = true
      throw error
    })
}

function stopDownload(entry, reason, cancelled = false) {
  if (entry.reason) return
  entry.reason = reason
  entry.cancelled = cancelled
  clearInterval(entry.timer)
  try {
    if (qvac.sdk && entry.requestId) {
      qvac.sdk.cancel({ requestId: entry.requestId, clearCache: true }).catch(noop)
    }
  } catch {}
  entry.stop?.()
}

async function dropPartial(modelSrc) {
  const gone = asr.partialOf(modelSrc, cacheList())
  if (modelSrc === qvac.sdk[config.ocr.model]) {
    gone.push(...asr.partialOf(qvac.sdk[config.ocr.detector], cacheList()))
  }
  const vad = vadSrc()
  if (vad && modelSrc !== vad && modelSrc.engine === asr.WHISPER) {
    gone.push(...asr.partialOf(vad, cacheList()))
    const others = Object.values(qvac.sdk).filter(
      (src) => src !== null && typeof src === 'object' && src.engine === asr.WHISPER
    )
    await removeAll(gone)
    gone.length = 0
    for (const entry of asr.vadLeft(vad, others, cacheList(), os.platform())) gone.push(entry.path)
  }
  await removeAll(gone)
  const set = asr.companionOf(modelSrc)
  if (set) {
    try {
      await fs.promises.rmdir(path.join(MODELS_DIR, 'sets', set.setKey))
    } catch {}
  }
}

async function removeAll(paths) {
  for (const where of paths) {
    try {
      await fs.promises.rm(where, { force: true, recursive: true })
    } catch (err) {
      console.error('qvac: could not remove', path.basename(where), err?.message)
    }
  }
}

function progressOf(kind, model = null) {
  let last = -1
  let sentBytes = 0
  return (progress) => {
    const now = performance.now()
    const entry = downloading.get(kind)
    if (entry) {
      const wasLooking = entry.watch.progress(now)
      if (wasLooking) send({ t: 'resumed', kind, ...(model && { model }) })
    }
    const whole = asr.progressOf(progress)
    const at = Math.floor(whole.percentage)
    const { downloaded, total } = whole
    if (at === last && downloaded - sentBytes < 256 * 1024) return
    last = at
    sentBytes = downloaded
    send({
      t: 'progress',
      kind,
      ...(model && { model }),
      percentage: at,
      ...(total > 0 && { downloaded, total })
    })
  }
}

async function unloadNow(kind) {
  const current = loaded[kind]
  if (!current) return
  loaded[kind] = null
  if (kind === 'llm' && !PHONE) await forgetPrime()
  await qvac.sdk.unloadModel({ modelId: current.modelId })
}

function idle(kind) {
  clearTimeout(idles.get(kind))
  const timer = setTimeout(() => {
    queue(kind, async () => {
      if (!loaded[kind]) return
      await unloadNow(kind)
      send({ t: 'unloaded', kind })
    }).catch(noop)
  }, IDLE)
  idles.set(kind, timer)
}

async function remove(kind, model) {
  await boot()
  const name = model === undefined ? config[kind].model : removable(kind, model)
  await unloadNow(kind)
  const modelSrc = qvac.sdk[name]
  if (modelSrc && typeof modelSrc === 'object') {
    for (const entry of asr.entriesOf(modelSrc, cacheList(), os.platform())) {
      await fs.promises.rm(entry.path, { force: true, recursive: true })
    }
    if (kind === 'ocr') {
      for (const entry of asr.entriesOf(
        qvac.sdk[config.ocr.detector],
        cacheList(),
        os.platform()
      )) {
        await fs.promises.rm(entry.path, { force: true, recursive: true })
      }
    }
    if (kind === 'asr' && asr.engineOf(modelSrc) === 'whisper') {
      const others = Object.values(qvac.sdk).filter(
        (src) => src !== null && typeof src === 'object' && src.engine === asr.WHISPER
      )
      for (const entry of asr.vadLeft(vadSrc(), others, cacheList(), os.platform())) {
        await fs.promises.rm(entry.path, { force: true, recursive: true })
      }
    }
  }
  await status()
}

function removable(kind, model) {
  const modelSrc = typeof model === 'string' ? qvac.sdk[model] : null
  const ofKind =
    modelSrc !== null &&
    typeof modelSrc === 'object' &&
    model !== asr.VAD &&
    ENGINES[kind].includes(modelSrc.engine)
  if (
    !ofKind ||
    (PHONE && !phone.MODELS[kind].includes(model)) ||
    (kind === 'ocr' && model !== config.ocr.model)
  ) {
    throw new Error('Unknown model: ' + String(model).slice(0, 80))
  }
  return model
}

function configure(next) {
  if (next.asr && typeof next.asr === 'object') {
    if (typeof next.asr.model === 'string') {
      config.asr.model = PHONE ? phone.modelOf('asr', next.asr.model) : next.asr.model
    }
    if (typeof next.asr.language === 'string') config.asr.language = next.asr.language
  }
  if (next.llm && typeof next.llm === 'object') {
    if (typeof next.llm.model === 'string') {
      config.llm.model = PHONE ? phone.modelOf('llm', next.llm.model) : next.llm.model
    }
    if (PHONE) config.llm.ctxSize = phone.ctxOf(next.llm.ctxSize)
    else if (Number.isInteger(next.llm.ctxSize) && next.llm.ctxSize >= 2048) {
      config.llm.ctxSize = next.llm.ctxSize
    }
  }
  for (const kind of KINDS) {
    queue(kind, async () => {
      const current = loaded[kind]
      if (!current) return
      const want = wanted(kind)
      if (current.model !== want.model || (kind === 'llm' && current.ctxSize !== want.ctxSize)) {
        await unloadNow(kind)
        send({ t: 'unloaded', kind })
      }
    }).catch((err) => send({ t: 'error', kind, message: err?.message ?? String(err) }))
  }
}

function setInCall(on) {
  inCall = on === true
  if (!inCall) return
  for (const id of modelJobs) cancel(id)
  for (const kind of ['llm', 'embed']) {
    const entry = downloading.get(kind)
    if (entry) stopDownload(entry, phone.IN_CALL, true)
    else if (loadsAsked.has(kind)) cancelsEarly.set(kind, phone.IN_CALL)
    queue(kind, async () => {
      if (!loaded[kind]) return
      await unloadNow(kind)
      send({ t: 'unloaded', kind })
    }).catch(noop)
  }
}

module.exports = {
  downloading,
  cancelsEarly,
  modelJobs,
  ensure,
  watching,
  stopDownload,
  progressOf,
  unloadNow,
  idle,
  remove,
  configure,
  setInCall,
  idles,
  get inCall() {
    return inCall
  }
}
