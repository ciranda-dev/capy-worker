// How someone spoke, read from their own transcript: words said again right away ("I I",
// "eu acho eu acho"), words that started over ("b-b-but", "pro problema"), filler words
// ("um", "éé", and "like", "tipo", "né" where they work as fillers) and long pauses inside a
// sentence. Signals, not a diagnosis: Whisper leaves out most "um"s and writes what it
// expects to hear, so these count what it wrote, never all that was said. Pure and
// deterministic: Node and Bare, the same segments always give the same answer.
//
// analyze({ segments: [{ text, start, end, lang }], lang }) → { words, counted, langs, others,
//   repetitions: [{ text, count }], phrases: [{ text, count }], partWords: [{ text, at }],
//   fillers: { word: count }, fillerHits: [{ text, at }], pace: { wpm, level },
//   fillersPerMinute, pauses: [{ at, ms }], counts: { repetitions, phrases, partWords, fillers,
//   pauses } }
// start, end and at are ms (since the call began, in Capy). Each segment is read in its own
// language: its `lang` (Whisper's code, or the one detected for it: 'en', 'pt-BR'…), else the
// call's `lang`, else, when every other segment is in one language, that one. The words said
// twice, the ones that started over and the fillers are words of a language: they are counted
// only in English, Portuguese and Spanish, the languages Capy has lists for, and never with
// another language's list ("um" is "one" in Portuguese, "em" "in", "er" "he" in German). What
// was said in any other language, or in one nobody could tell, is not counted: `counted` is how
// many words were, `langs` the languages they were in and `others` the other languages heard
// ('' for speech whose language nobody could tell), so the view can say "not available in this
// language" instead of a 0 nobody measured. Long pauses end at any script's sentence end.
// Words are counted by what the script writes them with: spaces, or, in Chinese, Japanese, Thai
// and the other scripts written without them, the Unicode word breaks (Intl.Segmenter). Pace is
// the words over the time you were speaking; it is judged slow under 110 a minute and fast
// over 160 only for English, where those bands come from, and is a plain rate otherwise; with
// under 10 s of speech there is none (wpm 0, level null, fillersPerMinute null). A filler hit's
// at is snapped to the nearest second inside that speech, since Whisper's times drift

const REPEAT_GAP = 1000 // ms: a word again after a longer gap isn't said again "right away"
const PREFIX_GAP = 500 // ms: likewise for a word that started over
const PAUSE_MIN = 1000 // ms: a pause this long inside a sentence is a long one
const PAUSE_MAX = 3000 // ms: longer, and it's more likely the end of what they were saying
const TOP = 6 // repetitions and phrases listed, the most said first
const SLOW_WPM = 110 // English words a minute below this read as slow (Lario's pace-classifier.ts)
const FAST_WPM = 160 // and above this as fast
const PACE_MIN_MS = 10000 // ms of speech before a pace or a rate a minute means anything

// Filled pauses: sounds with no meaning, counted wherever they are (written as Whisper spells
// them, any length), and what each counts as
const FILLED = {
  en: [
    [/^u+m+$/, 'um'],
    [/^u+h+$/, 'uh'],
    [/^u+h+m+$/, 'uhm'],
    [/^e+r+m*$/, 'er'],
    [/^a+h+$/, 'ah'],
    [/^h+m+$/, 'hm'],
    [/^m{2,}$/, 'mm']
  ],
  pt: [
    [/^é{2,}$/, 'éé'],
    [/^e+h+$/, 'eh'],
    [/^ã+$/, 'ã'],
    [/^hã+$/, 'hã'],
    [/^a+h+n+$/, 'ahn'],
    [/^hu+m+$/, 'hum'],
    [/^h+m+$/, 'hm'],
    [/^u+h+m+$/, 'uhm'],
    [/^m{2,}$/, 'mm']
  ],
  es: [
    [/^e+h+$/, 'eh'],
    [/^e+m+$/, 'em'],
    [/^h+m+$/, 'hm'],
    [/^m{2,}$/, 'mm']
  ]
}

