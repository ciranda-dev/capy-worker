const b4a = require('b4a')
const { TEXT, COUNT } = require('./limits')

const MESSAGE_ID = /^\d{15}-[0-9a-f]{8}$/
const KEY = /^[0-9a-f]{64}$/
const STICKER = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const MAX_STICKER = TEXT.sticker.max
const MAX_MENTIONS = COUNT.mentionsPerMessage
const MAX_MENTION = TEXT.mention.max
const MAX_TEXT = TEXT.message.max
const MAX_QUOTE = 280
const MAX_REACTIONS = COUNT.reactionsPerMessage
const MAX_EMOJI = TEXT.emoji.max
const EMOJI =
  /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|[‍️⃣#*0-9\u{e0020}-\u{e007f}])+$/u
const PICTURE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u
const CAPY = new Set([
  'laugh',
  'laugh-cry',
  'love',
  'kiss',
  'wink',
  'smirk',
  'blush',
  'hot',
  'devil',
  'angry',
  'sad',
  'cry',
  'shock',
  'think',
  'facepalm',
  'shrug',
  'sleepy',
  'cool',
  'party',
  'clap',
  'thumbs-up',
  'thumbs-down',
  'ok',
  'pray',
  'hi',
  'bye',
  'coffee',
  'hot-spring',
  'mute',
  'brb',
  'eat',
  'read',
  'code',
  'music',
  'rain',
  'snow',
  'star',
  'question',
  'rocket',
  'clock',
  'medal',
  'money',
  'idea',
  'shh',
  'sigh',
  'phone',
  'camera',
  'sick',
  'focus',
  'cheer'
])
function isReactionEmoji(emoji) {
  return isEmoji(emoji) || isCapyEmoji(emoji)
}
function isCapyEmoji(emoji) {
  return typeof emoji === 'string' && emoji.startsWith('capy:') && CAPY.has(emoji.slice(5))
}

function isMessageId(id) {
  return typeof id === 'string' && MESSAGE_ID.test(id)
}

function isSticker(sticker) {
  return typeof sticker === 'string' && sticker.length <= MAX_STICKER && STICKER.test(sticker)
}

function isEmoji(emoji) {
  return (
    typeof emoji === 'string' &&
    emoji.length > 0 &&
    emoji.length <= MAX_EMOJI &&
    EMOJI.test(emoji) &&
    PICTURE.test(emoji)
  )
}

function mentionsOf(mentions, text = null) {
  if (!Array.isArray(mentions) || mentions.length === 0 || mentions.length > MAX_MENTIONS) {
    throw new Error(`mentions must be 1 to ${MAX_MENTIONS} people`)
  }
  const limit = text === null ? MAX_TEXT : text.length
  let after = 0
  return mentions.map((mention) => {
    const { key, start, end } = mention || {}
    if (typeof key !== 'string' || !KEY.test(key)) throw new Error('a mention needs a key')
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < after ||
      end <= start + 1 ||
      end > limit ||
      end - start > MAX_MENTION
    ) {
      throw new Error("a mention must be an '@name' in the text, in order")
    }
    if (text !== null && text[start] !== '@') throw new Error("a mention starts with '@'")
    after = end
    return { key, start, end }
  })
}

function extrasOf({ reply, mentions, sticker, thread, also } = {}, text, { files = false } = {}) {
  const extras = {}
  if (thread !== undefined) {
    if (!isMessageId(thread)) throw new Error('thread must be a message id')
    if (reply === undefined) reply = thread
  }
  if (reply !== undefined) {
    if (!isMessageId(reply)) throw new Error('reply must be a message id')
    extras.reply = reply
  }
  if (thread !== undefined) extras.thread = thread
  if (also !== undefined) {
    if (also !== true || thread === undefined) throw new Error('also needs a thread')
    extras.also = true
  }
  if (mentions !== undefined) extras.mentions = mentionsOf(mentions, text)
  if (sticker !== undefined) {
    if (!isSticker(sticker) || files) throw new Error('sticker must be the name of a sticker')
    extras.sticker = sticker
  }
  return extras
}

function extrasIn({ reply, mentions, sticker, thread, also, preview }) {
  const extras = {}
  if (preview !== undefined) extras.preview = preview
  if (reply !== undefined) extras.reply = reply
  if (thread !== undefined) extras.thread = thread
  if (also !== undefined) extras.also = also
  if (mentions !== undefined) extras.mentions = mentions
  if (sticker !== undefined) extras.sticker = sticker
  return extras
}

function isMessageInfo(info) {
  if (info === null || typeof info !== 'object' || Array.isArray(info)) return true
  try {
    extrasOf(info, null, { files: !!info.files || !!info.clip })
    return true
  } catch {
    return false
  }
}

function signedExtras(info) {
  if (info === null || typeof info !== 'object') return null
  const extras = {}
  if (info.reply !== undefined) extras.reply = info.reply
  if (info.mentions !== undefined) {
    const mentions = info.mentions
    extras.mentions = Array.isArray(mentions)
      ? mentions.map((m) => [m?.key ?? null, m?.start ?? null, m?.end ?? null])
      : mentions
  }
  if (info.sticker !== undefined) extras.sticker = info.sticker
  return Object.keys(extras).length > 0 ? extras : null
}

function isEditable(info) {
  return (
    info.clip !== true &&
    info.poll === undefined &&
    info.proposal === undefined &&
    info.meeting === undefined
  )
}

function isReactionRecord(data) {
  return isMessageId(data.id) && isReactionEmoji(data.emoji) && data.key.byteLength === 32
}

function reactionsView(records, me) {
  const byMessage = new Map()
  for (const record of records) {
    if (!record.on) continue
    let emojis = byMessage.get(record.id)
    if (!emojis) byMessage.set(record.id, (emojis = new Map()))
    let people = emojis.get(record.emoji)
    if (!people) emojis.set(record.emoji, (people = []))
    people.push({ key: b4a.toString(record.key, 'hex'), at: record.at })
  }
  const view = {}
  for (const [id, emojis] of byMessage) {
    const list = []
    for (const [emoji, people] of emojis) {
      people.sort((a, b) => a.at - b.at)
      const keys = people.map((person) => person.key)
      list.push({ emoji, count: keys.length, keys, mine: keys.includes(me), first: people[0].at })
    }
    list.sort((a, b) => a.first - b.first)
    view[id] = list.map(({ emoji, count, keys, mine }) => ({ emoji, count, keys, mine }))
  }
  return view
}

function quoteOf(view) {
  const quote = {
    id: view.id,
    from: view.from,
    mine: view.mine,
    verified: view.verified,
    text: view.text.length > MAX_QUOTE ? view.text.slice(0, MAX_QUOTE) + '…' : view.text
  }
  if (view.deleted) quote.deleted = true
  if (view.locked) quote.locked = true
  if (view.edited) quote.edited = true
  if (view.sticker) quote.sticker = view.sticker
  if (view.voice) quote.voice = true
  else if (view.clip) quote.clip = true
  if (view.files) quote.files = view.files.map(({ name, type }) => ({ name, type }))
  return quote
}

module.exports = {
  MAX_MENTIONS,
  MAX_REACTIONS,
  CAPY,
  isMessageId,
  isSticker,
  isEmoji,
  isCapyEmoji,
  isReactionEmoji,
  mentionsOf,
  extrasOf,
  extrasIn,
  isMessageInfo,
  isEditable,
  signedExtras,
  isReactionRecord,
  reactionsView,
  quoteOf
}
