// A limit on everything a person types or sends, and on every record a device signs,
// in one place. The worker checks what it signs with these numbers, every device's apply and
// presence check what peers wrote with them, and the window counts with them too: its
// renderer/js/limits.js is the same table (it can't require this file: the window is ES modules
// with no bundler), and the app's test/limits.js fails the day the two differ. A phone's app
// requires this file as it is.
//
// It's peer to peer, so nobody's power is taken away: the limits are wide (what real messengers
// allow, or more) and never get in the way of normal use; they stop a modified app from filling
// everyone's rooms, and every honest device enforces them on what it receives, never trusting
// the sender.
//
// How a text is counted. `count` is the unit apply counts it in, the same on every device and
// every runtime: 'units' (the default) are UTF-16 code units, what String#length says (a Latin or
// an Arabic letter is 1, most emoji 2, a family of four 11), and 'points' are code points (an
// emoji with a skin tone is 2). Neither depends on the Unicode tables a runtime ships, as a count
// of graphemes would (they change between versions, and every device must take or skip a record
// alike). What is stored is bounded by it too: a unit is at most 3 bytes of UTF-8, and every block
// of a room's log is at most BYTES.block. The window counts what is left in that same unit, so an
// emoji uses 2 of what is left, and it never cuts a text: it says how much is left near the limit,
// and how much is over, and the text stays as typed until the person shortens it.
//
// The numbers of a record that apps already out check in apply stay as they are: a larger one
// would make an app from before skip the longer records (a profile, a message) that a new app
// writes. A count that is new in 1.0.12 is far over what anyone writes by hand, so a record an
// honest app wrote before is never skipped by it.

const { RECORDS } = require('./limits-records')

// What a person types, by where they type it. max: the most, in `count`'s unit; min: the fewest
// (once trimmed); units: also at most this many UTF-16 units, for a text counted in points; line:
// one line (no control character, so no line break); lines: at most this many lines
const TEXT = {
  // Profile: the nickname as the onboarding and Settings take it, counted in code points as
  // every app has; a record's name is also at most 64 units (an older app allowed more)
  nickname: { min: 3, max: 24, count: 'points', units: 64, line: true },
  status: { max: 80 }, // a profile's status line
  contactName: { max: 64 }, // the name a contact's profile had, as the account keeps it
  // Rooms
  roomName: { min: 1, max: 64, line: true }, // at creation and on a rename
  // Messages: a message's text, a caption, a thread reply, code in it is text too
  message: { min: 1, max: 4096 },
  mention: { max: 80 }, // one '@name' in a message's text
  sticker: { max: 32 }, // a sticker's name in the app's pack
  emoji: { max: 32 }, // one reaction: a flag, a keycap, a family of four
  // A call's polls
  pollQuestion: { min: 1, max: 140, line: true },
  pollOption: { min: 1, max: 60, line: true },
  // A room's polls: a message, its question and options sealed in its box
  roomPollQuestion: { min: 1, max: 300, line: true },
  roomPollOption: { min: 1, max: 100, line: true },
  // Meetings
  meetingTitle: { min: 1, max: 120 },
  meetingDescription: { max: 2000 },
  agendaTitle: { min: 1, max: 120 },
  agendaNotes: { max: 500 },
  checkin: { max: 600, lines: 8 }, // each of Yesterday, Today and Blockers
  // Follow up
  taskTitle: { min: 1, max: 300, line: true },
  taskOwner: { max: 64, line: true },
  taskDue: { max: 60, line: true },
  decision: { max: 300, line: true },
  // A call's shared notes: a block is one line
  noteBlock: { max: 500, line: true },
  // The canvas: the text of a shape, a sticky or a text; a comment; a checklist item
  // of a card (its labels are the canvas's own list); the problem card; a board saved to the
  // room's library. The element as a whole is at most
  // BYTES.canvasElement, which is what apply checks
  canvasText: { max: 4000 },
  canvasComment: { max: 1000 },
  canvasItem: { max: 140 },
  canvasProblem: { max: 2000 }, // an interview's problem card
  boardName: { min: 1, max: 80, line: true },
  // A line sent to every breakout group, over presence
  breakoutLine: { min: 1, max: 200, line: true },
  // Search & ask: one box, its words searched and its question asked; and the filters of
  // the Decisions and Files panels, which never leave the window
  ask: { min: 1, max: 1000 },
  filter: { max: 100 },
  // Feedback and bug reports: each field the person types
  feedback: { max: 4000 },
  // What someone adds to a report to the room's owner and admins (reports.js)
  reportNote: { max: 500 },
  // The Join field: what the window reads an invite out of (a link, a pasted line). The
  // invite itself is at most INVITE z32 characters
  join: { max: 4096 },
  // Names of things: a file's name in a message or in a room's Files, a folder's, and a
  // device's (the account's devices; its entry's name and the name the person gives
  // it, '' taking that one off). A PDF presented in a call shows its name
  fileName: { min: 1, max: 200, line: true },
  deviceName: { min: 1, max: 40, line: true },
  deckName: { min: 1, max: 120 },
  // What a call's transcript and minutes hold (4): one utterance, its language, the minutes as
  // JSON and the model's name
  segment: { max: 2000 },
  segmentLang: { max: 8 },
  minutes: { max: 32 * 1024 },
  model: { max: 64 }
}

