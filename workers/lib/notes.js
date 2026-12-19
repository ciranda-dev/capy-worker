// What a call's notes say about how people talked (phase 4), worked out from when each
// person's voice detector heard them (the `talks` they wrote in the room: [{ key, intervals }]),
// the words each device transcribed and when each was in the call. Pure: the same records give
// the same insights on every device, and the same numbers as the live ones (talk.js), whether
// someone's transcript was on or not. Times are ms since the call began. Someone with no talk
// records (a call from before 1.0.6, or an older app) has their transcribed segments' times
// taken instead
const { analyze } = require('./fluency')
const { talkOf } = require('./talk')

// insightsOf({ talks: [{ key, intervals }], segments: [{ key, startMs, endMs, text, lang }],
//   attendance: [{ key, joinedMs, leftMs }], me })
// → { durationMs, speakingMs, silences: { count, longestMs }, turns, balance, people: [{ key,
//     talkMs, share, words, wpm, turns, longestTurnMs, questions, interruptions, interrupted,
//     avgResponseMs, firstSpokeMs }] }, the most talkative first. avgResponseMs and
//     firstSpokeMs are null for someone who never spoke (or never answered anyone). words,
//     wpm and questions come from the transcript, so they are null for someone with none
//     (their transcript off, or nothing of it written): not known, which is not 0. wpm is the
//     one pace Capy has, "Your speaking"'s (fluency.js): the words over the time the
//     segments that hold them span, and null under 10 s of them. It is a reading of how someone
//     spoke, so it is only ever worked out for `me` (the identity this device is): everyone
//     else's is null, as in "Your speaking", which nobody else sees. A question is a sentence
//     that ends in a question mark of any script (? ؟ ？)
function insightsOf({ talks = [], segments = [], attendance = [], me = null } = {}) {
  const byKey = new Map()
  const said = new Map() // key -> their segments, for the words and the pace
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
  // The meeting's length: from the first moment anyone was in it or spoke to the last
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

// How you spoke in a call ("Your speaking"): the fluency signals (fluency.js) of your own
// segments, each read in the language it was said in (its `lang`: the one Whisper was told, or
// the one detected for it). Only ever given your own: these are signals for you, never a
// reading of someone else.
// speakingOf([{ startMs, endMs, text, lang }]) → fluency's answer (with pace, fillers a
// minute and the filler hits' times), or null when nothing you said was transcribed
function speakingOf(segments = []) {
  const spoken = segments.filter(({ text }) => typeof text === 'string' && text.trim())
  if (spoken.length === 0) return null
  return analyze({
    segments: spoken.map(({ text, startMs, endMs, lang }) => {
      return { text, start: startMs, end: endMs, lang: typeof lang === 'string' ? lang : '' }
    })
  })
}

// Sentences ending in a question mark ("Really?? Yes." is one; Arabic's ؟ and the full-width ？
// count too)
function questionsIn(text) {
  return (text.match(/[?\u061f\uff1f]+/g) || []).length
}

module.exports = { insightsOf, speakingOf }
