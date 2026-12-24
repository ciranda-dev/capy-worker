const MODELS = {
  asr: ['WHISPER_TINY_Q8_0', 'WHISPER_BASE_Q8_0', 'WHISPER_SMALL_Q8_0'],
  llm: ['LLAMA_3_2_1B_INST_Q4_0', 'QWEN3_1_7B_INST_Q4', 'QWEN3_4B_INST_Q4_K_M'],
  embed: ['EMBEDDINGGEMMA_300M_Q4_0'],
  ocr: ['OCR_DOCTR_RECOGNIZER']
}
const DEFAULTS = {
  asr: 'WHISPER_BASE_Q8_0',
  llm: 'QWEN3_1_7B_INST_Q4',
  embed: 'EMBEDDINGGEMMA_300M_Q4_0'
}
const KINDS = Object.keys(MODELS)
const CTX = 4096
const MIN_CTX = 2048

const JOBS = new Set([
  'config',
  'load',
  'cancel-load',
  'unload',
  'status',
  'delete',
  'transcribe',
  'cancel',
  'minutes',
  'my-minutes',
  'detect',
  'chapters',
  'prepare',
  'missed',
  'follow-up',
  'week-summary',
  'index',
  'ask',
  'translate',
  'translate-message',
  'in-call',
  'nmt-status',
  'nmt-load',
  'nmt-delete',
  'speech-status',
  'speech-load',
  'speech-delete',
  'speak',
  'read-image',
  'photo-fit',
  'photo-edit',
  'photo-delete'
])
const DETECT_KINDS = ['findings', 'questions']
const MODEL_JOBS = new Set([
  'minutes',
  'detect',
  'prepare',
  'missed',
  'follow-up',
  'week-summary',
  'ask',
  'index',
  'speak',
  'speech-load',
  'read-image',
  'photo-edit'
])
const CALL_STOPS = ['llm', 'embed', 'ocr', 'image']

const REFUSED = 'A phone doesn’t do this: a computer in the room does'
const IN_CALL = 'Not during a call on this phone'

function modelOf(kind, name) {
  const list = MODELS[kind] || []
  return list.includes(name) ? name : DEFAULTS[kind] || null
}

function ctxOf(n) {
  return Number.isInteger(n) && n >= MIN_CTX ? Math.min(n, CTX) : CTX
}

function isLlmJob(msg) {
  if (!msg || typeof msg !== 'object') return false
  if (MODEL_JOBS.has(msg.t)) return true
  if (msg.t === 'chapters') return msg.mode !== 'cached'
  if (msg.t === 'load' || msg.t === 'delete') return ['llm', 'embed', 'ocr'].includes(msg.kind)
  return false
}

function refusal(msg, { inCall = false } = {}) {
  if (!msg || typeof msg !== 'object' || !JOBS.has(msg.t)) {
    return { message: REFUSED, cancelled: false }
  }
  if (msg.t === 'detect' && !DETECT_KINDS.includes(msg.kind)) {
    return { message: REFUSED, cancelled: false }
  }
  if (inCall && isLlmJob(msg)) return { message: IN_CALL, cancelled: true }
  return null
}

function downloadedOn(kind, ids) {
  const list = MODELS[kind] || []
  return (Array.isArray(ids) ? ids : []).filter((id) => list.includes(id))
}

module.exports = {
  MODELS,
  DEFAULTS,
  KINDS,
  CTX,
  JOBS,
  DETECT_KINDS,
  CALL_STOPS,
  REFUSED,
  IN_CALL,
  modelOf,
  ctxOf,
  isLlmJob,
  refusal,
  downloadedOn
}
