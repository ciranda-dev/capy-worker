const { analyze } = require('./fluency')
const { talkOf } = require('./talk')

function insightsOf({ talks = [], segments = [], attendance = [], me = null } = {}) {
  const byKey = new Map()
  const said = new Map()
  const questions = new Map()
  for (const { key } of attendance) byKey.set(key, [])
  const detected = new Set()
  for (const { key, intervals } of talks) {
    detected.add(key)
    byKey.set(key, [...(byKey.get(key) || []), ...intervals])
  }
  for (const { key, startMs, endMs, text, lang } of segments) {
    if (!detected.has(key)) byKey.set(key, [...(byKey.get(key) || []), [startMs, endMs]])
    said.set(key, [...(said.get(key) || []), { startMs, endMs, text, lang }])
    questions.set(key, (questions.get(key) || 0) + questionsIn(text))
  }

  const stats = talkOf(byKey)
  const times = [
    ...[...byKey.values()].flatMap((intervals) => intervals.flat()),
    ...attendance.flatMap(({ joinedMs, leftMs }) => [joinedMs, leftMs])
  ]
  const durationMs = times.length === 0 ? 0 : Math.max(...times) - Math.min(...times)
  const people = stats.people.map((person) => {
    const spoken = speakingOf(said.get(person.key))
    return {
      ...person,
      words: spoken ? spoken.words : null,
      wpm: spoken && person.key === me && spoken.pace.wpm > 0 ? spoken.pace.wpm : null,
      questions: spoken ? questions.get(person.key) : null
    }
  })
  return {
    durationMs,
    speakingMs: stats.speakingMs,
    silences: stats.silences,
    turns: stats.turns,
    balance: stats.balance,
    people
  }
}

function speakingOf(segments = []) {
  const spoken = segments.filter(({ text }) => typeof text === 'string' && text.trim())
  if (spoken.length === 0) return null
  return analyze({
    segments: spoken.map(({ text, startMs, endMs, lang }) => {
      return { text, start: startMs, end: endMs, lang: typeof lang === 'string' ? lang : '' }
    })
  })
}

function questionsIn(text) {
  return (text.match(/[?\u061f\uff1f]+/g) || []).length
}

module.exports = { insightsOf, speakingOf }
