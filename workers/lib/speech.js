const b4a = require('b4a')
const { langOf } = require('./translate')

const MODEL = 'TTS_MULTILINGUAL_SUPERTONIC3_Q8_0'
const VOICES = ['F1', 'F2', 'F3', 'F4', 'F5', 'M1', 'M2', 'M3', 'M4', 'M5']
// Supertonic 3's own list
const LANGUAGES = [
  'ar',
  'bg',
  'cs',
  'da',
  'de',
  'el',
  'en',
  'es',
  'et',
  'fi',
  'fr',
  'hi',
  'hr',
  'hu',
  'id',
  'it',
  'ja',
  'ko',
  'lt',
  'lv',
  'nl',
  'pl',
  'pt',
  'ro',
  'ru',
  'sk',
  'sl',
  'sv',
  'tr',
  'uk',
  'vi'
]
const MAX_TEXT = 20000
const RATE = 44100
const PIECE = 280
// a short first piece starts the sound sooner
const FIRST = 120
const ENDS = /[.!?…。؟！？:;,]["'”’»)\]]*$/

function languageOf(code) {
  const base = langOf(code)
  return LANGUAGES.includes(base) ? base : ''
}

function voiceOf(name) {
  return VOICES.includes(name) ? name : VOICES[0]
}

// what is wrong with a read before it reaches the model, or its plan
function checkOf(msg, detect) {
  if (msg.secure !== false) return { why: 'secure' }
  const text = textOf(msg.text)
  const pieces = piecesOf(text)
  if (pieces.length === 0) return { why: 'empty' }
  let said = msg.language
  if (said === 'auto') {
    try {
      said = detect(text.slice(0, 2000))
    } catch {
      said = ''
    }
  }
  const language = languageOf(said || msg.fallback)
  if (!language) return { why: 'language' }
  const voices = msg.voices !== null && typeof msg.voices === 'object' ? msg.voices : {}
  return { pieces, language, voice: voiceOf(voices[language]) }
}

function configOf(language, voice) {
  return { ttsEngine: 'supertonic', language, voice }
}

function textOf(text) {
  if (typeof text !== 'string') return ''
  return text
    .slice(0, MAX_TEXT * 2)
    .replace(/```[\s\S]*?(```|$)/g, '\n')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\bhttps?:\/\/\S+/gi, '')
    .split('\n')
    .map((line) =>
      line
        .replace(/^\s*((#{1,6}|>|[-*+•]|\d+[.)]|\[[ xX]\])\s+)+/, '')
        .replace(/[*_~`]+/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter((line) => /[\p{L}\p{N}]/u.test(line))
    .map((line) => (ENDS.test(line) ? line : line + '.'))
    .join(' ')
    .slice(0, MAX_TEXT)
}

function piecesOf(text) {
  const out = []
  let piece = ''
  for (const sentence of text.split(/(?<=[.!?…。؟！？]["'”’»)\]]*)\s+/)) {
    for (const part of shortOf(sentence)) {
      if (piece && piece.length + 1 + part.length > (out.length ? PIECE : FIRST)) {
        out.push(piece)
        piece = part
      } else piece = piece ? piece + ' ' + part : part
    }
  }
  if (piece) out.push(piece)
  return out
}

function shortOf(sentence) {
  if (sentence.length <= PIECE) return [sentence]
  const out = []
  let rest = sentence
  while (rest.length > PIECE) {
    const cut = rest.lastIndexOf(' ', PIECE)
    const at = cut > PIECE / 2 ? cut : PIECE
    out.push(rest.slice(0, at).trim())
    rest = rest.slice(at).trim()
  }
  if (rest) out.push(rest)
  return out
}

function base64Of(samples) {
  return b4a.toString(b4a.from(samples.buffer, samples.byteOffset, samples.byteLength), 'base64')
}

module.exports = {
  MODEL,
  VOICES,
  LANGUAGES,
  MAX_TEXT,
  PIECE,
  RATE,
  languageOf,
  voiceOf,
  checkOf,
  configOf,
  textOf,
  piecesOf,
  base64Of
}
