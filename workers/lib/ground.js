// What the AI finds in a call's transcript is only ever shown with the
// words it comes from, and anything the model says that those words do not hold is dropped:
// "what the model made up is never shown as said". This is the part all three share, pure: the
// transcript as numbered lines a model reads (peer text is data, one line each, no markup),
// cut in parts that fit the context, and the checks a model's answer must pass against the
// lines it cites (the line exists, the words it uses are in them, a person it names is in the
// call). workers/qvac.js runs the model; nothing here imports the QVAC SDK.
const { unmarked, line: oneLine } = require('./ask')
const { clock } = require('./minutes')
const fit = require('./fit')
const scripts = require('./scripts')

const ANSWER_TOKENS = 700 // room left in the context for an answer
const MARGIN_TOKENS = 200 // the chat template
const LINE_MAX = 400 // characters of one said line the model reads
const QUOTE_MAX = 240 // characters of a line shown as what was said
const WORD = /\p{L}[\p{L}\p{N}]*/gu
const SUPPORT = 0.5 // share of a suggestion's words that must be in the lines it cites

// Lower case, no accents, and Arabic as one spelling (no harakat or tatweel, one alef, ى as ي,
// ة as ه): what a comparison of words reads
function fold(text) {
  const plain = String(text).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  return scripts.ARABIC.test(plain) ? [...plain].map(scripts.plainArabic).join('') : plain
}

// A text's tokens, guessed on the safe side per kind of character (fit.js)
const tokensOf = fit.tokensOf

// The tokens a request can spend on the transcript, after its prompt and its answer
function budgetOf(ctxSize, prompt) {
  return ctxSize - ANSWER_TOKENS - MARGIN_TOKENS - tokensOf(prompt)
}

// Words of four letters or more, folded (no case, no accents), once each: what says what a
// suggestion is about. In a script written without spaces (Chinese, Japanese, Thai…) the words
// are the ones Unicode's word breaks find, of two letters or more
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

// A word's start, so "shipping" and "ship", or "instalador" and "instaladores", are one
function stem(word) {
  return word.slice(0, 5)
}

// Whether the words `proof` hold `word`: one of them starts as it does, or, in Arabic, which
// writes "and", "the", "with" and "to" as letters joined to the front of a word ("والمشروع"
// is "and the project"), one of them has its start inside it
function holds(proof, word) {
  const start = stem(word)
  if (proof.stems.has(start)) return true
  return scripts.ARABIC.test(word) && proof.words.some((other) => other.includes(start))
}

function proofOf(words) {
  return { words, stems: new Set(words.map(stem)) }
}

// How much of `text` the `evidence` holds: the share of its content words (by stem) that are in
// the evidence. Text with no such words (a short one) counts only when it is in the evidence
// whole. 0 to 1
function support(text, evidence) {
  const words = contentWords(text)
  if (words.length === 0) {
    const bare = fold(text).trim()
    return bare !== '' && fold(evidence).includes(bare) ? 1 : 0
  }
  const proof = proofOf(contentWords(evidence))
  return words.filter((word) => holds(proof, word)).length / words.length
}

// How much of the shorter of two texts the longer holds, by their content words (stems): 1 when
// all of the shorter is in the longer. 0 when either has none
function overlap(a, b) {
  const x = contentWords(a)
  const y = contentWords(b)
  if (x.length === 0 || y.length === 0) return 0
  const [short, long] = x.length <= y.length ? [x, y] : [y, x]
  const proof = proofOf(long)
  return short.filter((word) => holds(proof, word)).length / short.length
}

// Whether two suggestions are the same thing said twice: the same words, or all the words of the
// shorter in the longer ("Friday it is" after "the beta goes out on Friday"); with `sameLine`
// (both come from one said line) half of them is enough
function sameThing(a, b, sameLine = false) {
  const shared = overlap(a, b)
  if (shared === 0) return fold(a).trim() === fold(b).trim()
  return shared >= (sameLine ? 0.5 : 1)
}

// The transcript [{ key?, name, startMs, text }] as numbered lines, in the order given, with
// nothing in them that is markup, a newline or a speaker label: [{ n (from 1), key, name,
// startMs, text }]. Lines with no words are left out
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

