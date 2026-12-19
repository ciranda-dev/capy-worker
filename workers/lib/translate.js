// Translating captions, the plan part, kept apart from workers/qvac.js so it can be
// tested without a model. QVAC's Bergamot models (its translation docs: an nmtcpp model per
// language pair, loaded with `engine: 'Bergamot'` and the pair) go from English to many
// languages and back, so a pair without its own model goes through English in two steps; one
// that has no Bergamot path at all falls back to the LLM, which the SDK's translate() also
// drives (modelType 'llm').
//
// a message's text too, with the same Bergamot models and nothing else (never
// the LLM, never a download of its own). What is code (code.js reads the ranges the window
// reads) and what is a link goes through as it is: an address or a command translated is no
// longer one. Each line is translated apart, so the message keeps its lines.
const { codeRanges, inCode } = require('./code')
const limits = require('./limits')

const MAX_TEXT = 1000 // characters of one caption line
// The links a message shows, by the link previews' rules (linkpreview.js URL_IN_TEXT and
// TRAILING, which test/translate.js holds equal): http or https, up to a space, a quote or an
// angle bracket, without a sentence's last dot or bracket
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"'`]+/gi
const TRAILING = /[.,;:!?)\]}'"»”’]+$/
const WORDS = /[\p{L}\p{N}]/u // a piece with no letter or digit (spaces, punctuation, emoji) stays

// 'pt-BR' → 'pt', 'EN' → 'en'; '' for anything that isn't a language code
function langOf(code) {
  if (typeof code !== 'string') return ''
  const base = code.trim().toLowerCase().split(/[-_]/)[0]
  return /^[a-z]{2,3}$/.test(base) ? base : ''
}

// The model constant for one Bergamot pair, e.g. BERGAMOT_EN_PT
function modelFor(from, to) {
  return 'BERGAMOT_' + from.toUpperCase() + '_' + to.toUpperCase()
}

// The engine a Bergamot model carries in QVAC's registry
const ENGINE = 'nmtcpp-translation'

// The pair of a Bergamot constant: BERGAMOT_EN_PT → { from: 'en', to: 'pt' }; null for anything
// else (the registry's lexicons, vocabularies and metadata have constants of their own)
function pairOf(name) {
  const match = /^BERGAMOT_([A-Z]{2,3})_([A-Z]{2,3})$/.exec(typeof name === 'string' ? name : '')
  if (!match || match[1] === match[2]) return null
  return { from: match[1].toLowerCase(), to: match[2].toLowerCase() }
}

// Whether a registry constant is a Bergamot model that comes as a set of files (the model, its
// lexicon, its vocabulary and its metadata, lib/asr.js companionOf)
function isBergamot(name, modelSrc) {
  return (
    pairOf(name) !== null &&
    modelSrc !== null &&
    typeof modelSrc === 'object' &&
    modelSrc.engine === ENGINE &&
    modelSrc.companionSet !== null &&
    typeof modelSrc.companionSet === 'object'
  )
}

// How to get text from `from` to `to`, given the model constants the SDK has (a Set or an
// array): { steps: [{ model, from, to }] } with one or two Bergamot steps, { llm: true } when
// only the LLM can, or { same: true } when there's nothing to do
function planTranslation(from, to, available) {
  const has = new Set(available)
  from = langOf(from)
  to = langOf(to)
  if (!to) throw new Error('to must be a language code')
  if (!from) throw new Error('from must be a language code')
  if (from === to) return { same: true }
  const direct = modelFor(from, to)
  if (has.has(direct)) return { steps: [{ model: direct, from, to }] }
  const there = modelFor(from, 'en')
  const back = modelFor('en', to)
  if (from !== 'en' && to !== 'en' && has.has(there) && has.has(back)) {
    return {
      steps: [
        { model: there, from, to: 'en' },
        { model: back, from: 'en', to }
      ]
    }
  }
  return { llm: true }
}

// A caption line as the worker translates it: trimmed, short, and not empty
function captionOf(text) {
  if (typeof text !== 'string') throw new Error('text must be a string')
  const line = text.trim()
  if (line.length === 0) throw new Error('text is empty')
  return line.length > MAX_TEXT ? line.slice(0, MAX_TEXT) : line
}

// What a model gives back, as a caption: a Bergamot model that knows several targets can lead
// with the one it used (">>por<< Bom dia", ">>por << Bom dia"), and a thinking LLM can leave
// its </think> in
function cleanTranslation(text) {
  if (typeof text !== 'string') return ''
  return text
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/^[\s\S]*<\/think>/, '')
    .replace(/>>\s*[a-z]{2,3}\s*<<\s*/gi, '')
    .trim()
}

