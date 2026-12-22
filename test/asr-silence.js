const test = require('brittle')
const b4a = require('b4a')
const path = require('path')
const asr = require('../workers/lib/asr')

const RATE = 16000

let seed = 20261024
function rand() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff
  return seed / 0x7fffffff
}
function gauss() {
  let u = 0
  while (u === 0) u = rand()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand())
}
const db = (d) => Math.pow(10, d / 20)

function room(seconds, level) {
  const out = new Float32Array(Math.floor(seconds * RATE))
  let b0 = 0
  let b1 = 0
  let b2 = 0
  for (let i = 0; i < out.length; i++) {
    const w = gauss()
    b0 = 0.99765 * b0 + w * 0.099046
    b1 = 0.963 * b1 + w * 0.2965164
    b2 = 0.57 * b2 + w * 1.0526913
    const sway = 1 + 0.6 * Math.sin((2 * Math.PI * i) / (RATE * 7.3))
    out[i] = (b0 + b1 + b2 + w * 0.1848) * 0.11 * db(level) * sway
  }
  return out
}

function typing(out, from, seconds, level) {
  const end = Math.min(out.length, Math.floor((from + seconds) * RATE))
  let at = Math.floor(from * RATE)
  while (at < end) {
    for (let i = 0; i < 160 && at + i < end; i++) {
      out[at + i] += gauss() * db(level) * Math.exp(-i / 30)
    }
    at += Math.floor(RATE * (0.09 + rand() * 0.08))
  }
}

function ringback(out, level) {
  for (let at = 0; at < out.length; at += 3 * RATE) {
    for (let i = 0; i < 1.1 * RATE && at + i < out.length; i++) {
      const t = i / RATE
      const edge = Math.min(1, t / 0.08, Math.max(0, (1.1 - t) / 0.12))
      out[at + i] +=
        db(level) * edge * (Math.sin(2 * Math.PI * 440 * t) + Math.sin(2 * Math.PI * 480 * t))
    }
  }
}

function pcm(samples) {
  const out = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }
  return b4a.from(out.buffer)
}

function clips() {
  const call = room(30, -50)
  ringback(call, -30)
  typing(call, 9, 1.2, -30)
  typing(call, 21, 1.2, -30)
  const list = [{ name: '30 s of a call started alone, the ringback playing', audio: pcm(call) }]
  for (const level of [-60, -45, -30]) {
    list.push({ name: `1.2 s of hiss at ${level} dBFS`, audio: pcm(room(1.2, level)) })
    const keys = room(1.2, -70)
    typing(keys, 0, 1.2, level)
    list.push({ name: `1.2 s of typing at ${level} dBFS`, audio: pcm(keys) })
    const white = Float32Array.from({ length: 1.2 * RATE }, () => gauss() * db(level))
    list.push({ name: `1.2 s of white noise at ${level} dBFS`, audio: pcm(white) })
  }
  return list
}

async function sdkHere() {
  if (typeof Bare === 'undefined') return { skip: 'needs Bare' }
  const os = require('bare-os')
  let sdk
  try {
    sdk = await import('@qvac/inference')
  } catch (err) {
    const missing =
      err.code === 'ADDON_NOT_FOUND' ||
      (err.code === 'MODULE_NOT_FOUND' && err.specifier === '@qvac/inference')
    if (!missing) throw err
    return { skip: `@qvac/inference does not load here: ${err.message}` }
  }
  const list = asr.listing(path.join(os.homedir(), '.qvac', 'models'))
  if (!asr.isCached(sdk.WHISPER_BASE_Q8_0, list, os.platform(), sdk[asr.VAD])) {
    return { skip: 'needs Whisper Base with its voice model in ~/.qvac/models' }
  }
  const { whisperPlugin } = await import('@qvac/inference/whispercpp-transcription/plugin')
  sdk.registerPlugin(whisperPlugin)
  return { sdk }
}

test('should write nothing when nobody speaks, ringback included (12b)', async (t) => {
  const { sdk, skip } = await sdkHere()
  if (skip) {
    t.pass(`skipped: ${skip}`)
    return
  }
  // a runtime can exit with the model still loading, which brittle alone reports as a pass
  const early = () => {
    Bare.exitCode = 1
    console.error('the runtime exited before Whisper finished')
  }
  Bare.on('exit', early)
  let modelId = null
  t.teardown(async () => {
    if (modelId) await sdk.unloadModel({ modelId })
    await sdk.close()
    Bare.off('exit', early)
  })
  modelId = await sdk.loadModel({
    modelSrc: sdk.WHISPER_BASE_Q8_0,
    modelConfig: asr.loadConfig(sdk.WHISPER_BASE_Q8_0, 'auto', { vad: sdk[asr.VAD] })
  })
  for (const clip of clips()) {
    const pieces = await sdk.transcribe({ modelId, audioChunk: clip.audio, metadata: true })
    const text = pieces
      .map((piece) => piece.text.trim())
      .filter(Boolean)
      .join(' ')
    t.is(text, '', clip.name)
  }
})
