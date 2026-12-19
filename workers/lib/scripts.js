const NO_SPACES =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u
const ARABIC = /\p{Script=Arabic}/u
const QUESTION = /[?؟？]/
const ASKS = /[?؟？][\p{Sentence_Terminal}…]*$/u
const SENTENCE = /[^\p{Sentence_Terminal}…]+[\p{Sentence_Terminal}…]*|[\p{Sentence_Terminal}…]+/gu
let segmenter = null

function wordsOf(text) {
  const out = []
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'word' })
  for (const part of segmenter.segment(String(text))) if (part.isWordLike) out.push(part.segment)
  return out
}

function sentencesOf(text) {
  return (String(text).match(SENTENCE) || []).map((sentence) => sentence.trim()).filter(Boolean)
}

function asks(sentence) {
  return ASKS.test(String(sentence).trim())
}

function plainArabic(char) {
  if (/[ً-ٰٟـ]/.test(char)) return ''
  if (char === 'ٱ') return 'ا'
  if (char === 'ى') return 'ي'
  if (char === 'ة') return 'ه'
  return char
}

module.exports = { NO_SPACES, ARABIC, QUESTION, wordsOf, sentencesOf, asks, plainArabic }
