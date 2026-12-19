const b4a = require('b4a')
const { filesView } = require('./files')
const { isEditable } = require('./actions')
const { COUNT, shownName } = require('./limits')
const { previewView } = require('./linkpreview')
const { inviteIn, inviteView } = require('./invitecard')
const { codeRanges, inCode } = require('./code')
const { isDate, isMeetingId, meetingOf } = require('./rules')
const { isTimeZone } = require('./schedule')

const ANNOUNCED = ['scheduled', 'changed', 'cancelled'] // what a meeting's message in the room says

// A device's label as a window that translates puts it together: { platform, code,
// nickname }, of account.devices._labelOf's
function partsOf({ platform, code, nickname }) {
  return { platform, code, nickname }
}

// The view holds messages from `id` on (their reactions go to it). Says whether that's
// further back than before
function holds(live, id) {
  if (live.oldest !== null && live.oldest <= id) return false
  live.oldest = id
  return true
}

// The sealed messages the view would show that can't be read here yet: their keys are asked
// for
function askLocked(room, messages) {
  // An edited one waits for its edit's key (room.messages._editedReadable)
  const locked = messages
    .filter((message) => message.locked)
    .map((message) => message.keyId || message.id)
  if (locked.length > 0) room.messageKeys.wantKeys(locked)
}

