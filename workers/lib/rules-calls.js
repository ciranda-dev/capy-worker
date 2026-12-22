const b4a = require('b4a')
const limits = require('./limits')
const { isCallId, isMs } = require('./rules-ids')

const { TEXT, COUNT } = limits

const MAX_SEGMENT_TEXT = TEXT.segment.max
const MAX_LANG = TEXT.segmentLang.max
const MAX_CALL_SEGMENTS = COUNT.callSegments
const MAX_CALL_CHARS = COUNT.callChars
const MAX_PERSON_SEGMENTS = COUNT.personSegments
const MAX_PERSON_CHARS = COUNT.personChars
const MAX_READ_SEGMENTS = 200000
const MAX_VOICES = 8
const MAX_VOICE_NAME = TEXT.voiceName.max
const MAX_MINUTES = TEXT.minutes.max
const MAX_MODEL = TEXT.model.max

function segmentOf({ callId, startMs, endMs, text, lang = '' }) {
  if (!isCallId(callId)) throw new Error('callId must be a call id')
  if (!isMs(startMs) || !isMs(endMs) || endMs < startMs) {
    throw new Error('startMs and endMs must be times in the call, the end after the start')
  }
  if (typeof text !== 'string' || text.length > MAX_SEGMENT_TEXT) {
    throw new Error(`text must be up to ${MAX_SEGMENT_TEXT} characters`)
  }
  if (typeof lang !== 'string' || lang.length > MAX_LANG) {
    throw new Error(`lang must be up to ${MAX_LANG} characters`)
  }
  return { callId, startMs, endMs, text, lang }
}

function voiceOf({ voice, name = null }) {
  if (!Number.isInteger(voice) || voice < 1 || voice > MAX_VOICES) {
    throw new Error(`voice must be 1 to ${MAX_VOICES}`)
  }
  if (name !== null && (typeof name !== 'string' || name !== limits.cleanName(name))) {
    throw new Error('name must be a name on one line')
  }
  if (name !== null && (name === '' || [...name].length > MAX_VOICE_NAME)) {
    throw new Error(`name must be 1 to ${MAX_VOICE_NAME} characters`)
  }
  return { voice, name }
}

// a person's plain lines step aside where the voices their computer heard cover them
function heardOnce(segments) {
  const spans = new Map()
  for (const segment of segments) {
    if (!segment.voice) continue
    const id = segment.callId + '/' + b4a.toString(segment.key, 'hex')
    if (!spans.has(id)) spans.set(id, [])
    spans.get(id).push([segment.startMs, segment.endMs])
  }
  if (spans.size === 0) return segments
  const reach = new Map()
  for (const [id, list] of spans) {
    list.sort((a, b) => a[0] - b[0])
    let end = -1
    reach.set(id, {
      starts: list.map(([start]) => start),
      ends: list.map(([, e]) => (end = Math.max(end, e)))
    })
  }
  return segments.filter((segment) => {
    if (segment.voice) return true
    const voices = reach.get(segment.callId + '/' + b4a.toString(segment.key, 'hex'))
    if (!voices) return true
    const end = Math.max(segment.endMs, segment.startMs + 1)
    let lo = 0
    let hi = voices.starts.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (voices.starts[mid] < end) lo = mid + 1
      else hi = mid
    }
    return lo === 0 || voices.ends[lo - 1] <= segment.startMs
  })
}

const MAX_TALK_INTERVALS = COUNT.talkIntervals
const MAX_TALK_BATCHES = COUNT.talkBatches
function talkOf({ callId, intervals }) {
  if (!isCallId(callId)) throw new Error('callId must be a call id')
  if (
    !Array.isArray(intervals) ||
    intervals.length === 0 ||
    intervals.length > MAX_TALK_INTERVALS
  ) {
    throw new Error(`intervals must be 1 to ${MAX_TALK_INTERVALS} times`)
  }
  let last = 0
  for (const interval of intervals) {
    if (!Array.isArray(interval) || interval.length !== 2) {
      throw new Error('an interval is [start, end]')
    }
    const [start, end] = interval
    if (!isMs(start) || !isMs(end) || end <= start || start < last) {
      throw new Error('intervals must be times in the call, in order, none overlapping')
    }
    last = end
  }
  return { callId, intervals: intervals.map(([start, end]) => [start, end]) }
}

function minutesOf({ callId, minutes, model = '' }) {
  if (!isCallId(callId)) throw new Error('callId must be a call id')
  if (minutes === null || typeof minutes !== 'object' || Array.isArray(minutes)) {
    throw new Error('minutes must be an object')
  }
  if (JSON.stringify(minutes).length > MAX_MINUTES) {
    throw new Error(`minutes must be up to ${MAX_MINUTES} characters as JSON`)
  }
  if (typeof model !== 'string' || model.length > MAX_MODEL) {
    throw new Error(`model must be up to ${MAX_MODEL} characters`)
  }
  return { callId, minutes, model }
}

const REACTION_EMOJI = ['👍', '👏', '😂', '❤️', '🎉', '😮', '🤔', '🙌', '💯', '🔥']
const CALL_CONTROLS = ['mute', 'lower', 'remove']

function isReactionEmoji(emoji) {
  return REACTION_EMOJI.includes(emoji)
}

function isCallControl(action) {
  return CALL_CONTROLS.includes(action)
}

module.exports = {
  MAX_SEGMENT_TEXT,
  MAX_LANG,
  MAX_CALL_SEGMENTS,
  MAX_CALL_CHARS,
  MAX_PERSON_SEGMENTS,
  MAX_PERSON_CHARS,
  MAX_READ_SEGMENTS,
  MAX_MINUTES,
  MAX_MODEL,
  segmentOf,
  MAX_VOICES,
  voiceOf,
  heardOnce,
  MAX_TALK_INTERVALS,
  MAX_TALK_BATCHES,
  talkOf,
  minutesOf,
  REACTION_EMOJI,
  CALL_CONTROLS,
  isReactionEmoji,
  isCallControl
}
