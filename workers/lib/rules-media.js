const b4a = require('b4a')
const limits = require('./limits')
const { CLIP_ID, KEY, isCallId, isUint32 } = require('./rules-ids')

const { COUNT, BYTES } = limits

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/
const MAX_AUDIO_BASE64 = 1336

function audioFrame({ data, seq, at }) {
  if (
    typeof data !== 'string' ||
    data.length > MAX_AUDIO_BASE64 ||
    data.length % 4 !== 0 ||
    !BASE64.test(data)
  ) {
    throw new Error('data must be a base64 audio frame')
  }
  if (!isUint32(seq) || !isUint32(at)) throw new Error('seq and at must be whole numbers')
  return { data: b4a.from(data, 'base64'), seq, at }
}

const MAX_VIDEO_BASE64 = 1398104

function videoFrame({ data, seq, at, key, track = 'camera' }) {
  if (
    typeof data !== 'string' ||
    data.length > MAX_VIDEO_BASE64 ||
    data.length % 4 !== 0 ||
    !BASE64.test(data)
  ) {
    throw new Error('data must be a base64 video frame')
  }
  if (!isUint32(seq) || !isUint32(at)) throw new Error('seq and at must be whole numbers')
  if (typeof key !== 'boolean') throw new Error('key must be true or false')
  if (track !== 'camera' && track !== 'screen') throw new Error('track must be camera or screen')
  return { data: b4a.from(data, 'base64'), seq, at, key, track }
}

const MAX_CLIP_BASE64 = 1500000

function isClipId(clipId) {
  return typeof clipId === 'string' && CLIP_ID.test(clipId)
}

function videoPiece(data) {
  if (
    typeof data !== 'string' ||
    data.length === 0 ||
    data.length > MAX_CLIP_BASE64 ||
    data.length % 4 !== 0 ||
    !BASE64.test(data)
  ) {
    throw new Error('data must be a base64 piece of video')
  }
  return b4a.from(data, 'base64')
}

function clipChunk({ clipId, data }) {
  if (!isClipId(clipId)) throw new Error('clipId must be a video message id')
  return { clipId, data: videoPiece(data) }
}

function recordingIdOf({ id }) {
  if (!isClipId(id)) throw new Error('id must be a recording id')
  return id
}

function recordingChunk(msg) {
  return { id: recordingIdOf(msg), data: videoPiece(msg.data) }
}

const TAKE_SOURCES = ['camera', 'screen']

function studioOf(studio) {
  if (studio === null || typeof studio !== 'object') return null
  const { host, callId, source, offset } = studio
  if (typeof host !== 'string' || !KEY.test(host)) return null
  if (!isCallId(callId) || !TAKE_SOURCES.includes(source)) return null
  if (!Number.isSafeInteger(offset)) return null
  return { host, callId, source, offset }
}

const CLIP_KINDS = ['voice']
const MAX_VOICE_MS = BYTES.voiceMs
const VOICE_GRACE = 2000
const MAX_VOICE_BYTES = BYTES.voice
const VOICE_RATE = 32 * 1000
const VOICE_FLOOR = 64 * 1000
const MAX_VOICE_PIECES = COUNT.voicePieces
const VOICE_BLOCK = 64 * 1024
const MAX_WAVEFORM = 64
const TOO_LONG = 'Voice messages are up to 5 minutes'

function clipKindOf({ kind }) {
  if (kind === undefined) return undefined
  if (!CLIP_KINDS.includes(kind)) throw new Error('kind must be voice, or none for a video')
  return kind
}

function clipMetaOf({ meta }) {
  if (meta === undefined || meta === null) return null
  const { duration, waveform } = meta
  if (!Number.isInteger(duration) || duration < 0) throw new Error('meta.duration must be ms')
  if (duration > MAX_VOICE_MS + VOICE_GRACE) throw new Error(TOO_LONG)
  if (!isWaveform(waveform)) throw new Error('meta.waveform must be up to 64 bars from 0 to 100')
  return { duration, waveform }
}

function isWaveform(waveform) {
  return (
    Array.isArray(waveform) &&
    waveform.length <= MAX_WAVEFORM &&
    waveform.every((bar) => Number.isInteger(bar) && bar >= 0 && bar <= 100)
  )
}

function isVoiceEnd({ duration, waveform }) {
  if (duration === undefined && waveform === undefined) return true
  return (
    Number.isInteger(duration) &&
    duration >= 0 &&
    duration <= MAX_VOICE_MS + VOICE_GRACE &&
    isWaveform(waveform)
  )
}

function voiceFits(bytes, duration = MAX_VOICE_MS) {
  const most = Math.min(MAX_VOICE_BYTES, VOICE_FLOOR + Math.ceil(duration / 1000) * VOICE_RATE)
  return bytes <= most
}

function isVoicePiece({ blockLength, byteLength }) {
  return blockLength <= Math.ceil(byteLength / VOICE_BLOCK) + 1
}

module.exports = {
  BASE64,
  MAX_AUDIO_BASE64,
  audioFrame,
  MAX_VIDEO_BASE64,
  videoFrame,
  MAX_CLIP_BASE64,
  isClipId,
  videoPiece,
  clipChunk,
  recordingIdOf,
  recordingChunk,
  TAKE_SOURCES,
  studioOf,
  CLIP_KINDS,
  MAX_VOICE_MS,
  VOICE_GRACE,
  MAX_VOICE_BYTES,
  VOICE_RATE,
  VOICE_FLOOR,
  MAX_VOICE_PIECES,
  VOICE_BLOCK,
  MAX_WAVEFORM,
  TOO_LONG,
  clipKindOf,
  clipMetaOf,
  isWaveform,
  isVoiceEnd,
  voiceFits,
  isVoicePiece
}