// Discourse markers: real words that are fillers only sometimes ("I like it" isn't one), so
// they count only where they work as one (markerHere). Longest first, so "tipo assim" wins
// over "tipo"
const MARKERS = {
  en: [
    'you know',
    'i mean',
    'kind of',
    'sort of',
    'like',
    'so',
    'well',
    'basically',
    'actually',
    'literally',
    'right'
  ],
  pt: [
    'tipo assim',
    'quer dizer',
    'né',
    'tipo',
    'então',
    'aí',
    'assim',
    'sabe',
    'entendeu',
    'tá',
    'bom',
    'olha'
  ],
  es: ['o sea', 'es decir', 'pues', 'bueno', 'vale', 'entonces', 'mira', 'sabes', 'este']
}

// Asked at the end of a sentence after a comma, these are tags ("…, right?", "…, sabe?"): a
// filler there too. "né" ("não é" worn down) is one wherever it is
const TAGS = new Set(['sabe', 'entendeu', 'tá', 'right', 'you know', 'sabes', 'vale'])
// Markers that open what someone says as a filler even without a comma after them ("So I…",
// "Tipo eu…"); the others need one ("Right, …", "Bom, …", not "Right now", "Bom dia")
const OPENERS = new Set([
  'so',
  'well',
  'basically',
  'então',
  'aí',
  'tipo',
  'tipo assim',
  'pues',
  'o sea',
  'entonces'
])

// Doubles that are grammar or emphasis, not a repetition ("no no", "that that")
const DOUBLES = {
  en: ['no', 'yes', 'very', 'that', 'had', 'bye', 'so', 'really'],
  pt: ['não', 'sim', 'tá', 'é', 'já', 'muito', 'tchau', 'bem'],
  es: ['no', 'sí', 'muy', 'ya', 'adiós', 'bien']
}

// Short words that begin longer ones without starting over ("in information", "a aula")
const SHORT_WORDS = {
  en: 'an at be by do go he if in is it me my no of on or so to up us we am and are but can did for get had has her him his how its let may not now off old one our out own say see she the too two was way who why yes yet you all any few new any',
  pt: 'um uma de da do das dos em no na nos nas ao aos à às se me te lhe eu tu ele ela nós vós que com por pra pro para sem sob mas nem ou já não sim só lá cá aí ali bem mal tão era foi ser ter vai vou dá dar dei fez faz há são sou tem meu teu seu sua mais até nada isso esse essa este esta ano dia mês hoje',
  es: 'un una de del en el la lo los las al se me te le les yo tú él que con por para sin sus mis tus mas pero ni ya no sí muy más hay ser era fue soy son vas voy dar doy día año hoy'
}

const LANGS = ['en', 'pt', 'es']
// Scripts written without spaces between words: there a word is what Unicode's word breaks say
const NO_SPACES =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u
// (made on first use: nothing of Intl runs while the worker loads)
let segmenter = null
const words = () => (segmenter ??= new Intl.Segmenter(undefined, { granularity: 'word' }))
// A sentence's end in any script (. ? ! ؟ 。 ？ ！ । …): Unicode's Sentence_Terminal
const STOP = /\p{Sentence_Terminal}/u

