// Message actions: replies, @mentions, stickers and reactions.
//
// A reply, the people a message mentions and the sticker it is ride in the message's `info`
// and are part of what its author signs (identity.signable.message with extras), so a copy of
// a signed message with another reply or other mentions doesn't check out. A reaction is a
// record of its own (`set-reaction`), signed by whoever reacted: one per person per emoji on a
// message, on or off, the newest wins. Everything a peer wrote is checked here by its shape and
// size first: another member may run a modified app, and a check that threw in `apply` would
// stop the room for everyone.
const b4a = require('b4a')
const { TEXT, COUNT } = require('./limits') // every limit's number, in one place

const MESSAGE_ID = /^\d{15}-[0-9a-f]{8}$/ // '<15-digit time>-<8 hex>', as Room#addMessage makes them
const KEY = /^[0-9a-f]{64}$/
const STICKER = /^[a-z0-9]+(?:-[a-z0-9]+)*$/ // a sticker's name in the app's pack ('lets-go')
const MAX_STICKER = TEXT.sticker.max
const MAX_MENTIONS = COUNT.mentionsPerMessage // people one message mentions
const MAX_MENTION = TEXT.mention.max // UTF-16 units of one '@name' in the text
const MAX_TEXT = TEXT.message.max // where a mention can end, at most
const MAX_QUOTE = 280 // characters of the replied-to message a reply's view carries
const MAX_REACTIONS = COUNT.reactionsPerMessage // different emoji one device puts on one message
const MAX_EMOJI = TEXT.emoji.max // UTF-16 units of one reaction: a flag, a keycap, a family of four
// One emoji, as a person picks it: pictographs, flags, keycaps, skin tones, the joiners
// between them and a subdivision flag's tags, and nothing else (no text, spaces or line
// breaks)
const EMOJI =
  /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|[‍️⃣#*0-9\u{e0020}-\u{e007f}])+$/u
const PICTURE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u
// Capy's own emoji, by name: the same ones as renderer/js/data/capy.js, and the
// only ones a `capy:<id>` reaction may name. The art is in every Capy; only the name travels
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
// A reaction is one emoji, or one of Capy's. A message's `:capy-…:` names need no check: they
// are text, a view draws the ones it knows and shows any other as typed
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

// Who a message mentions: [{ key (identity, hex), start, end }], where each '@name' is in its
// text, in order and apart. With the text (from the view), each must start with '@' in it;
// `apply` checks the shape only (a message's text may not be readable there)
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

// What a message from the view adds to its text: { reply, mentions, sticker, thread, also },
// each only when given. Throws on anything else; `files` says the message shares files, which a
// sticker can't. A thread reply names the first message of its thread (`thread`) and, so
// that an app from before threads shows it as a plain reply to it, answers a message of its
// own (`reply`, the thread's first one unless it answers another reply). `also` puts it in the
// room's chat too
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

// The extras a pipe message carries, as given (extrasOf checks them; a link's preview,
// is the account's to check, as it goes in the message's box)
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

// Whether a message's info, as a peer wrote it, keeps to the shape of a reply, its mentions,
// a sticker and a thread (or has none of them). Never throws: `apply` skips a message that doesn't
function isMessageInfo(info) {
  if (info === null || typeof info !== 'object' || Array.isArray(info)) return true
  try {
    extrasOf(info, null, { files: !!info.files || !!info.clip })
    return true
  } catch {
    return false
  }
}

// What a message signs beyond its id and text, the same for the one who signs and everyone
// who checks: { reply, mentions: [[key, start, end]], sticker }, or null when it has none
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

// Whether a message's kind has a text its author can edit: any but a video or a voice
// message, whose text is only the name of its kind, and a poll in the room
// (`info.poll`), whose question changed after people voted would change what they voted on, and
// a meeting's or a find-a-time card (`info.meeting`, `info.proposal`), which say what a record says
function isEditable(info) {
  return (
    info.clip !== true &&
    info.poll === undefined &&
    info.proposal === undefined &&
    info.meeting === undefined
  )
}

// A reaction record as a peer wrote it: on a message's id, one emoji, signed by an identity
function isReactionRecord(data) {
  return isMessageId(data.id) && isReactionEmoji(data.emoji) && data.key.byteLength === 32
}

// The reactions of a room's messages for the view: { [messageId]: [{ emoji, count, keys
// (identity keys as hex, the first to react first), mine }] }, each message's emoji in the order
// they were first put on it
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

// What a reply shows of the message it answers, from that message's view: who wrote it, the
// start of its text, and what kind it is
function quoteOf(view) {
  const quote = {
    id: view.id,
    from: view.from,
    mine: view.mine,
    verified: view.verified,
    text: view.text.length > MAX_QUOTE ? view.text.slice(0, MAX_QUOTE) + '…' : view.text
  }
  if (view.deleted) quote.deleted = true // it quotes as "Message deleted"
  if (view.locked) quote.locked = true // its key isn't here yet
  if (view.edited) quote.edited = true // what it says now, edited since it was sent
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