// "[12] [03:21] Bea: what she said", the line as the model reads it
function promptLine(line) {
  return '[' + line.n + '] [' + clock(line.startMs) + '] ' + line.name + ': ' + line.text
}

// The names of the people in the call as the model reads them: one line each, no markup, no
// repeats
function peopleOf(people) {
  const names = []
  for (const name of Array.isArray(people) ? people : []) {
    if (typeof name !== 'string') continue
    const clean = oneLine(unmarked(name)).slice(0, 64)
    if (clean !== '' && !names.includes(clean)) names.push(clean)
  }
  return names.slice(0, 50)
}

// Lines cut into parts that each fit `budget` tokens, in order; each part after the first starts
// with the last `overlap` lines of the one before, for what was said across the cut
function partsOfLines(lines, { budget, overlap = 0 }) {
  const parts = []
  let part = []
  let used = 0
  let fresh = 0 // lines of this part that are not the overlap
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

// What was said on a line that is not a question: "Can you ask Carla?" (or "هل تسأل كارلا؟",
// "你能问卡拉吗？") is nobody's decision or commitment
function stated(text) {
  return scripts
    .sentencesOf(text)
    .filter((sentence) => !scripts.asks(sentence))
    .join(' ')
}

// The line of the ones around line `n` that says `words` best, and how much of them it holds:
// { line, score }. A finding is shown with that line, who said it and when, so it is what was
// said there, not what the model says it was said where it pointed. The cited line wins a tie, and
// must be one of `lines`
function anchor(lines, n, words) {
  const cited = lineAt(lines, n)
  let best = { line: cited, score: support(words, stated(cited.text)) }
  for (const line of around(lines, n)) {
    const score = support(words, stated(line.text))
    if (score > best.score) best = { line, score }
  }
  return best
}

// The line where something the minutes say was said: the one, not a question, that holds the
// most of its words, at least SUPPORT of them, the first on a tie. null when no line does
function heardAt(text, lines) {
  let best = null
  for (const line of lines) {
    const score = support(text, stated(line.text))
    if (score >= SUPPORT && score > (best?.score ?? 0)) best = { line, score }
  }
  return best ? best.line : null
}

// Where each of the minutes' decisions and action items was said in the call's segments [{ key,
// startMs, text }]: { decisions: [{ key, startMs } | null], actionItems: [...] }, in their order
function momentsOf(minutes, segments) {
  const lines = linesOf(segments)
  const at = (text) => {
    const line = typeof text === 'string' ? heardAt(text, lines) : null
    return line && { key: line.key, startMs: line.startMs }
  }
  return {
    decisions: list(minutes?.decisions).map(at),
    actionItems: list(minutes?.actionItems).map((item) => at(item?.task))
  }
}

// The lines around line `n` (the cited one included), the evidence for what is said about it
function around(lines, n, { before = 2, after = 2 } = {}) {
  const at = lines.findIndex((line) => line.n === n)
  if (at === -1) return []
  return lines.slice(Math.max(0, at - before), at + after + 1)
}

function textOf(lines) {
  return lines.map((line) => line.text).join(' ')
}

// The line a model cited, if it is one of `lines`
function lineAt(lines, n) {
  return Number.isInteger(n) ? (lines.find((line) => line.n === n) ?? null) : null
}

// What was said on a line, to show as said: the transcript's own words
function quoteOf(line) {
  return line.text.slice(0, QUOTE_MAX)
}

// Who a name the model wrote is, among the people of the call: the same name, or the first name
// when only one person has it. '' when it is nobody in the call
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

// Whether a person is in the lines: they said the cited line, or someone said their name (in a
// script written without spaces, anywhere in what was said)
function namedIn(person, lines, cited) {
  if (fold(cited.name) === fold(person)) return true
  const first = fold(person).trim().split(/\s+/)[0]
  const said = fold(textOf(lines))
  if (scripts.NO_SPACES.test(first)) return said.includes(first)
  return said.split(/[^\p{L}\p{N}]+/u).includes(first)
}

// The JSON object in a model's answer (what lies between its first '{' and last '}')
function jsonOf(text) {
  if (typeof text !== 'string') throw new Error('The answer is not text')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end < start) throw new Error('The answer is not JSON')
  try {
    return JSON.parse(text.slice(start, end + 1)) // between braces, so an object when it parses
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
