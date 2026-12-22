const { plainArabic } = require('./scripts')

const MAX_TERMS = 8
const RADIUS = 70
const MAX_HITS = 200

function fold(text) {
  return folding(text).folded
}

function folding(text) {
  const source = String(text)
  let folded = ''
  const at = []
  let index = 0
  for (const char of source) {
    const lower = char.toLowerCase()
    const plain = [...lower.normalize('NFD').replace(/[̀-ͯ]/g, '')].map(plainArabic).join('')
    const out = plain === '' || plain.length === char.length ? plain : lower
    for (let i = 0; i < out.length; i++) at.push(index + i)
    folded += out
    index += char.length
  }
  at.push(index)
  return { folded, at }
}

function termsOf(query) {
  const words = fold(typeof query === 'string' ? query : '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
  return [...new Set(words)].slice(0, MAX_TERMS)
}

function snippetOf(text, terms) {
  const { folded, at } = folding(text)
  if (!terms.every((term) => folded.includes(term))) return null
  const first = at[Math.min(...terms.map((term) => folded.indexOf(term)))]
  let start = Math.max(0, first - RADIUS)
  let end = Math.min(text.length, first + RADIUS * 2)
  if (start > 0) {
    const space = text.indexOf(' ', start)
    if (space !== -1 && space < first) start = space + 1
  }
  if (end < text.length) {
    const space = text.lastIndexOf(' ', end)
    if (space > first) end = space
  }
  const ranges = []
  for (const term of terms) {
    let found = folded.indexOf(term)
    while (found !== -1) {
      const [from, to] = [at[found], at[found + term.length]]
      if (from >= start && to <= end) ranges.push([from - start, to - start])
      found = folded.indexOf(term, found + term.length)
    }
  }
  ranges.sort((a, b) => a[0] - b[0])
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return {
    text: prefix + text.slice(start, end) + suffix,
    ranges: ranges.map(([from, to]) => [from + prefix.length, to + prefix.length])
  }
}

function minutesLines(minutes) {
  if (!minutes || typeof minutes !== 'object') return []
  const lines = []
  const add = (field, text) => {
    if (typeof text === 'string' && text.trim()) lines.push({ field, text })
  }
  add('title', minutes.title)
  add('summary', minutes.summary)
  const list = (items) => (Array.isArray(items) ? items : [])
  for (const topic of list(minutes.topics)) {
    add('topic', [topic?.title, topic?.summary].filter(Boolean).join(': '))
  }
  for (const text of list(minutes.decisions)) add('decision', text)
  for (const item of list(minutes.actionItems)) {
    add('task', [item?.task, item?.owner].filter(Boolean).join(' — '))
  }
  for (const text of list(minutes.openQuestions)) add('question', text)
  for (const text of list(minutes.nextSteps)) add('step', text)
  return lines
}

function searchRoom({ query, calls = [], messages = [] }) {
  const terms = termsOf(query)
  const result = { terms, calls: [], messages: [] }
  if (terms.length === 0) return result
  let hits = 0
  for (const call of [...calls].sort((a, b) => b.startedAt - a.startedAt)) {
    const found = []
    for (const line of minutesLines(call.minutes)) {
      const snippet = snippetOf(line.text, terms)
      if (snippet) found.push({ kind: 'minutes', field: line.field, ...snippet })
    }
    for (const decision of call.decisions || []) {
      const snippet = decision.text ? snippetOf(decision.text, terms) : null
      if (snippet) {
        found.push({
          kind: 'decision',
          id: decision.id,
          key: decision.key,
          startMs: decision.momentMs,
          ...snippet
        })
      }
    }
    for (const segment of call.segments || []) {
      const snippet = segment.text ? snippetOf(segment.text, terms) : null
      if (snippet) {
        found.push({ kind: 'segment', key: segment.key, startMs: segment.startMs, ...snippet })
      }
    }
    for (const slide of call.slides || []) {
      const snippet = snippetOf(slide.text, terms)
      if (snippet) {
        found.push({
          kind: 'slide',
          key: slide.key,
          startMs: slide.startMs,
          page: slide.page,
          ...snippet
        })
      }
    }
    if (found.length === 0) continue
    const room = Math.max(0, MAX_HITS - hits)
    hits += Math.min(found.length, room)
    result.calls.push({
      callId: call.callId,
      startedAt: call.startedAt,
      title: typeof call.minutes?.title === 'string' ? call.minutes.title : '',
      hits: found.slice(0, room)
    })
    if (hits >= MAX_HITS) break
  }
  for (const message of [...messages].sort((a, b) => b.at - a.at)) {
    if (hits >= MAX_HITS) break
    const snippet = typeof message.text === 'string' ? snippetOf(message.text, terms) : null
    if (!snippet) continue
    hits++
    const { id, from, at, kind, callId } = message
    result.messages.push({
      id,
      from,
      at,
      ...(kind && { kind }),
      ...(callId && { callId }),
      ...snippet
    })
  }
  return result
}

module.exports = { fold, termsOf, snippetOf, minutesLines, searchRoom }
