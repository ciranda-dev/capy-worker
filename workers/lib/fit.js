// What keeps every request to the LLM inside its context (workers/qvac.js and the libs that build
// its prompts). Two layers, the same for every helper:
//
//   1. An honest guess of a text's size in tokens, before anything is asked. QVAC's SDK has no
//      documented call that counts a prompt's tokens, so the count is a guess, made on the safe
//      side per kind of character: a word of plain Latin letters is about one token per three
//      letters, but names, numbers (Qwen reads each digit as a token), punctuation, accents and
//      other scripts (Cyrillic, Arabic, CJK) take far more. The old guess (3.5 characters a
//      token for everything) let a call with names and numbers overflow ("Request uses 8759
//      context units… 8192").
//   2. The recovery when the guess is still short and the model refuses ("…context units…",
//      "…effective context…", "…ctx_size…"): a request made of items (lines, part minutes,
//      pieces) is asked again as two halves, each half again if it must be (`fitting`), or with
//      fewer of them (`trimming`, which keeps the ones that matter most); one built to a budget
//      is built again for a smaller context (`shrinking`). When nothing smaller is left, the
//      error is a sentence a person can read (TOO_LONG): nobody ever sees "context units".
//
// Pure: nothing here imports the QVAC SDK, so it runs under test with a model that is a function.

// What a person reads when a text can't be made to fit, whatever was asked. It is a key of the
// window's translations (renderer/js/i18n/*.js)
const TOO_LONG = 'This is too long for the model on this computer to read, even in parts.'
const SHRINK = 0.7 // what a smaller context keeps of the one before
const MIN_SHARE = 0.25 // the smallest share of the context a request is built again for
const SAFETY = 1.1 // on top of the guess

// Tokens a character costs, by kind (see the top of this file). Spaces mostly join the word
// after them; a plain ASCII letter is a third of a token
const COST = {
  letter: 0.3,
  space: 0.1,
  digit: 1,
  punct: 0.8,
  accented: 0.7, // Latin with diacritics: ã, é, ç, ł, ő
  alphabet: 0.75, // Greek, Cyrillic, Hebrew, Arabic, Armenian, Devanagari…
  wide: 1.5, // CJK, kana, hangul: a character or more each, often two bytes of a token
  other: 1.2 // emoji and everything else
}

function costOf(code) {
  if ((code >= 97 && code <= 122) || (code >= 65 && code <= 90)) return COST.letter
  if (code === 32 || code === 9 || code === 10 || code === 13) return COST.space
  if (code >= 48 && code <= 57) return COST.digit
  if (code < 128) return COST.punct
  if (code >= 0xc0 && code <= 0x24f) return COST.accented
  if (code >= 0x370 && code <= 0x1fff) return COST.alphabet
  if (code >= 0x2e80 && code <= 0xd7ff) return COST.wide
  if (code >= 0xf900 && code <= 0xffef) return COST.wide
  return COST.other
}

// A text's tokens, guessed on the safe side
function tokensOf(text) {
  const value = String(text ?? '')
  let sum = 0
  for (const char of value) sum += costOf(char.codePointAt(0))
  return Math.ceil(sum * SAFETY)
}

// Characters that surely fit in `tokens`, whatever they are: for budgets kept as characters
// (prompts.budgetChars). A token is at least 2.5 characters of English; a text in another script
// that is longer than this says is caught by the recovery
const CHARS_PER_TOKEN = 2.5
function charsFor(tokens) {
  return Math.max(0, Math.floor(tokens * CHARS_PER_TOKEN))
}

// Whether an error is the model saying the request doesn't fit its context (llama.cpp through
// QVAC: "Request uses N context units and leaves no room to generate within the effective
// context capacity…", "…raise ctxSize"), or one of these that already gave up
function isTooLong(err) {
  if (err?.tooLong === true) return true
  return /context units|effective context|ctx_?size|context (?:size|window|length)|too many tokens/i.test(
    String(err?.message ?? '')
  )
}

function tooLongError() {
  const err = new Error(TOO_LONG)
  err.tooLong = true
  return err
}

// The words an error gives a person: a too-long refusal is TOO_LONG, never the SDK's text
function messageOf(err) {
  if (isTooLong(err)) return TOO_LONG
  if (typeof err?.message === 'string') return err.message
  return typeof err === 'string' ? err : 'Something went wrong'
}

// A request made of items: ask(items) → a list of results. A refusal asks the first half and the
// second half (each again in halves if it must be), and their lists are joined in order. One item
// that still doesn't fit gives up with TOO_LONG
async function fitting(items, ask) {
  try {
    return await ask(items)
  } catch (err) {
    if (!isTooLong(err)) throw err
    if (items.length < 2) throw tooLongError()
    const middle = Math.ceil(items.length / 2)
    return [
      ...(await fitting(items.slice(0, middle), ask)),
      ...(await fitting(items.slice(middle), ask))
    ]
  }
}

// A request that reads a list as one (an answer from pieces, the latest lines, notes to group):
// ask(items) → its result. A refusal asks again with half of them, the ones `keep` says matter:
// 'first' (the list comes best first) or 'last' (the newest last). Down to one, then TOO_LONG
async function trimming(items, ask, { keep = 'first' } = {}) {
  let some = items
  for (;;) {
    try {
      return await ask(some)
    } catch (err) {
      if (!isTooLong(err)) throw err
      if (some.length < 2) throw tooLongError()
      const half = Math.ceil(some.length / 2)
      some = keep === 'last' ? some.slice(-half) : some.slice(0, half)
    }
  }
}

// A request whose prompt is built to fit a context (prepare, a check-in draft, a week's summary,
// a mind map): ask(ctxSize) builds it for that size and asks. A refusal builds it again for a
// smaller one, which leaves out the least of what it holds (each builder's own order), down to a
// quarter of the context, then TOO_LONG
async function shrinking(ask, { ctxSize }) {
  let size = ctxSize
  for (;;) {
    try {
      return await ask(size)
    } catch (err) {
      if (!isTooLong(err)) throw err
      size = Math.floor(size * SHRINK)
      if (size < ctxSize * MIN_SHARE) throw tooLongError()
    }
  }
}

// One request that can't be made smaller (a caption, a merge of what is left): its refusal is
// TOO_LONG too
async function once(ask) {
  try {
    return await ask()
  } catch (err) {
    if (isTooLong(err)) throw tooLongError()
    throw err
  }
}

module.exports = {
  TOO_LONG,
  CHARS_PER_TOKEN,
  tokensOf,
  charsFor,
  isTooLong,
  tooLongError,
  messageOf,
  fitting,
  trimming,
  shrinking,
  once
}
