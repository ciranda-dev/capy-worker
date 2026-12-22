const { unmarked, line: oneLine } = require('./ask')
const { clock } = require('./minutes')
const fit = require('./fit')
const scripts = require('./scripts')

const ANSWER_TOKENS = 700
const MARGIN_TOKENS = 200
const LINE_MAX = 400
const QUOTE_MAX = 240
const WORD = /\p{L}[\p{L}\p{N}]*/gu
const SUPPORT = 0.5

function fold(text) {
  const plain = String(text).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  return scripts.ARABIC.test(plain) ? [...plain].map(scripts.plainArabic).join('') : plain
}

const tokensOf = fit.tokensOf

function budgetOf(ctxSize, prompt) {
  return ctxSize - ANSWER_TOKENS - MARGIN_TOKENS - tokensOf(prompt)
}

function contentWords(text) {
  const words = []
  for (const word of fold(text).match(WORD) || []) {
    if (!scripts.NO_SPACES.test(word)) {
      if (word.length >= 4) words.push(word)
      continue
    }
    for (const part of scripts.wordsOf(word)) if (part.length >= 2) words.push(part)
  }
  return [...new Set(words)]
}

function stem(word) {
  return word.slice(0, 5)
}

function holds(proof, word) {
  const start = stem(word)
  if (proof.stems.has(start)) return true
  return scripts.ARABIC.test(word) && proof.words.some((other) => other.includes(start))
}

function proofOf(words) {
  return { words, stems: new Set(words.map(stem)) }
}

function support(text, evidence) {
  const words = contentWords(text)
  if (words.length === 0) {
    const bare = fold(text).trim()
    return bare !== '' && fold(evidence).includes(bare) ? 1 : 0
  }
  const proof = proofOf(contentWords(evidence))
  return words.filter((word) => holds(proof, word)).length / words.length
}

function overlap(a, b) {
  const x = contentWords(a)
  const y = contentWords(b)
  if (x.length === 0 || y.length === 0) return 0
  const [short, long] = x.length <= y.length ? [x, y] : [y, x]
  const proof = proofOf(long)
  return short.filter((word) => holds(proof, word)).length / short.length
}

function sameThing(a, b, sameLine = false) {
  const shared = overlap(a, b)
  if (shared === 0) return fold(a).trim() === fold(b).trim()
  return shared >= (sameLine ? 0.5 : 1)
}

function linesOf(entries) {
  const lines = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry === null || typeof entry !== 'object') continue
    const text = oneLine(unmarked(typeof entry.text === 'string' ? entry.text : ''))
    if (text === '') continue
    const name = oneLine(unmarked(typeof entry.name === 'string' ? entry.name : '')) || 'Someone'
    lines.push({
      n: lines.length + 1,
      key: typeof entry.key === 'string' ? entry.key.slice(0, 64) : '',
      name: name.slice(0, 64),
      startMs: Number.isFinite(entry.startMs) ? Math.max(0, Math.round(entry.startMs)) : 0,
      text: text.slice(0, LINE_MAX)
    })
  }
  return lines
}

function promptLine(line) {
  return '[' + line.n + '] [' + clock(line.startMs) + '] ' + line.name + ': ' + line.text
}

function peopleOf(people) {
  const names = []
  for (const name of Array.isArray(people) ? people : []) {
    if (typeof name !== 'string') continue
    const clean = oneLine(unmarked(name)).slice(0, 64)
    if (clean !== '' && !names.includes(clean)) names.push(clean)
  }
  return names.slice(0, 50)
}

function partsOfLines(lines, { budget, overlap = 0 }) {
  const parts = []
  let part = []
  let used = 0
  let fresh = 0
  for (const line of lines) {
    const cost = tokensOf(promptLine(line)) + 1
    if (used + cost > budget && fresh > 0) {
      parts.push(part)
      part = overlap > 0 ? part.slice(-overlap) : []
      used = part.reduce((sum, item) => sum + tokensOf(promptLine(item)) + 1, 0)
      fresh = 0
    }
    part.push(line)
    used += cost
    fresh++
  }
  if (fresh > 0) parts.push(part)
  return parts
}

function stated(text) {
  return scripts
    .sentencesOf(text)
    .filter((sentence) => !scripts.asks(sentence))
    .join(' ')
}

