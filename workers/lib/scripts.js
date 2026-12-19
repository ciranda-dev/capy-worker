// What Unicode says about how each script is written, for the parts of Capy that read what people
// said in any language (the checks of what the AI finds, search, a call's questions): where words
// and sentences end, which marks a question, which letters Arabic spells two ways. Facts of the
// scripts and of Unicode's data, never a list of one language's words. Pure; Node and Bare both
// carry ICU (Intl.Segmenter)

// Scripts written without spaces between words: Chinese, Japanese, Thai, Lao, Khmer, Burmese
const NO_SPACES =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u
const ARABIC = /\p{Script=Arabic}/u
// The question marks of the scripts that have one: ? ؟ ？
const QUESTION = /[?؟？]/
// A sentence that ends in one of them (a "?!" too)
const ASKS = /[?؟？][\p{Sentence_Terminal}…]*$/u
// A sentence's end in any script (. ? ! ؟ 。 ？ ！ । and the others Unicode names), or an ellipsis
const SENTENCE = /[^\p{Sentence_Terminal}…]+[\p{Sentence_Terminal}…]*|[\p{Sentence_Terminal}…]+/gu
// (made on first use: nothing of Intl runs while the worker loads)
let segmenter = null

// The words of a piece of text as Unicode's word breaks find them: "我们明天开会" is three, not one
function wordsOf(text) {
  const out = []
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'word' })
  for (const part of segmenter.segment(String(text))) if (part.isWordLike) out.push(part.segment)
  return out
}

// The sentences of a text, each with its end, trimmed
function sentencesOf(text) {
  return (String(text).match(SENTENCE) || []).map((sentence) => sentence.trim()).filter(Boolean)
}

// Whether a sentence is a question: it ends in a question mark of its script
function asks(sentence) {
  return ASKS.test(String(sentence).trim())
}

// One Arabic letter as it is searched: the harakat and the tatweel are no letter, an alef is an
// alef whatever sits on it (after NFD, its hamza or madda is a mark), alef wasla too, ى is ي and ة
// is ه. Any other character as it is
function plainArabic(char) {
  if (/[ً-ٰٟـ]/.test(char)) return ''
  if (char === 'ٱ') return 'ا'
  if (char === 'ى') return 'ي'
  if (char === 'ة') return 'ه'
  return char
}

module.exports = { NO_SPACES, ARABIC, QUESTION, wordsOf, sentencesOf, asks, plainArabic }
