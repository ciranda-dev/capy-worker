const { performance } = require('perf_hooks')
const crypto = require('crypto')
const fs = require('bare-fs')
const os = require('bare-os')
const path = require('bare-path')
const b4a = require('b4a')
const { image } = require('bare-media')
const modelfit = require('./lib/modelfit')
const edit = require('./lib/photo-edit')
const { BYTES } = require('./lib/limits')
const { photoFromView } = require('./lib/trust')
const { send } = require('./qvac-pipe')
const qvac = require('./qvac-sdk')
const { MODELS_DIR, loaded, inflight, cancelled, boot, queue, cancelError } = qvac
const { downloading, watching, stopDownload, progressOf, unloadNow } = require('./qvac-models')
const { FIT_WAIT } = require('./qvac-fit')

const IDLE = 60 * 1000
const TOO_DETAILED = 'That picture has too much detail to make small enough. Try a plainer one.'
let fitted = null
let idleTimer = null
let loadingFor = null
let registering = null
let layouts = null

// imported lazily, so a build without the diffusion addon keeps its other models
function register() {
  registering ??= import('@qvac/inference/sdcpp-generation/plugin')
    .then(({ diffusionPlugin }) => qvac.sdk.registerPlugin(diffusionPlugin))
    .catch((err) => {
      console.error('qvac: no diffusion plugin:', err?.message)
      registering = null
      throw new Error('Editing photos is not available in this build')
    })
  return registering
}

async function fit(id) {
  await boot()
  try {
    await register()
  } catch {
    send({ t: 'photo-fit', id, verdict: 'unavailable' })
    return
  }
  const reading = loaded.image
    ? { verdict: 'fits', need: null, free: null }
    : await queue('fit', assess)
  const cached = (await missing()).length === 0
  send({
    t: 'photo-fit',
    id,
    verdict: reading.verdict,
    need: reading.need,
    free: reading.free,
    size: edit.sizeOf(qvac.sdk),
    cached
  })
}

async function assess() {
  const at = performance.now()
  if (fitted && fitted.verdict !== 'unknown' && at - fitted.at < modelfit.TTL) return fitted
  const candidate = modelfit.candidateOf(qvac.sdk[edit.MODEL], edit.loadConfigOf(qvac.sdk))
  let timer = null
  try {
    const answer = await Promise.race([
      qvac.sdk.assessModelFit(modelfit.inputOf([candidate])),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          console.error('qvac: no fit answer for the photo model in time')
          resolve(null)
        }, FIT_WAIT)
      })
    ])
    fitted = modelfit.readingOf(answer, at)
  } catch (err) {
    console.error('qvac: no fit answer for the photo model:', err?.message)
    fitted = modelfit.readingOf(null, at)
  } finally {
    clearTimeout(timer)
  }
  return fitted
}

async function editPhoto(msg) {
  const { id } = msg
  try {
    const instruction = edit.instructionOf(msg.instruction)
    const photo = photoFromView(msg.photo ?? '')
    await boot()
    await register()
    await queue('image', async () => {
      if (cancelled.has(id)) throw cancelError()
      const modelId = await load(id)
      const requestId = 'photo-' + id
      inflight.set(id, requestId)
      try {
        const [still] = (await image.decode(photo, { maxFrames: 1 })).frames
        const png = await image.encode(still, { mimetype: 'image/png' })
        const seed = Math.floor(Math.random() * 2 ** 31)
        if (cancelled.has(id)) throw cancelError()
        const run = qvac.sdk.diffusion(
          edit.requestOf({ modelId, requestId, instruction, png, seed })
        )
        for await (const tick of run.progressStream) {
          send({ t: 'photo-step', id, step: tick.step, total: tick.totalSteps })
        }
        const [made] = await run.outputs
        if (!made) throw new Error('Something went wrong. Try again.')
        const webp = await webpOf(made)
        if (cancelled.has(id)) throw cancelError()
        send({ t: 'photo-edited', id, photo: b4a.toString(webp, 'base64') })
      } catch (err) {
        if (err instanceof qvac.sdk.InferenceCancelledError) throw cancelError()
        throw err
      } finally {
        inflight.delete(id)
        idle()
      }
    })
  } finally {
    cancelled.delete(id)
  }
}

async function load(id) {
  clearTimeout(idleTimer)
  if (loaded.image) return loaded.image.modelId
  const modelSrc = qvac.sdk[edit.MODEL]
  const away = await missing()
  const total = away.reduce((sum, place) => sum + (place?.size ?? 0), 0)
  const report = progressOf('image')
  const done = new Map()
  if (cancelled.has(id)) throw cancelError()
  loadingFor = id
  try {
    const begin = qvac.sdk.loadModel({
      modelSrc,
      modelConfig: edit.loadConfigOf(qvac.sdk),
      modelFitPolicy: 'log',
      onProgress: (progress) => {
        done.set(progress.downloadKey, Number(progress.downloaded) || 0)
        report(edit.downloadOf(done, total))
      }
    })
    const modelId = away.length === 0 ? await begin : await watching('image', begin, { modelSrc })
    loaded.image = { modelId, model: edit.MODEL }
    return modelId
  } catch (err) {
    // watching drops only the FLUX file's partial download, not the encoder's or the VAE's
    for (const place of await missing()) {
      if (place) await fs.promises.rm(place.path, { force: true })
    }
    throw err
  } finally {
    loadingFor = null
  }
}

async function webpOf(png) {
  const rgba = await image.decode(png, { maxFrames: 1 })
  for (const side of edit.SIDES) {
    const small = await image.resize(rgba, { maxWidth: side, maxHeight: side })
    try {
      return await image.encode(small, { mimetype: 'image/webp', maxBytes: BYTES.photo })
    } catch (err) {
      if (!/maxBytes/.test(err?.message)) throw err
    }
  }
  throw new Error(TOO_DETAILED)
}

function idle() {
  clearTimeout(idleTimer)
  idleTimer = setTimeout(
    () =>
      queue('image', () => unloadNow('image')).catch((err) => {
        console.error('qvac: could not unload the photo model:', err?.message)
      }),
    IDLE
  )
}

function cancel(id) {
  const entry = downloading.get('image')
  if (entry && loadingFor === id) stopDownload(entry, 'The download was cancelled.', true)
}

async function remove(id) {
  await boot()
  const entry = downloading.get('image')
  if (entry) stopDownload(entry, 'The download was cancelled.', true)
  await queue('image', async () => {
    await unload()
    for (const place of await placesOf()) {
      if (place) await fs.promises.rm(place.path, { force: true, recursive: true })
    }
  })
  send({ t: 'photo-deleted', id })
}

// the encoder's gguf has the Qwen3 4B chat model's file name, so files go by the loader's own path
async function placesOf() {
  layouts ??= import('@qvac/inference/model-cache-layout').catch((err) => {
    layouts = null
    throw err
  })
  const { getModelCacheLayout } = await layouts
  const shortHash = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)
  return edit.FILES.map((name) => {
    const layout = getModelCacheLayout(qvac.sdk[name], os.platform(), shortHash)
    return layout
      ? { path: path.join(MODELS_DIR, layout.path), size: qvac.sdk[name].expectedSize }
      : null
  })
}

async function missing() {
  return (await placesOf()).filter((place) => {
    try {
      return !place || fs.statSync(place.path).size !== place.size
    } catch (err) {
      if (err?.code === 'ENOENT') return true
      throw err
    }
  })
}

async function unload() {
  clearTimeout(idleTimer)
  await unloadNow('image')
}

module.exports = { fit, editPhoto, cancel, remove, unload }