function analyze({ segments = [], lang = '' } = {}) {
  const ordered = segments
    .filter((segment) => typeof segment?.text === 'string')
    .map((segment) => ({ ...segment, start: msOf(segment.start), end: msOf(segment.end) }))
    .sort((a, b) => a.start - b.start)
  const codes = languagesOf(ordered, lang)
  const tokens = []
  ordered.forEach((segment, index) => {
    tokens.push(...tokensOf(segment, index, listsOf(codes[index])))
  })
  // The time you were speaking, from the segments' own starts and ends (union: no overlap
  // counted twice), for the pace and the fillers a minute; and the part of it in a language
  // whose fillers are counted
  const speech = union(ordered.map(({ start, end }) => [start, end]))
  const speakingMs = total(speech)
  const listed = ordered.filter((segment, index) => listsOf(codes[index]) !== null)
  const listedMs = total(union(listed.map(({ start, end }) => [start, end])))
  const heard = new Set()
  tokens.forEach((token) => heard.add(codes[token.segment]))
  const langs = [...heard].filter((code) => listsOf(code) !== null).sort()
  const others = [...heard].filter((code) => listsOf(code) === null).sort()
  const count = (list) => list.reduce((sum, token) => sum + token.count, 0)

  const result = {
    words: count(tokens),
    counted: count(tokens.filter((token) => token.lists !== null)),
    langs,
    others,
    repetitions: [],
    phrases: [],
    partWords: [],
    fillers: {},
    fillerHits: [],
    pauses: []
  }
  const hits = [] // { text, at } before snapping
  const repeated = new Map()
  const phrases = new Map()
  const taken = new Map() // token → the repeated phrase it is in, so its words don't count again

  // Phrases of three words, then two, said twice or more in a row
  for (const size of [3, 2]) {
    for (let i = 0; i + 2 * size <= tokens.length; i++) {
      if (taken.has(i)) continue
      let times = 0
      while (sameRun(tokens, i + times * size, size) && together(tokens, i, (times + 2) * size)) {
        times++
      }
      if (times === 0) continue
      const text = tokens
        .slice(i, i + size)
        .map((token) => token.word)
        .join(' ')
      phrases.set(text, (phrases.get(text) || 0) + times)
      for (let j = i; j < i + (times + 1) * size; j++) taken.set(j, i)
      i += (times + 1) * size - 1
    }
  }

  // Words said again right away
  for (let i = 1; i < tokens.length; i++) {
    const before = tokens[i - 1]
    const token = tokens[i]
    const lists = token.lists
    if (token.word !== before.word || !/\p{L}/u.test(token.word)) continue
    if (lists === null || before.lists === null) continue // a language Capy has no lists for
    if (taken.has(i) && taken.get(i) === taken.get(i - 1)) continue // "a b a a b a"'s middle
    if (before.stop || !close(before, token, REPEAT_GAP) || lists.doubles.has(token.word)) continue
    if (isFilled(token.word, lists)) continue // "um um" is two fillers, counted there
    repeated.set(token.word, (repeated.get(token.word) || 0) + 1)
  }

  // Words that started over
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    const next = tokens[i + 1]
    if (isPartWord(token, next)) result.partWords.push({ text: token.word, at: token.at })
  }

  // Fillers: the sounds anywhere, the markers where they work as one
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].lists === null) continue
    const filled = filledOf(tokens, i)
    if (filled) {
      result.fillers[filled] = (result.fillers[filled] || 0) + 1
      hits.push({ text: filled, at: tokens[i].at })
      continue
    }
    const marker = markerAt(tokens, i)
    if (!marker) continue
    if (markerHere(tokens, i, marker)) {
      result.fillers[marker.text] = (result.fillers[marker.text] || 0) + 1
      hits.push({ text: marker.text, at: tokens[i].at })
    }
    i += marker.size - 1
  }

  // Long pauses inside a sentence: between two of their utterances, after one that didn't end
  for (let i = 1; i < ordered.length; i++) {
    const before = ordered[i - 1]
    const gap = ordered[i].start - before.end
    if (gap < PAUSE_MIN || gap > PAUSE_MAX || endsSentence(before.text)) continue
    if (!/\p{L}/u.test(before.text) || !/\p{L}/u.test(ordered[i].text)) continue
    result.pauses.push({ at: before.end, ms: gap })
  }

  result.repetitions = ranked(repeated)
  result.phrases = ranked(phrases)
  const sum = (map) => [...map.values()].reduce((total, count) => total + count, 0)
  result.counts = {
    repetitions: sum(repeated),
    phrases: sum(phrases),
    partWords: result.partWords.length,
    fillers: Object.values(result.fillers).reduce((total, count) => total + count, 0),
    pauses: result.pauses.length
  }
  // Pace and fillers a minute, and where the fillers were: the nearest second you
  // were speaking, so a timestamp that drifted into a silence lands on speech again
  // A few seconds of speech don't make a pace (a one-second burst of five words is not "300 a
  // minute"): under PACE_MIN_MS there is none, and the rates are null
  // The fillers a minute are over the time spoken in a language they are counted in
  if (speakingMs < PACE_MIN_MS) {
    result.pace = { wpm: 0, level: null }
  } else {
    const wpm = Math.round(result.words / (speakingMs / 60000))
    const english = langs.length === 1 && langs[0] === 'en' && others.length === 0
    const level = wpm < SLOW_WPM ? 'slow' : wpm > FAST_WPM ? 'fast' : 'steady'
    result.pace = { wpm, level: english ? level : null }
  }
  result.fillersPerMinute =
    listedMs < PACE_MIN_MS
      ? null
      : Math.round((result.counts.fillers / (listedMs / 60000)) * 10) / 10
  result.fillerHits = hits.map(({ text, at }) => ({ text, at: snapToSpeech(at, speech) }))
  return result
}

