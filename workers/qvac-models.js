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

const CANCEL_GRACE = 5000 // ms the SDK has to answer a cancel before the load is let go
const EMBED_IDLE = 60 * 1000 // ms the embedding model stays loaded after its last job
const downloading = new Map() // kind -> { watch, requestId, reason, timer }, a load on its way
const cancelsEarly = new Map() // kind -> why: its Cancel came before the download had begun
// A phone: a call is on, and the ids of the LLM and embedding jobs asked and not over
let inCall = false
const modelJobs = new Set()
let embedIdle = null

function wanted(kind, language) {
  if (kind === 'asr') {
    const spoken = language || config.asr.language
    return {
      model: config.asr.model,
      language: asr.engineOf(qvac.sdk?.[config.asr.model]) === 'parakeet' ? '' : spoken
    }
  }
  if (kind === 'embed') return { model: config.embed.model }
  return { model: config.llm.model, ctxSize: config.llm.ctxSize }
}

function same(current, want) {
  return Object.keys(want).every((key) => current[key] === want[key])
}

// Whisper's language is part of its load config, so another language reloads it (the file stays
// cached: about a second)
async function ensure(kind, language) {
  // a phone loads no LLM or embedding model while a call is on (lib/phone.js)
  if (PHONE && inCall && kind !== 'asr') throw inCallError()
  await boot()
  const want = wanted(kind, language)
  const current = loaded[kind]
  if (current && same(current, want)) return current.modelId
  if (current) await unloadNow(kind)

  const modelSrc = qvac.sdk[want.model]
  if (!modelSrc || typeof modelSrc !== 'object') throw new Error('Unknown model: ' + want.model)
  // the SDK's peer lookup has no timeout Capy can set, so a download is watched here
  const begin = (gpu) =>
    qvac.sdk.loadModel({
      modelSrc,
      modelConfig: configOf(kind, modelSrc, { gpu, language: want.language }),
      modelFitPolicy: 'log',
      onProgress: progressOf(kind)
    })
  // a big model on disk can take minutes to load with no byte to show: only downloads are watched
  const cached = isCached(modelSrc)
  const gpu = kind === 'asr' && asr.GPU.has(want.model)
  let modelId
  try {
    modelId = cached ? await begin(gpu) : await watching(kind, begin(gpu), { modelSrc })
  } catch (err) {
    // a GPU that can't take the model: it loads on the CPU, from the file that came
    if (!gpu || err.cancelled || !isCached(modelSrc)) throw err
    modelId = await begin(false)
  }
  // what QVAC's fitter said counts only before anything else of Capy's loaded beside it
  const alone = !KINDS.some((other) => other !== kind && loaded[other]) && nmt.size === 0
  loaded[kind] = { modelId, ...want }
  send({ t: 'loaded', kind, model: want.model })
  await noteFit(want.model, modelId, alone)
  return modelId
}

// After 20 s without a byte it says it's still looking for a source, after two minutes it
// cancels the SDK's request; a download that doesn't come leaves nothing of `modelSrc` behind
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
  // a cancel the SDK never answers would leave the window on Downloading for good
  const stopped = new Promise((resolve, reject) => {
    entry.stop = () => {
      entry.forced = setTimeout(() => reject(new Error(entry.reason)), CANCEL_GRACE)
    }
  })
  entry.watch.start(Date.now())
  downloading.set(kind, entry)
  entry.timer = setInterval(() => {
    const step = entry.watch.tick(Date.now())
    if (step === 'waiting') send({ t: 'waiting', kind, ...(model && { model }) })
    else if (step === 'giveup') stopDownload(entry, NO_SOURCE)
  }, 1000)
  // a Cancel that came while the load still waited its turn, or the SDK was booting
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
      // what came can't be resumed (the registry's client lets go of its blocks): it goes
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
      // the request may be over already
      qvac.sdk.cancel({ requestId: entry.requestId, clearCache: true }).catch(noop)
    }
  } catch {}
  entry.stop?.()
}

// A whole file is never taken; the voice activity model goes too once no Whisper is left on disk
async function dropPartial(modelSrc) {
  const gone = asr.partialOf(modelSrc, cacheList())
  const vad = vadSrc()
  if (vad && modelSrc !== vad && modelSrc.engine === asr.WHISPER) {
    gone.push(...asr.partialOf(vad, cacheList()))
    const others = Object.values(qvac.sdk).filter(
      (src) => src !== null && typeof src === 'object' && src.engine === asr.WHISPER
    )
    // the Whisper's own parts go first, so the voice model is weighed without them
    await removeAll(gone)
    gone.length = 0
    for (const entry of asr.vadLeft(vad, others, cacheList(), os.platform())) gone.push(entry.path)
  }
  await removeAll(gone)
  // a set with nothing left in it goes too (one with a whole file in it stays)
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

// Whole percents, each sent once, and the bytes behind them, so a slow 0% and a stuck one differ
function progressOf(kind, model = null) {
  let last = -1
  let sentBytes = 0
  return (progress) => {
    const now = Date.now()
    const entry = downloading.get(kind)
    if (entry) {
      const wasLooking = entry.watch.progress(now)
      if (wasLooking) send({ t: 'resumed', kind, ...(model && { model }) })
    }
    const whole = asr.progressOf(progress)
    const at = Math.floor(whole.percentage)
    const { downloaded, total } = whole
    // every percent, and every 256 KB while the percent doesn't move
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
  // what was read ahead into it is of no use to another load
  if (kind === 'llm' && !PHONE) await forgetPrime()
  await qvac.sdk.unloadModel({ modelId: current.modelId })
}

function idle() {
  clearTimeout(embedIdle)
  embedIdle = setTimeout(() => {
    queue('embed', async () => {
      if (!loaded.embed) return
      await unloadNow('embed')
      send({ t: 'unloaded', kind: 'embed' })
    }).catch(noop)
  }, EMBED_IDLE)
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
  if (!ofKind || (PHONE && !phone.MODELS[kind].includes(model))) {
    throw new Error('Unknown model: ' + String(model).slice(0, 80))
  }
  return model
}

// A model that changed is unloaded, and loads again when needed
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

// A phone's call began or ended: while one is on, the LLM and embedding jobs give way, a model on
// its way stops and both models are let go of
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
  get inCall() {
    return inCall
  },
  get embedIdle() {
    return embedIdle
  }
}
