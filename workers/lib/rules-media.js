const b4a = require('b4a')
const limits = require('./limits')
const { CLIP_ID, isUint32 } = require('./rules-ids')

const { COUNT, BYTES } = limits

// A live audio frame from the view: base64 (so JSON can carry it on the pipe), a sequence
// number and the sender's clock, both unsigned 32-bit
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/
const MAX_AUDIO_BASE64 = 1336 // characters: 1000 bytes of frame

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

// A live video frame from the view, the same way, with whether it's a keyframe and its
// track: the camera's, or the shared screen's
const MAX_VIDEO_BASE64 = 1398104 // characters: 1 MB of frame, a screen's keyframe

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

// A piece of a video message from the view: base64 like the audio frames
const MAX_CLIP_BASE64 = 1500000 // characters: about 1.1 MB of WebM, a second of it with room to spare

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

// A call's recording: its id is a clip's, its pieces a video message's
function recordingIdOf({ id }) {
  if (!isClipId(id)) throw new Error('id must be a recording id')
  return id
}

function recordingChunk(msg) {
  return { id: recordingIdOf(msg), data: videoPiece(msg.data) }
}

// Voice messages ride the clip pipeline: 'voice' at the start, and at the end how
// long it is and its waveform (bar heights 0–100), which the bubble draws before loading it.
// a voice message is 5 minutes at most, and every device holds the others' to it,
// with VOICE_GRACE for a recorder that stops a little late (an app before 1.0.12 stopped at 5:00
// too, looked at every 50 ms, and its length is the decoded audio's), and to what its pieces may
// weigh: MAX_VOICE_BYTES in all (Opus speech is 2 to 6 kB a second, so 5 minutes at the 48 kbps
// Capy records are under 2 MB), no more than VOICE_FLOOR and VOICE_RATE bytes a second of the
// length it says (256 kbps, far over any voice), in at most MAX_VOICE_PIECES pieces (the recorder
// cuts one a second), each no more blocks than its bytes need (Hyperblobs' 64 KB ones)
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

// The kind of a clip-start: 'voice', or undefined for a video message
function clipKindOf({ kind }) {
  if (kind === undefined) return undefined
  if (!CLIP_KINDS.includes(kind)) throw new Error('kind must be voice, or none for a video')
  return kind
}

// What a clip-end says about the recording: { duration, waveform }, or null when it says
// nothing (a video message)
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

// What a voice message's end record may say (apply's check): no length (as for a video
// message), or a length of at most 5 minutes and a waveform as clipMetaOf takes them
function isVoiceEnd({ duration, waveform }) {
  if (duration === undefined && waveform === undefined) return true
  return (
    Number.isInteger(duration) &&
    duration >= 0 &&
    duration <= MAX_VOICE_MS + VOICE_GRACE &&
    isWaveform(waveform)
  )
}

// Whether a voice message's pieces of `bytes` in all fit the length it says (ms; unsaid: the most)
function voiceFits(bytes, duration = MAX_VOICE_MS) {
  const most = Math.min(MAX_VOICE_BYTES, VOICE_FLOOR + Math.ceil(duration / 1000) * VOICE_RATE)
  return bytes <= most
}

// Whether a voice message's piece names no more blocks than its bytes need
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
