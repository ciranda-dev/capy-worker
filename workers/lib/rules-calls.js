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
  MAX_TALK_INTERVALS,
  MAX_TALK_BATCHES,
  talkOf,
  minutesOf,
  REACTION_EMOJI,
  CALL_CONTROLS,
  isReactionEmoji,
  isCallControl
}