function anchor(lines, n, words) {
  const cited = lineAt(lines, n)
  let best = { line: cited, score: support(words, stated(cited.text)) }
  for (const line of around(lines, n)) {
    const score = support(words, stated(line.text))
    if (score > best.score) best = { line, score }
  }
  return best
}

function asking(text) {
  return scripts.sentencesOf(text).filter(scripts.asks).join(' ')
}

function heardAt(text, lines, { asked = false } = {}) {
  if (!asked) return bestAt(text, lines, stated)
  const first = lines.find((line) => support(text, line.text) >= SUPPORT) ?? null
  return bestAt(text, lines, asking) || first
}

function bestAt(text, lines, part) {
  let best = null
  for (const line of lines) {
    const score = support(text, part(line.text))
    if (score >= SUPPORT && score > (best?.score ?? 0)) best = { line, score }
  }
  return best ? best.line : null
}

function momentsOf(minutes, segments, slides = []) {
  const lines = linesOf(segments)
  const at = (text, asked = false) => {
    const line = typeof text === 'string' ? heardAt(text, lines, { asked }) : null
    if (!line) return null
    const { name } = segments.find((s) => s.key === line.key && s.startMs === line.startMs) || {}
    return { key: line.key, startMs: line.startMs, ...(name && { name }) }
  }
  return {
    decisions: list(minutes?.decisions).map((text) => at(text)),
    actionItems: list(minutes?.actionItems).map((item) => at(item?.task)),
    openQuestions: list(minutes?.openQuestions).map((text) => at(text, true)),
    topics: list(minutes?.topics).map((topic) => shownAt(topic, slides))
  }
}

// one shared word is no citation: a title page shares a word with every topic
const SLIDE_WORDS = 2

function shownAt(topic, slides) {
  const said = proofOf(contentWords(str(topic?.title) + ' ' + str(topic?.summary)))
  let best = null
  for (const slide of slides) {
    const words = contentWords(slide.text)
    const shared = words.filter((word) => holds(said, word)).length
    if (shared < SLIDE_WORDS || shared / words.length < SUPPORT) continue
    if (!best || shared > best.shared) best = { slide, shared }
  }
  return best && { key: best.slide.key, startMs: best.slide.startMs, page: best.slide.page }
}

function around(lines, n, { before = 2, after = 2 } = {}) {
  const at = lines.findIndex((line) => line.n === n)
  if (at === -1) return []
  return lines.slice(Math.max(0, at - before), at + after + 1)
}

function textOf(lines) {
  return lines.map((line) => line.text).join(' ')
}

function lineAt(lines, n) {
  return Number.isInteger(n) ? (lines.find((line) => line.n === n) ?? null) : null
}

function quoteOf(line) {
  return line.text.slice(0, QUOTE_MAX)
}

function personOf(name, people) {
  const said = fold(typeof name === 'string' ? oneLine(name) : '').trim()
  if (said === '') return ''
  const exact = people.filter((person) => fold(person).trim() === said)
  if (exact.length === 1) return exact[0]
  if (exact.length > 1) return ''
  const first = said.split(/\s+/)[0]
  const firsts = people.filter((person) => fold(person).trim().split(/\s+/)[0] === first)
  return firsts.length === 1 ? firsts[0] : ''
}

function namedIn(person, lines, cited) {
  if (fold(cited.name) === fold(person)) return true
  const first = fold(person).trim().split(/\s+/)[0]
  const said = fold(textOf(lines))
  if (scripts.NO_SPACES.test(first)) return said.includes(first)
  return said.split(/[^\p{L}\p{N}]+/u).includes(first)
}

function jsonOf(text) {
  if (typeof text !== 'string') throw new Error('The answer is not text')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end < start) throw new Error('The answer is not JSON')
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    throw new Error('The answer is not valid JSON')
  }
}

function list(value) {
  return Array.isArray(value) ? value : []
}

function str(value) {
  return typeof value === 'string' ? oneLine(value) : ''
}

module.exports = {
  SUPPORT,
  QUOTE_MAX,
  fold,
  tokensOf,
  budgetOf,
  contentWords,
  support,
  overlap,
  sameThing,
  linesOf,
  promptLine,
  peopleOf,
  partsOfLines,
  stated,
  anchor,
  heardAt,
  momentsOf,
  around,
  textOf,
  lineAt,
  quoteOf,
  personOf,
  namedIn,
  jsonOf,
  list,
  str
}