// How many of a thing go in one message, one record or one place
const COUNT = {
  filesPerMessage: 10, // photos, videos and files one message shares
  mentionsPerMessage: 20, // people one message mentions
  reactionsPerMessage: 20, // different emoji one device puts on one message
  agendaItems: 30, // items of a meeting's agenda
  pollOptionsMin: 2,
  pollOptionsMax: 6, // a poll's options
  pollVoters: 32, // people one poll counts
  checklistItems: 20, // items of one card's checklist on the canvas
  noteBlocks: 200, // lines a call's notes show
  noteRecords: 300, // and blocks it keeps, removed ones included
  noteOps: 50, // blocks in one save
  noteEdits: 5000, // changes one person makes to one call's notes
  canvasElements: 10000, // elements of one board
  canvasPerAuthor: 2000, // and of them one person's
  canvasOps: 200, // elements in one live message or one save
  savedBoards: 200, // boards one person keeps in a room's library
  savedBoardElements: 1000, // elements one saved board keeps
  decisionsPerCall: 100, // decisions one person marks in one call
  pollsPerCall: 60, // poll results one call keeps
  pollsPerWriter: 40, // and of them one person's devices write
  checkinsPerMeeting: 800, // occurrences of one meeting a person has a check-in for
  talkBatches: 4096, // batches of when one person talked, in one call
  talkIntervals: 64, // times in one batch
  callSegments: 20000, // utterances of one person in one call
  callChars: 1000000, // and their characters
  personSegments: 1000000, // utterances of one person in all of a room's calls
  personChars: 100 * 1000 * 1000, // and their characters
  roomFiles: 20000, // files and folders a room's Files keeps, removed ones included
  fileVersions: 100, // versions of one file
  folderDepth: 32, // folders inside folders
  uploadFiles: 5000, // files in one upload to a room's Files
  banWriters: 16, // devices one removal from a room names
  revocations: 64, // lineages one identity's removals revoke in one base (lineage.js)
  voicePieces: 600, // pieces of one voice message
  reportCopies: 128, // devices of the owner and admins one report is sealed to
  // A room's poll's options, a find-a-time proposal's times, the votes one person writes on
  // one ballot (changes included: its `n`), the people one ballot counts (and so its close lists),
  // and the versions of one call's minutes one person approves
  roomPollOptionsMin: 2,
  roomPollOptionsMax: 10,
  proposalSlotsMin: 2,
  proposalSlotsMax: 8,
  votesPerBallot: 100,
  ballotVoters: 4096,
  approvalVersions: 100,
  editsPerMessage: 10 // times its author edits one message
}

// Sizes in bytes (or pixels, or ms, as named)
const BYTES = {
  block: 2 * 1024 * 1024, // one block of a room's log: apply skips a bigger one
  photo: 32 * 1024, // a profile's or a room's photo, a WebP
  photoSide: 512, // px, on each side
  // One file of an ordinary message: 1.the 10 MB (25 MB from 1.0.10 to 1.0.14), the most the
  // team's machines carry for one file of a room. Over it a file is a big one. What older
  // apps sent, up to olderFile, every device still shows
  file: 10e6,
  olderFile: 100 * 1024 * 1024, // one file another app shared before 1.0.10, still shown
  // One big file, alone in its message, and one file of a room's Files. no
  // cap of its own (10 GB and 10 GiB until 1.0.14). Both go only over direct connections and
  // nothing downloads by itself, so the disk's free space is what holds them, checked where they
  // are sent, downloaded and saved (bigfiles.js fitsOn). This is only the most a size can be
  // counted exactly in a number (2^53 − 1 bytes, about 9 PB), as Hypercore counts a core's blocks
  // and bytes and the sealed box and the record keep them
  bigFile: Number.MAX_SAFE_INTEGER,
  clip: 10e6, // one video or voice message as recorded (25 MB from 1.0.10 to 1.0.14)
  voiceMs: 5 * 60 * 1000, // ms of one voice message
  voice: 8 * 1000 * 1000, // bytes of one voice message's pieces
  // One file of a room's Files as an app before 1.0.15 takes it: its apply skips a record
  // of a bigger file or version, which roomfiles.js counts apart so it decides every other record
  // as those apps do
  olderRoomFile: 10 * 1024 * 1024 * 1024,
  screenshot: 1024 * 1024, // a bug report's screenshot
  meeting: 64 * 1024, // characters of a meeting, a change of one occurrence or a call's agenda, as JSON
  canvasElement: 16 * 1024, // characters of one canvas element's data, as JSON
  proof: 4096, // a signature with its chain
  report: 4096, // what one report says, sealed
  // A PDF presented in a call, read on the presenter's own device (by the worker,
  // pdf.js; the size the desktop's Chromium viewer took before). Only the pictures of its pages
  // leave the device
  deckFile: 512 * 1024 * 1024
}

