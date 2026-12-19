const REPEAT_GAP = 1000
const PREFIX_GAP = 500
const PAUSE_MIN = 1000
const PAUSE_MAX = 3000
const TOP = 6
const SLOW_WPM = 110
const FAST_WPM = 160
const PACE_MIN_MS = 10000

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

const TAGS = new Set(['sabe', 'entendeu', 'tá', 'right', 'you know', 'sabes', 'vale'])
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

const DOUBLES = {
  en: ['no', 'yes', 'very', 'that', 'had', 'bye', 'so', 'really'],
  pt: ['não', 'sim', 'tá', 'é', 'já', 'muito', 'tchau', 'bem'],
  es: ['no', 'sí', 'muy', 'ya', 'adiós', 'bien']
}

const SHORT_WORDS = {
  en: 'an at be by do go he if in is it me my no of on or so to up us we am and are but can did for get had has her him his how its let may not now off old one our out own say see she the too two was way who why yes yet you all any few new any',
  pt: 'um uma de da do das dos em no na nos nas ao aos à às se me te lhe eu tu ele ela nós vós que com por pra pro para sem sob mas nem ou já não sim só lá cá aí ali bem mal tão era foi ser ter vai vou dá dar dei fez faz há são sou tem meu teu seu sua mais até nada isso esse essa este esta ano dia mês hoje',
  es: 'un una de del en el la lo los las al se me te le les yo tú él que con por para sin sus mis tus mas pero ni ya no sí muy más hay ser era fue soy son vas voy dar doy día año hoy'
}

const LANGS = ['en', 'pt', 'es']
const NO_SPACES =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u
let segmenter = null
const words = () => (segmenter ??= new Intl.Segmenter(undefined, { granularity: 'word' }))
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
  const hits = []
  const repeated = new Map()
  const phrases = new Map()
  const taken = new Map()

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

  for (let i = 1; i < tokens.length; i++) {
    const before = tokens[i - 1]
    const token = tokens[i]
    const lists = token.lists
    if (token.word !== before.word || !/\p{L}/u.test(token.word)) continue
    if (lists === null || before.lists === null) continue
    if (taken.has(i) && taken.get(i) === taken.get(i - 1)) continue
    if (before.stop || !close(before, token, REPEAT_GAP) || lists.doubles.has(token.word)) continue
    if (isFilled(token.word, lists)) continue
    repeated.set(token.word, (repeated.get(token.word) || 0) + 1)
  }

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    const next = tokens[i + 1]
    if (isPartWord(token, next)) result.partWords.push({ text: token.word, at: token.at })
  }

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

function codeOf(lang) {
  return String(lang || '')
    .toLowerCase()
    .split(/[-_]/)[0]
}

function languagesOf(ordered, lang) {
  const codes = ordered.map((segment) => codeOf(segment.lang) || codeOf(lang))
  const heard = new Set(codes.filter(Boolean))
  const only = heard.size === 1 ? [...heard][0] : ''
  return codes.map((code) => code || only)
}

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

function wordsIn(piece) {
  if (!NO_SPACES.test(piece)) return 1
  let count = 0
  for (const part of words().segment(piece)) if (part.isWordLike) count++
  return count
}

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
  return words.size > 1
}

function together(tokens, i, length) {
  for (let j = i + 1; j < i + length; j++) {
    if (tokens[j - 1].stop || !close(tokens[j - 1], tokens[j], REPEAT_GAP)) return false
  }
  return true
}

function isPartWord(token, next) {
  const { word, lists } = token
  if (lists === null) return false
  const stutter = /^(\p{L}{1,3})(-\1)+(-?\p{L}*)$/u.exec(word)
  if (stutter) return stutter[1].length === 1 || stutter[3].length > 0
  if (word.endsWith('-')) return true
  if (!next || word.length < 2 || word.length > 3 || !/^\p{L}+$/u.test(word)) return false
  if (token.stop || token.comma || lists.short.has(word)) return false
  return (
    next.word.length > word.length && next.word.startsWith(word) && close(token, next, PREFIX_GAP)
  )
}

function isFilled(word, lists) {
  return lists.filled.some(([pattern]) => pattern.test(word))
}

// A plain Portuguese 'é' is mostly the verb: filler only if drawn out or between commas
function filledOf(tokens, i) {
  const token = tokens[i]
  const lists = token.lists
  for (const [pattern, name] of lists.filled) if (pattern.test(token.word)) return name
  if (!lists.pt || token.word !== 'é') return null
  const next = tokens[i + 1]
  const before = tokens[i - 1]
  if (token.ellipsis) return 'é'
  if (token.comma && before?.comma && before.segment === token.segment) return 'é'
  if (next?.word === 'é' && !token.stop && close(token, next, REPEAT_GAP)) return 'é'
  return null
}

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
    .sort((a, b) => b.count - a.count || (a.text < b.text ? -1 : 1))
    .slice(0, TOP)
}

function msOf(value) {
  return Number.isFinite(value) ? value : 0
}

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