// A language as Whisper or the computer names it, as its two letters: 'pt-BR' and 'PT' are 'pt'
function codeOf(lang) {
  return String(lang || '')
    .toLowerCase()
    .split(/[-_]/)[0]
}

// The language of each segment: its own, else the call's, else the one language all the others
// are in; '' when nobody can tell
function languagesOf(ordered, lang) {
  const codes = ordered.map((segment) => codeOf(segment.lang) || codeOf(lang))
  const heard = new Set(codes.filter(Boolean))
  const only = heard.size === 1 ? [...heard][0] : ''
  return codes.map((code) => code || only)
}

// The lists of a language ('pt-BR' reads as 'pt'), or null for one Capy has none for: its
// fillers are never read with another language's words
const LISTS = new Map()
function listsOf(lang) {
  const code = codeOf(lang)
  if (!LANGS.includes(code)) return null
  if (!LISTS.has(code)) {
    LISTS.set(code, {
      filled: FILLED[code],
      markers: MARKERS[code].map((text) => text.split(' ')).sort((a, b) => b.length - a.length),
      doubles: new Set(DOUBLES[code]),
      short: new Set(SHORT_WORDS[code].split(' ')),
      pt: code === 'pt'
    })
  }
  return LISTS.get(code)
}

// A segment's words: lower case, accents kept ("é" isn't "e"), punctuation off except a
// hyphen inside or at the end of a word ("b-b-but", "th-"), and what followed each one: a
// comma, the end of a sentence, an ellipsis (a hesitation). Each carries the lists of the
// segment's language (null: none) and how many words it is (more than one only in a script
// written without spaces)
function tokensOf(segment, index, lists) {
  const tokens = []
  for (const raw of segment.text.normalize('NFC').toLowerCase().split(/\s+/)) {
    const word = raw.replace(/^[^\p{L}\p{N}]+/u, '').replace(/[^\p{L}\p{N}-]+$/u, '')
    const trail = raw.slice(raw.indexOf(word) + word.length)
    const clean = word.replace(/-+$/, '-')
    if (!/[\p{L}\p{N}]/u.test(clean)) continue
    tokens.push({
      word: clean,
      count: wordsIn(clean),
      lists,
      segment: index,
      at: segment.start,
      end: segment.end,
      comma: /[,;:—–]/.test(trail),
      stop: STOP.test(trail) && !/…|\.\.\./.test(trail),
      ellipsis: /…|\.\.\./.test(trail),
      first: false
    })
  }
  if (tokens.length > 0) tokens[0].first = true
  return tokens
}

// How many words a piece between spaces is: one, or, in a script written without spaces, as
// many as Unicode's word breaks find in it
function wordsIn(piece) {
  if (!NO_SPACES.test(piece)) return 1
  let count = 0
  for (const part of words().segment(piece)) if (part.isWordLike) count++
  return count
}

// Two words close enough in time to be one after the other: in the same utterance, or the
// next one starting soon after
function close(before, token, gap) {
  return before.segment === token.segment || token.at - before.end <= gap
}

function sameRun(tokens, i, size) {
  if (i + 2 * size > tokens.length) return false
  const words = new Set()
  for (let j = 0; j < size; j++) {
    const a = tokens[i + j]
    const b = tokens[i + size + j]
    if (a.word !== b.word || !/\p{L}/u.test(a.word) || !a.lists || !b.lists) return false
    words.add(a.word)
  }
  return words.size > 1 // "the the the the" is a word said again, not a phrase
}

// Tokens i to i + length - 1 come one after the other, no sentence ending among them
function together(tokens, i, length) {
  for (let j = i + 1; j < i + length; j++) {
    if (tokens[j - 1].stop || !close(tokens[j - 1], tokens[j], REPEAT_GAP)) return false
  }
  return true
}

