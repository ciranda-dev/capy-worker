// Tasks that may be the same: an app before 1.0.12 made the room's tasks of a call's
// minutes by itself, and minutes written again in other words (or in another language) made the
// same tasks twice ("Take a bath tomorrow" and "Take a shower tomorrow", "Tirar o cocô do
// cachorro" and "Remove dog poop"). Which two are the same is a matter of meaning, so the
// embedding model on this computer (EmbeddingGemma, the one Search & ask uses) says how close two
// titles are, and only a person merges: this only proposes pairs. Pure: workers/qvac.js gives it
// the vectors.
//
// How close is close: measured on the maintainer's titles with EmbeddingGemma 300M (no prompt
// prefix, which separated them best), the same task reworded or translated scored 0.90 to 0.95,
// a translated "Book the demo room" 0.83, and tasks that are only alike ("Prepare the Linux
// build" and "… the Windows build") up to 0.87, everything else under 0.79. So a pair is offered
// from 0.82, and the person says whether it is the same task

const MAX_TEXTS = 200 // titles in one request
const MAX_TEXT = require('./limits').TEXT.taskTitle.max // characters of one, a task's own limit
const MIN_SCORE = 0.82

// The titles, checked: 2 to MAX_TEXTS strings of 1 to MAX_TEXT characters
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

// The group of each title (the call it came from: only tasks of one call are compared), as
// strings, one per title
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

// The pairs to offer: within one group, at least `min` close, the closest first, each title in
// one pair at most (its closest one). → [{ a, b, score }], a and b indexes of the titles, a < b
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

module.exports = { MAX_TEXTS, MAX_TEXT, MIN_SCORE, textsOf, groupsOf, cosine, pairsOf }
