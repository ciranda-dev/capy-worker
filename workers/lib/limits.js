const { RECORDS } = require('./limits-records')

const TEXT = {
  nickname: { min: 3, max: 24, count: 'points', units: 64, line: true },
  voiceName: { min: 1, max: 24, count: 'points', units: 64, line: true },
  status: { max: 80 },
  contactName: { max: 64 },
  contactNote: { max: 500 },
  messageRequest: { min: 1, max: 1000 },
  roomName: { min: 1, max: 64, line: true },
  message: { min: 1, max: 4096 },
  mention: { max: 80 },
  sticker: { max: 32 },
  emoji: { max: 32 },
  pollQuestion: { min: 1, max: 140, line: true },
  pollOption: { min: 1, max: 60, line: true },
  roomPollQuestion: { min: 1, max: 300, line: true },
  roomPollOption: { min: 1, max: 100, line: true },
  meetingTitle: { min: 1, max: 120 },
  meetingDescription: { max: 2000 },
  agendaTitle: { min: 1, max: 120 },
  agendaNotes: { max: 500 },
  checkin: { max: 600, lines: 8 },
  taskTitle: { min: 1, max: 300, line: true },
  taskOwner: { max: 64, line: true },
  taskDue: { max: 60, line: true },
  decision: { max: 300, line: true },
  dissent: { max: 300, line: true },
  noteBlock: { max: 500, line: true },
  callComment: { min: 1, max: 2000, lines: 40 },
  question: { min: 1, max: 300, line: true },
  canvasText: { max: 4000 },
  canvasComment: { max: 1000 },
  canvasItem: { max: 140 },
  canvasProblem: { max: 2000 },
  boardName: { min: 1, max: 80, line: true },
  breakoutLine: { min: 1, max: 200, line: true },
  ask: { min: 1, max: 1000 },
  voiceText: { max: 8000 },
  filter: { max: 100 },
  feedback: { max: 4000 },
  reportNote: { max: 500 },
  join: { max: 4096 },
  fileName: { min: 1, max: 200, line: true },
  deviceName: { min: 1, max: 40, line: true },
  deckName: { min: 1, max: 120 },
  segment: { max: 2000 },
  segmentLang: { max: 8 },
  lineEdit: { min: 1, max: 2000, line: true },
  speakerName: { min: 1, max: 24, count: 'points', units: 64, line: true },
  glossaryTerm: { min: 1, max: 40, line: true },
  slide: { max: 2000 },
  minutes: { max: 32 * 1024 },
  model: { max: 64 }
}

const COUNT = {
  contactOffers: 50,
  roomInvites: 256,
  filesPerMessage: 10,
  mentionsPerMessage: 20,
  reactionsPerMessage: 20,
  agendaItems: 30,
  pollOptionsMin: 2,
  pollOptionsMax: 6,
  pollVoters: 32,
  checklistItems: 20,
  noteBlocks: 200,
  noteRecords: 300,
  noteOps: 50,
  noteEdits: 5000,
  canvasElements: 10000,
  canvasPerAuthor: 2000,
  canvasOps: 200,
  savedBoards: 200,
  savedBoardElements: 1000,
  decisionsPerCall: 100,
  commentsPerCall: 2000,
  commentsPerPersonPerCall: 200,
  questionsPerCall: 1000,
  questionsPerPersonPerCall: 100,
  pollsPerCall: 60,
  pollsPerWriter: 40,
  checkinsPerMeeting: 800,
  talkBatches: 4096,
  talkIntervals: 64,
  callSegments: 20000,
  callChars: 1000000,
  personSegments: 1000000,
  personChars: 100 * 1000 * 1000,
  slidesPerCall: 40,
  deckPages: 2000,
  roomFiles: 20000,
  fileVersions: 100,
  folderDepth: 32,
  uploadFiles: 5000,
  banWriters: 16,
  revocations: 64,
  voicePieces: 600,
  reportCopies: 128,
  roomPollOptionsMin: 2,
  roomPollOptionsMax: 10,
  proposalSlotsMin: 2,
  proposalSlotsMax: 8,
  votesPerBallot: 100,
  ballotVoters: 4096,
  approvalVersions: 100,
  editsPerMessage: 10,
  glossaryTerms: 300
}

const BYTES = {
  block: 2 * 1024 * 1024,
  photo: 32 * 1024,
  photoSide: 512,
  slide: 48 * 1024,
  slideSide: 960,
  file: 10e6,
  olderFile: 100 * 1024 * 1024,
  bigFile: Number.MAX_SAFE_INTEGER,
  clip: 10e6,
  voiceMs: 5 * 60 * 1000,
  voice: 8 * 1000 * 1000,
  olderRoomFile: 10 * 1024 * 1024 * 1024,
  screenshot: 1024 * 1024,
  meeting: 64 * 1024,
  canvasElement: 16 * 1024,
  proof: 4096,
  report: 4096,
  deckFile: 512 * 1024 * 1024
}

const PER_PERSON = {
  writers: 256,
  anonymousWriters: 256,
  tasks: 20000,
  decisions: 20000,
  comments: 50000,
  questions: 50000,
  slides: 50000,
  meetings: 2000,
  rsvps: 50000,
  checkins: 50000,
  calls: 50000,
  talks: 2000000,
  polls: 20000,
  noteEdits: 1000000,
  canvas: 500000,
  reports: 2000,
  roomPolls: 20000,
  ballots: 200000,
  proposals: 2000,
  closes: 20000,
  approvals: 50000,
  edits: 200000,
  lineEdits: 20000,
  speakerNames: 20000,
  glossary: 20000
}

const PER_MEETING = { changes: 10000 }
const PER_CLIP = { pieces: 36000 }

const INVITE = 256

function lengthOf(text, count = 'units') {
  if (typeof text !== 'string') return 0
  if (count !== 'points') return text.length
  let points = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i++
    }
    points++
  }
  return points
}

function measure(text, limit) {
  const value = typeof text === 'string' ? text : ''
  let left = limit.max - lengthOf(value, limit.count)
  if (limit.units !== undefined) left = Math.min(left, limit.units - value.length)
  return { left: Math.max(0, left), over: Math.max(0, -left) }
}

const CONTROL = /[\u0000-\u001f\u007f]/
const LINE_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f]/

function fits(text, limit) {
  if (typeof text !== 'string') return false
  if (measure(text, limit).over > 0) return false
  if (limit.min !== undefined && lengthOf(text.trim(), limit.count) < limit.min) return false
  if (limit.line && CONTROL.test(text)) return false
  if (limit.lines !== undefined) {
    if (LINE_CONTROL.test(text) || text.split('\n').length > limit.lines) return false
  }
  return true
}

const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

const MARKS = /[\u0080-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

function unmarked(name) {
  return typeof name === 'string' ? name.replace(MARKS, '').trim() : name
}

const RUNS = /[\u0000-\u001f\u007f]+/g

function cleanName(name) {
  return typeof name === 'string' ? name.replace(RUNS, ' ').replace(MARKS, '').trim() : ''
}

function shownName(name) {
  return cleanName(name) || '…'
}

function hasUnseen(name) {
  return typeof name === 'string' && name.replace(UNSEEN, '') !== name
}

module.exports = {
  TEXT,
  COUNT,
  BYTES,
  PER_PERSON,
  PER_MEETING,
  PER_CLIP,
  INVITE,
  RECORDS,
  UNSEEN,
  lengthOf,
  measure,
  fits,
  cleanName,
  unmarked,
  shownName,
  hasUnseen
}