function isPartWord(token, next) {
  const { word, lists } = token
  if (lists === null) return false
  // "b-b-but", "I-I"; a whole word doubled ("bye-bye", "so-so") is a word of its own
  const stutter = /^(\p{L}{1,3})(-\1)+(-?\p{L}*)$/u.exec(word)
  if (stutter) return stutter[1].length === 1 || stutter[3].length > 0
  if (word.endsWith('-')) return true // "th-", "pro-"
  // "pro problema": a few letters that begin the next word and aren't a word of their own
  if (!next || word.length < 2 || word.length > 3 || !/^\p{L}+$/u.test(word)) return false
  if (token.stop || token.comma || lists.short.has(word)) return false
  return (
    next.word.length > word.length && next.word.startsWith(word) && close(token, next, PREFIX_GAP)
  )
}

function isFilled(word, lists) {
  return lists.filled.some(([pattern]) => pattern.test(word))
}

// The filled pause at token i, if it is one. A plain "é" in Portuguese is mostly the verb:
// it counts only drawn out ("é…"), between commas, or followed by another ("é é" is one)
function filledOf(tokens, i) {
  const token = tokens[i]
  const lists = token.lists
  for (const [pattern, name] of lists.filled) if (pattern.test(token.word)) return name
  if (!lists.pt || token.word !== 'é') return null
  const next = tokens[i + 1]
  const before = tokens[i - 1]
  if (token.ellipsis) return 'é'
  if (token.comma && before?.comma && before.segment === token.segment) return 'é' // "vai, é, faz"
  if (next?.word === 'é' && !token.stop && close(token, next, REPEAT_GAP)) return 'é'
  return null
}

// The marker (one or two words) that begins at token i, if any: { text, size }
function markerAt(tokens, i) {
  for (const words of tokens[i].lists.markers) {
    if (i + words.length > tokens.length) continue
    let match = true
    for (let j = 0; j < words.length && match; j++) {
      const token = tokens[i + j]
      match = token.word === words[j] && (j === 0 || !tokens[i + j - 1].stop)
      if (j > 0 && tokens[i + j].segment !== tokens[i].segment) match = false
    }
    if (match) return { text: words.join(' '), size: words.length }
  }
  return null
}

// Where a marker is a filler: it trails off ("like…"), opens what they say ("So, …", "Tipo
// eu…"), sits between commas ("…, like, …"), or closes a sentence as a tag ("…, right?")
function markerHere(tokens, i, { text, size }) {
  if (text === 'né') return true
  const first = tokens[i]
  const last = tokens[i + size - 1]
  const before = tokens[i - 1]
  const after = tokens[i + size]
  const goesOn = !!after && after.segment === last.segment
  const commaBefore = !!before && before.comma && before.segment === first.segment
  if (last.ellipsis) return true
  if (first.first || before.stop || before.ellipsis) {
    return last.comma || (OPENERS.has(text) && !last.stop && goesOn)
  }
  if (commaBefore && last.comma) return true
  return TAGS.has(text) && commaBefore && (last.stop || !goesOn)
}

function endsSentence(text) {
  return /[\p{Sentence_Terminal}…]["'\p{Pf}\p{Pe}]*\s*$/u.test(text.trim())
}

function ranked(map) {
  return [...map.entries()]
    .map(([text, count]) => ({ text, count }))
    .sort((a, b) => b.count - a.count || (a.text < b.text ? -1 : 1)) // texts are keys: unique
    .slice(0, TOP)
}

function msOf(value) {
  return Number.isFinite(value) ? value : 0
}

// Intervals merged where they overlap or touch, by start; empty or backwards ones drop
function union(intervals) {
  const merged = []
  for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
    if (end <= start) continue
    const last = merged[merged.length - 1]
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  return merged
}

function total(intervals) {
  return intervals.reduce((sum, [start, end]) => sum + end - start, 0)
}

// The whole second nearest `at` that lies inside one of the speech intervals; `at`
// itself when no whole second fits, as in a piece shorter than a second
function snapToSpeech(at, speech) {
  let best = at
  let bestGap = Infinity
  for (const [start, end] of speech) {
    const from = Math.ceil(start / 1000) * 1000
    const to = Math.floor(end / 1000) * 1000
    if (from > to) continue
    const second = Math.min(to, Math.max(from, Math.round(at / 1000) * 1000))
    const gap = Math.abs(second - at)
    if (gap < bestGap) {
      best = second
      bestGap = gap
    }
  }
  return best
}

module.exports = { analyze, listsOf }
