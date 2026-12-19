const { unmarked, line } = require('./ask')
const fit = require('./fit')
const { languageName } = require('./minutes')

const CHARS_PER_TOKEN = fit.CHARS_PER_TOKEN

function oneLine(text, max = 300) {
  const out = line(unmarked(typeof text === 'string' ? text : ''))
  return out.length > max ? out.slice(0, max - 1).trimEnd() + '…' : out
}

function languageHint(language) {
  const name = languageName(language)
  return name ? "\nIf you can't tell the language, write in " + name + '.' : ''
}

const tokensOf = fit.tokensOf

function budgetChars(ctxSize, system, { answer = 700, margin = 300 } = {}) {
  const tokens = ctxSize - answer - margin - tokensOf(system)
  return fit.charsFor(tokens)
}

function jsonObjectOf(text, what) {
  if (typeof text !== 'string') throw new Error(`The ${what} is not text`)
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end < start) throw new Error(`The ${what} is not JSON`)
  let value
  try {
    value = JSON.parse(text.slice(start, end + 1))
  } catch {
    throw new Error(`The ${what} is not valid JSON`)
  }
  return value
}

function plain(text) {
  return String(text)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function words(text) {
  const out = plain(text)
  return out === '' ? [] : out.split(' ')
}

function str(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function list(value) {
  return Array.isArray(value) ? value : []
}

function newestFitting(lines, room) {
  const kept = []
  let used = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const cost = lines[i].length + 1
    if (used + cost > room) break
    kept.unshift(lines[i])
    used += cost
  }
  return { kept, left: lines.length - kept.length }
}

module.exports = {
  CHARS_PER_TOKEN,
  oneLine,
  languageHint,
  tokensOf,
  budgetChars,
  jsonObjectOf,
  plain,
  words,
  str,
  isObject,
  list,
  newestFitting
}
