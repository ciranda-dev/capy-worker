const MAX_TEXTS = 200
const MAX_TEXT = require('./limits').TEXT.taskTitle.max
const MIN_SCORE = 0.82
// a contradiction is the same thing in other words, which the titles above put from 0.83 up, unrelated ones under 0.79
const RELATED_SCORE = 0.8
const NEAREST = 3

function textsOf(texts) {
  if (!Array.isArray(texts) || texts.length < 2 || texts.length > MAX_TEXTS) {
    throw new Error(`texts must be 2 to ${MAX_TEXTS} titles`)
  }
  for (const text of texts) {
    if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_TEXT) {
      throw new Error(`each text must be 1 to ${MAX_TEXT} characters`)
    }
  }
  return texts.map((text) => text.trim())
}

function groupsOf(groups, length) {
  if (!Array.isArray(groups) || groups.length !== length) {
    throw new Error('groups must name one group per text')
  }
  return groups.map((group) => {
    if (typeof group !== 'string' || group.length > 100) {
      throw new Error('a group must be a short string')
    }
    return group
  })
}

function cosine(a, b) {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb)
}

function pairsOf(vectors, groups, { min = MIN_SCORE } = {}) {
  const all = []
  for (let a = 0; a < vectors.length; a++) {
    for (let b = a + 1; b < vectors.length; b++) {
      if (groups[a] !== groups[b]) continue
      const score = cosine(vectors[a], vectors[b])
      if (score >= min) all.push({ a, b, score })
    }
  }
  all.sort((x, y) => y.score - x.score || x.a - y.a || x.b - y.b)
  const used = new Set()
  const pairs = []
  for (const pair of all) {
    if (used.has(pair.a) || used.has(pair.b)) continue
    used.add(pair.a)
    used.add(pair.b)
    pairs.push({ ...pair, score: Math.round(pair.score * 1000) / 1000 })
  }
  return pairs
}

function nearestOf([first, ...others]) {
  return others
    .map((vector, i) => ({ i, score: cosine(first, vector) }))
    .filter((match) => match.score >= RELATED_SCORE)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, NEAREST)
    .map((match) => ({ ...match, score: Math.round(match.score * 1000) / 1000 }))
}

module.exports = {
  MAX_TEXTS,
  MAX_TEXT,
  MIN_SCORE,
  RELATED_SCORE,
  textsOf,
  groupsOf,
  cosine,
  pairsOf,
  nearestOf
}
