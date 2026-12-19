const { codeRanges, inCode } = require('./code')
const limits = require('./limits')

const MAX_TEXT = 1000
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"'`]+/gi
const TRAILING = /[.,;:!?)\]}'"»”’]+$/
const WORDS = /[\p{L}\p{N}]/u

function langOf(code) {
  if (typeof code !== 'string') return ''
  const base = code.trim().toLowerCase().split(/[-_]/)[0]
  return /^[a-z]{2,3}$/.test(base) ? base : ''
}

function modelFor(from, to) {
  return 'BERGAMOT_' + from.toUpperCase() + '_' + to.toUpperCase()
}

const ENGINE = 'nmtcpp-translation'

function pairOf(name) {
  const match = /^BERGAMOT_([A-Z]{2,3})_([A-Z]{2,3})$/.exec(typeof name === 'string' ? name : '')
  if (!match || match[1] === match[2]) return null
  return { from: match[1].toLowerCase(), to: match[2].toLowerCase() }
}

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

function captionOf(text) {
  if (typeof text !== 'string') throw new Error('text must be a string')
  const line = text.trim()
  if (line.length === 0) throw new Error('text is empty')
  return line.length > MAX_TEXT ? line.slice(0, MAX_TEXT) : line
}

function cleanTranslation(text) {
  if (typeof text !== 'string') return ''
  return text
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/^[\s\S]*<\/think>/, '')
    .replace(/>>\s*[a-z]{2,3}\s*<<\s*/gi, '')
    .trim()
}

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

function linesOf(text) {
  const out = []
  const parts = text.split('\n')
  parts.forEach((part, i) => {
    if (i > 0) out.push({ text: '\n', keep: true })
    if (part !== '') out.push({ text: part, keep: false })
  })
  return out
}

function wordsOf(piece) {
  if (!piece || piece.keep || typeof piece.text !== 'string') return null
  const words = piece.text.trim()
  return WORDS.test(words) ? words : null
}

function proseOf(pieces) {
  return pieces
    .map(wordsOf)
    .filter((words) => words !== null)
    .join('\n')
}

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
