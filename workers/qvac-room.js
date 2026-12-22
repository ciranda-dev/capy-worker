const { performance } = require('perf_hooks')
const b4a = require('b4a')
const fs = require('bare-fs')
const os = require('bare-os')
const path = require('bare-path')
const asr = require('./lib/asr')
const modelfit = require('./lib/modelfit')
const { isCallId } = require('./lib/rules-ids')
const { linesOf } = require('./lib/voices')
const { send } = require('./qvac-pipe')
const qvac = require('./qvac-sdk')
const { loaded, inflight, cancelled, boot, queue, coded, cancelError, cacheList, isCached } = qvac
const { downloading, watching, stopDownload, progressOf, unloadNow } = require('./qvac-models')
const { roomsDir, spaceDir, writeJson } = require('./qvac-files')

const MODEL = 'PARAKEET_TDT_0_6B_V3_Q8_0'
const DIARIZER = 'PARAKEET_NEMOTRON_3_DIARIZATION_Q8_0'
const BYTES_PER_MS = 32
const MAX_MS = 3 * 60 * 60 * 1000
const MAX_CHUNK = 60 * 1000 * BYTES_PER_MS
const KEEP_FOR = 7 * 24 * 60 * 60 * 1000
const FIT_WAIT = 60 * 1000

const starts = new Map()
const closed = new Set()
let job = null

function placeOf(space, callId) {
  if (!isCallId(callId)) throw new Error('callId must be a call id')
  return path.join(spaceDir(roomsDir, space), callId)
}

async function hear(space, callId, atMs, pcm) {
  const place = placeOf(space, callId)
  if (!Number.isSafeInteger(atMs) || atMs < 0) throw new Error('atMs must be a time in the call')
  if (typeof pcm !== 'string' || pcm.length === 0) throw new Error('pcm must be base64 audio')
  const audio = b4a.from(pcm, 'base64')
  if (audio.byteLength % 2 !== 0 || audio.byteLength > MAX_CHUNK) {
    throw new Error('pcm must be up to a minute of 16 kHz s16le audio')
  }
  if (closed.has(place)) return
  // pieces arrive without waiting for each other, so the first one alone sets where the call starts
  if (!starts.has(place)) {
    const start = startOf(place, atMs)
    starts.set(place, start)
    start.catch(() => starts.delete(place))
  }
  const startMs = await starts.get(place)
  const at = (atMs - startMs) * BYTES_PER_MS
  if (at < 0 || at + audio.byteLength > MAX_MS * BYTES_PER_MS || closed.has(place)) return
  // written at its moment, so a muted stretch stays silence and the times stay the call's
  const fd = fs.openSync(place + '.pcm', fs.existsSync(place + '.pcm') ? 'r+' : 'w')
  try {
    fs.writeSync(fd, audio, 0, audio.byteLength, at)
  } finally {
    fs.closeSync(fd)
  }
}

async function startOf(place, atMs) {
  await swept
  const kept = await readKept(place + '.json')
  if (Number.isSafeInteger(kept?.startMs)) return kept.startMs
  await writeJson(place + '.json', { startMs: atMs })
  return atMs
}

async function voices(id, space, callId) {
  const place = placeOf(space, callId)
  const kept = await readKept(place + '.voices.json')
  if (kept) {
    send({ t: 'room-voices', id, segments: kept.segments })
    return
  }
  // closed before it is read, so no piece lands in the file after
  closed.add(place)
  const audio = await readKept(place + '.pcm', null)
  const startMs = (await readKept(place + '.json'))?.startMs
  if (!audio?.byteLength || !Number.isSafeInteger(startMs)) {
    await drop(space, callId)
    send({ t: 'room-voices', id, segments: null })
    return
  }
  const segments = await queue('asr', () => diarize(id, audio, startMs))
  if (!(await readKept(place + '.json'))) {
    send({ t: 'room-voices', id, segments: null })
    return
  }
  await writeJson(place + '.voices.json', { segments })
  await forget(place, ['.pcm', '.json'])
  starts.delete(place)
  send({ t: 'room-voices', id, segments })
}

