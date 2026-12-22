const { cleanSpeech } = require('./minutes')
const { TEXT } = require('./limits')
const { MAX_VOICES } = require('./rules-calls')

const MAX_TEXT = TEXT.segment.max

function linesOf(pieces, baseMs) {
  const voices = new Map()
  const lines = []
  if (!Array.isArray(pieces)) throw new Error('The voices came back in a shape Capy does not know')
  for (const piece of pieces) {
    const text = cleanSpeech(piece?.text)
    const id = piece?.speakerId
    if (!text || !Number.isInteger(id) || id < 0) continue
    if (!voices.has(id)) {
      if (voices.size === MAX_VOICES) continue
      voices.set(id, voices.size + 1)
    }
    const startMs = baseMs + Math.max(0, Math.round(piece.startMs))
    const endMs = Math.max(startMs, baseMs + Math.round(piece.endMs))
    lines.push(...cut({ voice: voices.get(id), startMs, endMs, text }))
  }
  return lines.sort((a, b) => a.startMs - b.startMs)
}

function cut(line) {
  if (line.text.length <= MAX_TEXT) return [line]
  const words = line.text.split(' ')
  const pieces = []
  let text = ''
  for (const word of words) {
    if (text && text.length + 1 + word.length > MAX_TEXT) {
      pieces.push(text)
      text = ''
    }
    text = text ? text + ' ' + word : word.slice(0, MAX_TEXT)
  }
  if (text) pieces.push(text)
  const span = (line.endMs - line.startMs) / line.text.length
  let at = 0
  return pieces.map((piece) => {
    const startMs = line.startMs + Math.round(at * span)
    at += piece.length + 1
    return {
      ...line,
      startMs,
      endMs: Math.min(line.endMs, startMs + Math.round(piece.length * span)),
      text: piece
    }
  })
}

module.exports = { linesOf }