// ── A message's text ────────────────────────────────────────────────────

// The text's pieces, in order, that put together are the text again: { text, keep }. `keep` for
// what goes through as it is (code, links, the people it mentions, the line breaks); the others
// are words, a line's at most, to translate. `mentions` are the message's ({ start, end } in the
// text); one that isn't a range of this text, or overlaps another, is left out. Throws for what
// isn't a message's text
function messagePieces(text, mentions = []) {
  if (typeof text !== 'string') throw new Error('text must be a string')
  if (text.trim() === '') throw new Error('text is empty')
  if (limits.lengthOf(text, limits.TEXT.message.count) > limits.TEXT.message.max) {
    throw new Error('text is too long for a message')
  }
  const code = codeRanges(text)
  const kept = [...code]
  for (const match of text.matchAll(URL_IN_TEXT)) {
    const end = match.index + match[0].replace(TRAILING, '').length
    if (!inCode(code, match.index, end)) kept.push([match.index, end])
  }
  for (const range of mentionRanges(text, mentions)) {
    if (!kept.some(([start, end]) => range[0] < end && start < range[1])) kept.push(range)
  }
  kept.sort((a, b) => a[0] - b[0])
  const pieces = []
  let at = 0
  for (const [start, end] of kept) {
    if (start > at) pieces.push(...linesOf(text.slice(at, start)))
    pieces.push({ text: text.slice(start, end), keep: true })
    at = end
  }
  if (at < text.length) pieces.push(...linesOf(text.slice(at)))
  return pieces
}

// A message's mentions as [start, end] ranges of its text: whole numbers, in it, and not empty
function mentionRanges(text, mentions) {
  if (!Array.isArray(mentions)) return []
  return mentions
    .filter(
      (mention) =>
        mention !== null &&
        typeof mention === 'object' &&
        Number.isSafeInteger(mention.start) &&
        Number.isSafeInteger(mention.end) &&
        mention.start >= 0 &&
        mention.start < mention.end &&
        mention.end <= text.length
    )
    .slice(0, limits.COUNT.mentionsPerMessage)
    .map((mention) => [mention.start, mention.end])
}

// Words between what is kept, a line at a time: each line break is kept as it is
function linesOf(text) {
  const out = []
  const parts = text.split('\n')
  parts.forEach((part, i) => {
    if (i > 0) out.push({ text: '\n', keep: true })
    if (part !== '') out.push({ text: part, keep: false })
  })
  return out
}

// What of a piece goes to the model: its words without the spaces at its ends (they stay where
// they are), or null when there is nothing to translate in it
function wordsOf(piece) {
  if (!piece || piece.keep || typeof piece.text !== 'string') return null
  const words = piece.text.trim()
  return WORDS.test(words) ? words : null
}

// The words of a message, for telling its language: '' when it is all code, links and signs
function proseOf(pieces) {
  return pieces
    .map(wordsOf)
    .filter((words) => words !== null)
    .join('\n')
}

// The text again with each piece's words put back translated: `translated[i]` for pieces[i] (a
// piece with no words, or with nothing back, stays as it was, its spaces around it kept)
function joinTranslated(pieces, translated) {
  return pieces
    .map((piece, i) => {
      const words = wordsOf(piece)
      const out = typeof translated[i] === 'string' ? cleanTranslation(translated[i]) : ''
      if (words === null || out === '') return piece.text
      const start = piece.text.indexOf(words)
      return piece.text.slice(0, start) + out + piece.text.slice(start + words.length)
    })
    .join('')
}

// The language a message is in, from langdetect's candidates ([{ code, probability }], best
// first), or '' when the guess is weak: a short message ("oi", "hello") reads as several
// languages at once, and translating from the wrong one gives nonsense, so below MIN_SURE the
// person picks it instead
const MIN_SURE = 0.8

function sureLanguage(candidates) {
  const best = Array.isArray(candidates) ? candidates[0] : null
  if (!best || typeof best.code !== 'string' || best.code === 'und') return ''
  if (!(best.probability >= MIN_SURE)) return ''
  return langOf(best.code) || ''
}

module.exports = {
  MIN_SURE,
  sureLanguage,
  MAX_TEXT,
  ENGINE,
  URL_IN_TEXT,
  TRAILING,
  langOf,
  modelFor,
  pairOf,
  isBergamot,
  planTranslation,
  captionOf,
  cleanTranslation,
  messagePieces,
  wordsOf,
  proseOf,
  joinTranslated
}