async function diarize(id, audio, startMs) {
  job = id
  try {
    await boot()
    const modelSrc = qvac.sdk[MODEL]
    const diarizer = qvac.sdk[DIARIZER]
    if (!modelSrc || !diarizer) throw new Error('This Capy has no model that tells voices apart')
    if (cancelled.has(id)) throw cancelError()
    if (loaded.asr) {
      await unloadNow('asr')
      send({ t: 'unloaded', kind: 'asr' })
    }
    const modelConfig = { speakerAttribution: { modelSrc: diarizer, mergeSameSpeaker: false } }
    if (typeof qvac.sdk.assessModelFit === 'function') {
      const file = asr.fileOf(modelSrc, cacheList(), os.platform())
      const candidate = modelfit.candidateOf(modelfit.sourceOf(modelSrc, file), modelConfig)
      // a fit that never answers must not hold the queue of every transcription
      const answer = await Promise.race([
        qvac.sdk.assessModelFit(modelfit.inputOf([candidate])).catch((err) => {
          console.error('room fit: ' + (err?.message ?? err))
          return null
        }),
        new Promise((resolve) => setTimeout(resolve, FIT_WAIT, null))
      ])
      if (modelfit.readingOf(answer, performance.now()).verdict === 'too-large') {
        throw coded(
          'This computer has too little memory free to tell the voices apart.',
          'too-large'
        )
      }
    }
    const load = qvac.sdk.loadModel({
      modelSrc,
      modelConfig,
      modelFitPolicy: 'log',
      onProgress: progressOf('room')
    })
    const here = isCached(modelSrc) && isCached(diarizer)
    const modelId = here ? await load : await watching('room', load, { modelSrc })
    try {
      if (cancelled.has(id)) throw cancelError()
      const run = qvac.sdk.transcribe({ modelId, audioChunk: audio, metadata: true })
      inflight.set(id, run.requestId)
      return linesOf(await run, startMs)
    } catch (err) {
      if (err instanceof qvac.sdk.InferenceCancelledError) throw cancelError()
      throw err
    } finally {
      inflight.delete(id)
      await qvac.sdk.unloadModel({ modelId })
    }
  } finally {
    if (job === id) job = null
    cancelled.delete(id)
  }
}

function stop(id) {
  const entry = downloading.get('room')
  if (job === id && entry) stopDownload(entry, 'Cancelled', true)
}

async function drop(space, callId) {
  const place = placeOf(space, callId)
  closed.add(place)
  starts.delete(place)
  await forget(place, ['.pcm', '.json', '.voices.json'])
}

async function forget(place, ends) {
  for (const end of ends) await fs.promises.rm(place + end, { force: true })
}

async function readKept(file, as = 'json') {
  let data
  try {
    data = await fs.promises.readFile(file)
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
  return as === 'json' ? JSON.parse(b4a.toString(data)) : data
}

// what is left of a call nobody named or skipped goes after a week
async function sweep() {
  const now = Date.now()
  for (const space of await list(roomsDir)) {
    for (const room of await list(path.join(roomsDir, space))) {
      const dir = path.join(roomsDir, space, room)
      for (const name of await list(dir)) {
        const where = path.join(dir, name)
        const stat = await fs.promises.stat(where).catch((err) => {
          if (err?.code !== 'ENOENT') throw err
        })
        if (stat && now - stat.mtimeMs > KEEP_FOR) await fs.promises.rm(where, { force: true })
      }
    }
  }
}

async function list(dir) {
  try {
    return await fs.promises.readdir(dir)
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return []
    throw err
  }
}

// at the AI worker's start, so what a call left goes after a week even if no other call starts
const swept = sweep().catch((err) => console.error('room sweep: ' + (err?.message ?? err)))

module.exports = { hear, voices, stop, drop }
