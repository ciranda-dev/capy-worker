// What the AI worker (workers/qvac.js) does on a phone: the part that can
// be read and tested without the SDK. A phone runs the desktop's own jobs with smaller models and a
// smaller context, picked by what the phone can hold (the app measures it, natively, and nothing
// downloads without a tap there), and never an LLM or embedding job while a call is on: a phone in a
// call is already encoding and decoding the media and running Whisper, and a model loaded beside them
// is what iOS kills first, warms the phone and makes the call choppy (MOBILE-AI-MODELS-0.0.2.md).
//
// - The models a phone takes, by kind (QVAC's registry constants), and the one each kind starts on.
//   Whisper Tiny, Base and Small transcribe (Base by default, as before); Llama 3.2 1B, Qwen3 1.7B
//   (the desktop's default, the one Capy's prompts are written for) and Qwen3 4B write the minutes
//   and the rest; EmbeddingGemma is Search & ask's. A model named that isn't on the list is the
//   kind's default: the phone never loads one it wasn't built for.
// - The LLM's context: 4,096 tokens on a phone, not the desktop's 8,192 (the KV cache is memory a
//   phone hasn't got). The minutes' parts and every prompt are cut to fit it (lib/minutes.js,
//   lib/fit.js).
// - The jobs a phone takes. What follows a call live (Catch me up and its read-ahead, "so far", the
//   agenda's follow, the check-in draft), the canvas and the duplicate tasks are a computer's. A
//   message is translated only with Bergamot models already on the phone, as a caption is.
const MODELS = {
  asr: ['WHISPER_TINY_Q8_0', 'WHISPER_BASE_Q8_0', 'WHISPER_SMALL_Q8_0'],
  llm: ['LLAMA_3_2_1B_INST_Q4_0', 'QWEN3_1_7B_INST_Q4', 'QWEN3_4B_INST_Q4_K_M'],
  embed: ['EMBEDDINGGEMMA_300M_Q4_0']
}
const DEFAULTS = {
  asr: 'WHISPER_BASE_Q8_0',
  llm: 'QWEN3_1_7B_INST_Q4',
  embed: 'EMBEDDINGGEMMA_300M_Q4_0'
}
const KINDS = Object.keys(MODELS)
const CTX = 4096 // tokens of a phone's LLM context
const MIN_CTX = 2048 // the least the worker ever runs an LLM with (as on the desktop)

// The message types a phone takes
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
  'week-summary',
  'index',
  'ask',
  'translate',
  'translate-message', // with the Bergamot models on the phone, as captions are
  'in-call',
  'nmt-status',
  'nmt-load',
  'nmt-delete'
])
// What the LLM looks for in a transcript on a phone: after the call only (the agenda's follow runs
// during one)
const DETECT_KINDS = ['findings', 'questions']
// The jobs that run the LLM or the embedding model
const MODEL_JOBS = new Set(['minutes', 'detect', 'prepare', 'week-summary', 'ask', 'index'])

// The sentences a refusal says (the app shows them through t())
const REFUSED = 'A phone doesn’t do this: a computer in the room does'
const IN_CALL = 'Not during a call on this phone'

// The model a kind runs on a phone: the one named when the phone takes it, else the kind's default
function modelOf(kind, name) {
  const list = MODELS[kind] || []
  return list.includes(name) ? name : DEFAULTS[kind] || null
}

// A phone's LLM context: what was asked when it is a whole number of tokens the worker runs with,
// never more than CTX
function ctxOf(n) {
  return Number.isInteger(n) && n >= MIN_CTX ? Math.min(n, CTX) : CTX
}

// Whether a message is work for the LLM or the embedding model: a job that writes or reads with one
// (the chapters kept on this device need neither), or loading or removing one
function isLlmJob(msg) {
  if (!msg || typeof msg !== 'object') return false
  if (MODEL_JOBS.has(msg.t)) return true
  if (msg.t === 'chapters') return msg.mode !== 'cached'
  if (msg.t === 'load' || msg.t === 'delete') return msg.kind === 'llm' || msg.kind === 'embed'
  return false
}

// Why a phone doesn't take a message, or null when it does: { message, cancelled }. A job that waits
// for a call to end is `cancelled` (it goes on after the call, as the desktop's after-call queue does)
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

// The models of a kind a status lists as on this phone: only the ones a phone takes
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
  REFUSED,
  IN_CALL,
  modelOf,
  ctxOf,
  isLlmJob,
  refusal,
  downloadedOn
}
