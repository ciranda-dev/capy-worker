const TOO_LONG = 'This is too long for the model on this computer to read, even in parts.'
const SHRINK = 0.7
const MIN_SHARE = 0.25
const SAFETY = 1.1

const COST = {
  letter: 0.3,
  space: 0.1,
  digit: 1,
  punct: 0.8,
  accented: 0.7,
  alphabet: 0.75,
  wide: 1.5,
  other: 1.2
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

function tokensOf(text) {
  const value = String(text ?? '')
  let sum = 0
  for (const char of value) sum += costOf(char.codePointAt(0))
  return Math.ceil(sum * SAFETY)
}

const CHARS_PER_TOKEN = 2.5
function charsFor(tokens) {
  return Math.max(0, Math.floor(tokens * CHARS_PER_TOKEN))
}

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

function messageOf(err) {
  if (isTooLong(err)) return TOO_LONG
  if (typeof err?.message === 'string') return err.message
  return typeof err === 'string' ? err : 'Something went wrong'
}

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
