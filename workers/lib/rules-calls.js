const limits = require('./limits')
const { isCallId, isMs } = require('./rules-ids')

const { TEXT, COUNT } = limits

const MAX_SEGMENT_TEXT = TEXT.segment.max // characters a transcribed utterance can have
const MAX_LANG = TEXT.segmentLang.max
// What a person's transcript may hold, counted in apply so a modified app can't fill
// every member's view: a call runs MAX_CALL_MS at most, and someone speaking all of it says an
// utterance every 3 to 10 s, about 900 characters a minute (7,200 utterances and 330,000
// characters in 6 h); each cap is over twice that. And over all the room's calls, a person
// keeps MAX_PERSON_SEGMENTS (some 800 hours of talk at that pace) and MAX_PERSON_CHARS
const MAX_CALL_SEGMENTS = COUNT.callSegments // a person's utterances in one call
const MAX_CALL_CHARS = COUNT.callChars // and their characters
const MAX_PERSON_SEGMENTS = COUNT.personSegments // a person's utterances in all of a room's calls
const MAX_PERSON_CHARS = COUNT.personChars // and their characters
const MAX_READ_SEGMENTS = 200000 // utterances handed at once to the notes, Ask and the LLM
const MAX_MINUTES = TEXT.minutes.max // characters of minutes, as JSON
const MAX_MODEL = TEXT.model.max

// One utterance of yours from the view: { callId, startMs, endMs, text, lang }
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

// When someone's voice detector heard them in a call, a batch at a time: [[startMs,
// endMs], …] in ms since the call began, in order, none overlapping, each a moment. A batch
// holds MAX_TALK_INTERVALS at most, and a person's batches of one call MAX_TALK_BATCHES, so
// the room keeps a bounded number of bytes of anyone's talking, however modified their app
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

// The minutes of a call from the view: { callId, minutes (an object), model }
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

// In the call: the reactions Capy sends, and what the room's owner can do to someone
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