// How many of a kind one person (an identity) keeps in one room, counted in apply as the
// room's log goes, the same on every device: past it, that person's new ones are skipped
// everywhere. Each is a family of records whose ids the sender picks (a task's, a meeting's, a
// call's), which nothing else bounds, and which a list in the app reads in full (the room's
// tasks, its meetings, its calls). Far above anyone's real use, years of it; editing one already
// there never counts. A record from before 1.0.12 counts from the moment this app first reads it,
// since apply keeps its counts as it goes
const PER_PERSON = {
  writers: 256, // devices (Autobase writers) one identity has in a room, over all its joins
  anonymousWriters: 256, // writers that say no identity (old apps), in one room
  tasks: 20000, // tasks one person creates
  decisions: 20000, // decisions one person marks, in all calls
  meetings: 2000, // meetings one person schedules
  rsvps: 50000, // occurrences one person answers Going, Maybe or Can't
  checkins: 50000, // check-ins one person writes, in all meetings
  calls: 50000, // calls one person is in (attendance), and calls one person writes first a
  // call's minutes, recap, agenda or meeting for: each counted on its own
  talks: 2000000, // batches of when one person talked, in all calls: ~5,500 hours
  polls: 20000, // poll results one person's devices write, in all calls
  noteEdits: 1000000, // changes one person makes to calls' shared notes, in all calls
  canvas: 500000, // canvas elements one person adds, on all boards
  reports: 2000, // reports one person sends to the room's owner and admins
  // Polls one person posts in a room, ballots one person votes on (a poll or a proposal,
  // counted at their first vote on it), find-a-time proposals one person makes, ballots one person
  // closes first, and calls whose minutes one person approves
  roomPolls: 20000,
  ballots: 200000,
  proposals: 2000,
  closes: 20000,
  approvals: 50000,
  edits: 200000 // edits of their own messages one person makes, at most editsPerMessage each
}

// Of one meeting, the occurrences changed (moved, retitled, cancelled one by one), and of one
// video message, its pieces (a second each as recorded: ten hours of them)
const PER_MEETING = { changes: 10000 }
const PER_CLIP = { pieces: 36000 }

// An invite as the worker takes it: z32, at most this many characters (blind-pairing checks the rest)
const INVITE = 256

// The length of `text` in `count`'s unit ('units', the default, or 'points')
function lengthOf(text, count = 'units') {
  if (typeof text !== 'string') return 0
  if (count !== 'points') return text.length
  let points = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    // a high surrogate followed by a low one is one code point
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i++
    }
    points++
  }
  return points
}

// How much of `limit` (a TEXT entry) `text` uses: { left, over }, in the limit's unit. left is
// what may still be typed (0 at the limit), over how much is past it (0 when it fits). A text
// counted in points that also has a units cap is held to both: what is left is the smaller
function measure(text, limit) {
  const value = typeof text === 'string' ? text : ''
  let left = limit.max - lengthOf(value, limit.count)
  if (limit.units !== undefined) left = Math.min(left, limit.units - value.length)
  return { left: Math.max(0, left), over: Math.max(0, -left) }
}

const CONTROL = /[\u0000-\u001f\u007f]/
const LINE_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f]/

// Whether `text` keeps to `limit` as apply reads it: a string, at most max (and units) long, at
// least min long once trimmed, one line when it says so (no control character), at most `lines`
// lines when it says so (no control character but the line break)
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

// What can't be seen in a name but changes how it, and what is drawn beside it, reads: the C0 and
// C1 controls, and Unicode's bidirectional controls (the embeddings and overrides U+202A–U+202E,
// the isolates U+2066–U+2069, the marks U+200E, U+200F and U+061C). An override can make a name
// read as another one ("Ana" written backwards) or turn the #tag next to it around, so no name a
// device shows or signs keeps them. Nothing else of what people chose changes: joiners (U+200D,
// U+200C) and variation selectors stay, as emoji and many scripts need them
const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

// The C1 controls and the bidirectional marks and overrides alone: what a name this device signs
// loses without a word (a line break or a tab, which apply's one line refuses, is refused instead,
// as before: taking it out would join two words of what people chose)
const MARKS = /[\u0080-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

// A name as this device signs it (a room's): without the marks and overrides, trimmed
function unmarked(name) {
  return typeof name === 'string' ? name.replace(MARKS, '').trim() : name
}

const RUNS = /[\u0000-\u001f\u007f]+/g

// A name as every device shows it and a profile signs it: a run of controls (a tab, a line break)
// as a space, so two words stay two, and without the marks and overrides, trimmed
function cleanName(name) {
  return typeof name === 'string' ? name.replace(RUNS, ' ').replace(MARKS, '').trim() : ''
}

// A name as a list shows it: cleaned, or, for one of nothing but what cleanName takes out
// (only a modified app writes one), an ellipsis, so there is always something to see and click
function shownName(name) {
  return cleanName(name) || '…'
}

// Whether a name has anything cleanName takes out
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