// A message for the view. `from` is the identity that signed it; a message without a
// proof was written before 1.6 and is known only by its device's writer key. A deleted one
// says only who wrote it and when; a sealed one says so (`sealed`: a delete shreds it),
// and one whose key isn't here yet is `locked`
function toView(message, room, me) {
  const writer = message.info.from
  if (message.deleted) {
    const by = message.deleted.author || null
    return {
      id: message.id,
      text: '',
      at: Number(message.id.slice(0, 15)), // as any message's
      from: by || writer,
      mine: by ? by === me : writer === b4a.toString(room.base.local.key, 'hex'),
      verified: by !== null,
      deleted: true,
      ...(typeof message.info.thread === 'string' && { thread: message.info.thread })
    }
  }
  // Someone left the room: a line only apply writes, naming them
  if (typeof message.info.left === 'string') {
    const left = message.info.left
    const at = Number(message.id.slice(0, 15))
    return {
      id: message.id,
      text: '',
      at,
      from: left,
      mine: left === me,
      verified: true,
      left: true
    }
  }
  // The room renamed: a line only apply writes, naming who renamed it, and to what
  if (typeof message.info.renamed === 'string') {
    const by = message.info.renamed
    return {
      id: message.id,
      text: '',
      at: Number(message.id.slice(0, 15)),
      from: by,
      mine: by === me,
      verified: true,
      renamed: shownName(message.info.name) // as the room's name shows
    }
  }
  // The room's picture changed: a line only apply writes, naming who changed it, and
  // whether they took it off ('removed') or set one ('set')
  if (typeof message.info.pictured === 'string') {
    const by = message.info.pictured
    return {
      id: message.id,
      text: '',
      at: Number(message.id.slice(0, 15)),
      from: by,
      mine: by === me,
      verified: true,
      pictured: message.info.removed === true ? 'removed' : 'set'
    }
  }
  // Ask to join turned on or off for the room's calls: a line only apply writes, naming
  // who did it, and which way ('on' or 'off')
  if (typeof message.info.asking === 'string') {
    const by = message.info.asking
    return {
      id: message.id,
      text: '',
      at: Number(message.id.slice(0, 15)),
      from: by,
      mine: by === me,
      verified: true,
      asking: message.info.on === true ? 'on' : 'off'
    }
  }
  // The recording rule changed: who changed it, and to what
  if (typeof message.info.ruled === 'string') {
    const by = message.info.ruled
    return {
      id: message.id,
      text: '',
      at: Number(message.id.slice(0, 15)),
      from: by,
      mine: by === me,
      verified: true,
      recordingRule: message.info.who
    }
  }
  const author = message.proof ? room.messages.verifyMessage(message) : null
  const view = {
    id: message.id,
    text: message.text,
    at: Number(message.id.slice(0, 15)), // the time its id is sorted by, not what info says
    from: author || writer,
    mine: author ? author === me : writer === b4a.toString(room.base.local.key, 'hex'),
    verified: author !== null
  }
  if (!message.proof) view.legacy = true
  if (message.box) view.sealed = true
  if (message.locked) view.locked = true
  // A sealed message longer than a message can be (room.messages._readable), which Capy didn't take
  // in
  if (message.refused) view.refused = message.refused
  if (message.info.clip) view.clip = true // a video message: its id is the clip's
  if (message.info.clip && message.info.kind === 'voice') view.voice = true
  if (message.info.files) {
    // 7.2; a big file says so, and has no preview
    view.files = filesView(message.info.files, { big: typeof message.info.big === 'string' })
  }
  if (room.cleared.has(message.id)) view.removedHere = true // its files freed up here
  if (message.info.meeting) view.meeting = meetingCardOf(message.info.meeting)
  // A poll's question and options (room.messages._readable, from its box), and a find-a-time card
  if (message.poll) view.poll = message.poll
  if (message.info.proposal) view.proposal = proposalCardOf(message.info.proposal)
  // An edited one says so (when, which edit), and shows the sticker and the mentions its
  // edit says, not its first text's
  const said = message.edited ? message.extras || {} : message.info
  if (message.edited) view.edited = message.edited
  // What it replies to, the sticker it is, and who it mentions, lit only when its
  // author is known (a copy with other mentions doesn't check out)
  if (message.info.reply) view.reply = message.info.reply
  if (said.sticker) view.sticker = said.sticker
  // A reply in a thread (its first message's id), and whether it is in the room's chat too
  if (typeof message.info.thread === 'string') view.thread = message.info.thread
  if (view.thread && message.info.also === true) view.also = true
  if (said.mentions && author) {
    // An '@name' in code mentions nobody: it isn't lit and notifies no one
    const code = codeRanges(view.text)
    view.mentions = said.mentions.filter((mention) => !inCode(code, mention.start, mention.end))
    // And a mention an edit added notifies nobody: only one its first text made too
    const first = said === message.info ? view.mentions : message.info.mentions || []
    view.mentionsMe =
      view.mentions.some((mention) => mention.key === me) &&
      first.some((mention) => mention.key === me)
  }
  // Whether its author may edit it here (Room#editMessage says why not): theirs, signed,
  // read here, with a text, and edited fewer than COUNT.editsPerMessage times
  if (
    view.mine &&
    author !== null &&
    message.sealed === true &&
    !message.refused &&
    isEditable(message.info) &&
    (message.edited ? message.edited.n : 0) < COUNT.editsPerMessage
  ) {
    view.editable = true
  }
  // A link's card, from the message's box only (room.messages._readable checked it, and leaves
  // it out in a secure room). The web link to join gets its room's card instead
  if (message.preview && !inviteIn(message.preview.url)) {
    view.preview = previewView(message.preview)
  }
  const invite = inviteIn(view.text)
  if (invite) view.invite = inviteView(invite, message.inviteCard)
  return view
}

// A meeting from the view: as rules.meetingOf reads one, in a zone this runtime knows
function viewMeetingOf(data) {
  const meeting = meetingOf(data)
  if (!isTimeZone(meeting.tz)) throw new Error('tz must be a time zone')
  return meeting
}

// What a find-a-time message shows: { id } of its proposal, whose card comes from the
// proposal's own signed record (getProposals), or null
function proposalCardOf({ id } = {}) {
  return isMeetingId(id) ? { id } : null
}

// What a meeting's message shows: { id, action, occurrence }. Info isn't signed, so it's
// read with care; the card itself comes from the meeting's signed records
function meetingCardOf({ id, action, occurrence = null }) {
  if (!isMeetingId(id)) return null
  return {
    id,
    action: ANNOUNCED.includes(action) ? action : 'scheduled',
    occurrence: isDate(occurrence) ? occurrence : null
  }
}

module.exports = {
  toView,
  proposalCardOf,
  meetingCardOf,
  ANNOUNCED,
  holds,
  askLocked,
  viewMeetingOf,
  partsOf
}
