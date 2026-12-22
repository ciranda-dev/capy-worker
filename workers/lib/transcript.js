const b4a = require('b4a')
const { TEXT, COUNT, fits, cleanName } = require('./limits')
const { isCallId, isMs } = require('./rules-ids')
const { MAX_VOICES } = require('./rules-calls')

const MAX_TERMS = COUNT.glossaryTerms
const MAX_PROMPT = 600
const ACCENTS = /\p{M}/gu
const JOINERS = /[^\p{L}\p{N}]/gu
const PLAIN = /^\p{Lu}?\p{Ll}*$/u
const EDGES = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/su

function lineEditOf({ callId, speaker, startMs, text }) {
  if (!isCallId(callId)) throw new Error('callId must be a call id')
  if (!b4a.isBuffer(speaker) || speaker.byteLength !== 32) throw new Error('speaker must be a key')
  if (!isMs(startMs)) throw new Error('startMs must be a time in the call')
  if (!fits(text, TEXT.lineEdit) || text !== text.trim()) {
    throw new Error(`text must be one line of 1 to ${TEXT.lineEdit.max} characters`)
  }
  return { callId, speaker, startMs, text }
}

function speakerNameOf({ callId, speaker, voice, name }) {
  if (!isCallId(callId)) throw new Error('callId must be a call id')
  if (!b4a.isBuffer(speaker) || speaker.byteLength !== 32) throw new Error('speaker must be a key')
  if (!Number.isInteger(voice) || voice < 1 || voice > MAX_VOICES) {
    throw new Error(`voice must be 1 to ${MAX_VOICES}`)
  }
  if (!fits(name, TEXT.speakerName) || name !== cleanName(name)) {
    throw new Error(`name must be a name of 1 to ${TEXT.speakerName.max} characters`)
  }
  return { callId, speaker, voice, name }
}

function glossaryTermOf({ term, deleted = false }) {
  if (!fits(term, TEXT.glossaryTerm) || term !== cleanName(term)) {
    throw new Error(`term must be a name or word of 1 to ${TEXT.glossaryTerm.max} characters`)
  }
  if (typeof deleted !== 'boolean') throw new Error('deleted must be true or false')
  return { term, deleted }
}

// the spoken line stays as it was signed; an edit or a name is laid over it when read
function transcriptOf(segments, edits, names) {
  const edited = new Map(
    edits.map((edit) => [placeOf(edit.callId, edit.speaker, edit.startMs), edit])
  )
  const named = new Map(names.map((one) => [placeOf(one.callId, one.speaker, one.voice), one]))
  return segments.map((segment) => {
    const edit = edited.get(placeOf(segment.callId, segment.key, segment.startMs))
    const changed = !!edit && edit.text !== segment.text
    const rename =
      segment.voice && segment.name
        ? named.get(placeOf(segment.callId, segment.key, segment.voice))
        : null
    if (!changed && !rename) return segment
    return {
      ...segment,
      ...(changed && { text: edit.text, original: segment.text, editedBy: edit.key }),
      ...(rename && { name: rename.name })
    }
  })
}

function placeOf(callId, key, n) {
  return callId + '/' + b4a.toString(key, 'hex') + '/' + n
}

function termsOf(terms) {
  const seen = new Set()
  const kept = []
  for (const term of Array.isArray(terms) ? terms : []) {
    if (!fits(term, TEXT.glossaryTerm)) continue
    const key = bare(term)
    if (key.length < 2 || seen.has(key)) continue
    seen.add(key)
    kept.push(term.trim())
    if (kept.length === MAX_TERMS) break
  }
  return kept
}

function promptOf(terms) {
  let prompt = ''
  for (const term of termsOf(terms)) {
    const next = prompt ? prompt + ', ' + term : term
    if (next.length > MAX_PROMPT) break
    prompt = next
  }
  return prompt && prompt + '.'
}

// Whisper can say its prompt back over silence
function echoes(text, prompt) {
  return !!prompt && bare(text) === bare(prompt)
}

// a name heard with other accents, spaces or case gets the room's spelling; plain words that
// only match by case or by joining ("It", "is a") stay
function spelled(text, terms) {
  const known = new Map(termsOf(terms).map((term) => [bare(term), term]))
  if (known.size === 0 || typeof text !== 'string') return text
  const words = text.split(' ').map((word) => EDGES.exec(word))
  const out = []
  for (let i = 0; i < words.length;) {
    let taken = 0
    for (let n = Math.min(3, words.length - i); n >= 1 && !taken; n--) {
      const run = words.slice(i, i + n)
      if (run.some((word, j) => !word[2] || (j > 0 && word[1]) || (j < n - 1 && word[3]))) continue
      const heard = run.map((word) => word[2]).join(' ')
      const term = known.get(bare(heard))
      if (!term || heard === term || caseOnly(heard, term)) continue
      const plain = run.every((word) => PLAIN.test(word[2]))
      if (n > 1 && plain && term.toLowerCase() === bare(term)) continue
      out.push(run[0][1] + term + run[n - 1][3])
      taken = n
    }
    if (!taken) {
      out.push(words[i][0])
      taken = 1
    }
    i += taken
  }
  return out.join(' ')
}

function caseOnly(heard, term) {
  return PLAIN.test(heard) && heard.toLowerCase() === term.toLowerCase()
}

function bare(text) {
  return text.normalize('NFD').replace(ACCENTS, '').replace(JOINERS, '').toLowerCase()
}

module.exports = {
  lineEditOf,
  speakerNameOf,
  glossaryTermOf,
  transcriptOf,
  termsOf,
  promptOf,
  echoes,
  spelled
}
