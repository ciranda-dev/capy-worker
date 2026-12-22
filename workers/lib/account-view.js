const b4a = require('b4a')
const { filesView } = require('./files')
const { isEditable } = require('./actions')
const { COUNT, shownName } = require('./limits')
const { previewView } = require('./linkpreview')
const { inviteIn, inviteView, contactIn } = require('./invitecard')
const { contactKeyOf } = require('./trust')
const { codeRanges, inCode } = require('./code')
const { isDate, isMeetingId, meetingOf, studioOf } = require('./rules')
const { isAnchor, isRecording } = require('./comments')
const { isTimeZone } = require('./schedule')

const ANNOUNCED = ['scheduled', 'changed', 'cancelled']

function partsOf({ platform, code, nickname }) {
  return { platform, code, nickname }
}

function holds(live, id) {
  if (live.oldest !== null && live.oldest <= id) return false
  live.oldest = id
  return true
}

function askLocked(room, messages) {
  const locked = messages
    .filter((message) => message.locked)
    .map((message) => message.keyId || message.id)
  if (locked.length > 0) room.messageKeys.wantKeys(locked)
}

function toView(message, room, me) {
  const writer = message.info.from
  if (message.deleted) {
    const by = message.deleted.author || null
    return {
      id: message.id,
      text: '',
      at: Number(message.id.slice(0, 15)),
      from: by || writer,
      mine: by ? by === me : writer === b4a.toString(room.base.local.key, 'hex'),
      verified: by !== null,
      deleted: true,
      ...(typeof message.info.thread === 'string' && { thread: message.info.thread }),
      ...(isAnchor(message.info.comment) && { comment: message.info.comment.callId })
    }
  }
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
  if (typeof message.info.joined === 'string') {
    const joined = message.info.joined
    return {
      id: message.id,
      text: '',
      at: Number(message.id.slice(0, 15)),
      from: joined,
      mine: joined === me,
      verified: true,
      joined: true
    }
  }
  if (typeof message.info.banned === 'string') {
    const banned = message.info.banned
    return {
      id: message.id,
      text: '',
      at: Number(message.id.slice(0, 15)),
      from: banned,
      mine: banned === me,
      verified: true,
      removed: true
    }
  }
  if (typeof message.info.renamed === 'string') {
    const by = message.info.renamed
    return {
      id: message.id,
      text: '',
      at: Number(message.id.slice(0, 15)),
      from: by,
      mine: by === me,
      verified: true,
      renamed: shownName(message.info.name)
    }
  }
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
    at: Number(message.id.slice(0, 15)),
    from: author || writer,
    mine: author ? author === me : writer === b4a.toString(room.base.local.key, 'hex'),
    verified: author !== null
  }
  if (!message.proof) view.legacy = true
  if (message.box) view.sealed = true
  if (message.locked) view.locked = true
  if (message.refused) view.refused = message.refused
  if (message.info.clip) view.clip = true
  if (message.info.clip && message.info.kind === 'voice') view.voice = true
  if (view.voice && isAnchor(message.info.comment)) view.comment = message.info.comment.callId
  if (message.info.files) {
    view.files = filesView(message.info.files, { big: typeof message.info.big === 'string' })
  }
  if (view.files && isRecording(message.info.recording)) {
    view.recording = {
      callId: message.info.recording.callId,
      offsetMs: message.info.recording.offsetMs
    }
  }
  if (room.cleared.has(message.id)) view.removedHere = true
  if (message.info.meeting) view.meeting = meetingCardOf(message.info.meeting)
  if (message.poll) view.poll = message.poll
  if (message.info.proposal) view.proposal = proposalCardOf(message.info.proposal)
  const said = message.edited ? message.extras || {} : message.info
  if (message.edited) view.edited = message.edited
  if (message.info.reply) view.reply = message.info.reply
  if (said.sticker) view.sticker = said.sticker
  if (typeof message.info.thread === 'string') view.thread = message.info.thread
  if (view.thread && message.info.also === true) view.also = true
  const studio = studioOf(message.info.studio)
  if (studio) view.studio = studio
  if (said.mentions && author) {
    const code = codeRanges(view.text)
    view.mentions = said.mentions.filter((mention) => !inCode(code, mention.start, mention.end))
    const first = said === message.info ? view.mentions : message.info.mentions || []
    view.mentionsMe =
      view.mentions.some((mention) => mention.key === me) &&
      first.some((mention) => mention.key === me)
  }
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
  if (message.preview && !inviteIn(message.preview.url)) {
    view.preview = previewView(message.preview)
  }
  const invite = inviteIn(view.text)
  if (invite) view.invite = inviteView(invite, message.inviteCard)
  const link = !invite && contactIn(view.text)
  if (link) {
    view.contact = contactKeyOf(link)
    view.contactLink = link
  }
  return view
}

function viewMeetingOf(data) {
  const meeting = meetingOf(data)
  if (!isTimeZone(meeting.tz)) throw new Error('tz must be a time zone')
  return meeting
}

function proposalCardOf({ id } = {}) {
  return isMeetingId(id) ? { id } : null
}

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
