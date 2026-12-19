const b4a = require('b4a')
const { MAX_AT } = require('./tasks')
const {
  MAX_TEXT,
  MAX_NAME,
  isCallId,
  segmentOf,
  talkOf,
  isCheckinText,
  minutesOf,
  canvasOpsOf,
  noteBlockOf,
  isClipId
} = require('./rules')
const { isBlob } = require('./files')
const { recapDataOf } = require('./recap')
const { pollResultOk } = require('./poll')
const { photoOf } = require('./trust')
const { TEXT, COUNT, BYTES, cleanName } = require('./limits') // every limit's number, in one place

// What a room's `apply` checks before a record counts, beyond what each route did
// already. Any member may run a modified app and write any block; apply runs the same on every
// peer and must never throw, so each record is checked for shape and size first, then its
// signature. Signatures are over fields joined by newlines (identity.js `signable`), so a
// field that isn't the last one may hold no newline: otherwise one signed record could be
// cut at another place into a second one that verifies too (a message "Do NOT\ntransfer"
// becoming "transfer", signed by its author)
const MAX_OP = BYTES.block // bytes of one block: a message with ten photo previews is ~1 MB
const MAX_NICK = TEXT.nickname.units // characters of a profile's name (24 code points, trust.js)
const MAX_STATUS = TEXT.status.max
const MAX_UNTIL = 64 // a receipt's message id
const MAX_CALL = 7 * 24 * 60 * 60 * 1000 // ms of a call's attendance
const MAX_FRAGMENT = 999999 // a clip's pieces (fragmentId pads them to 6 digits)
const MAX_PROOF = BYTES.proof // bytes of a signature with its chain (a delete's)
const MESSAGE_ID = /^\d{15}-[0-9a-f]{8}$/ // '<15-digit ms>-<8 hex>', as Room.addMessage makes it
const MIN_BOX = 12 + 16 // bytes of a sealed box with nothing in it: its iv and its tag (shred.js)
const CONTROL = /[\u0000-\u001f\u007f]/

function isLine(value, min, max) {
  return (
    typeof value === 'string' && value.length >= min && value.length <= max && !CONTROL.test(value)
  )
}

// A room's name, at creation and on a rename: one line, of at most MAX_NAME characters
function isRoomName(name) {
  return isLine(name, 1, MAX_NAME)
}

function isAt(at) {
  return Number.isSafeInteger(at) && at >= 0 && at <= MAX_AT
}

function isKey(key) {
  return b4a.isBuffer(key) && key.byteLength === 32
}

function isProof(proof) {
  return b4a.isBuffer(proof) && proof.byteLength > 0 && proof.byteLength <= MAX_PROOF
}

function isMessageId(id) {
  return typeof id === 'string' && MESSAGE_ID.test(id)
}

function passes(check, value) {
  try {
    check(value)
    return true
  } catch {
    return false
  }
}

const record = {
  room: ({ id, name, invite }) =>
    typeof id === 'string' && id.length <= 64 && isRoomName(name) && invite.length <= 512,
  writer: ({ key }) => isKey(key),
  // A sealed one has its box, at most a block; `deleted` is apply's to set, never a writer's
  message: ({ id, text, info, box, deleted }) =>
    isMessageId(id) &&
    typeof text === 'string' &&
    text.length <= MAX_TEXT &&
    info !== null &&
    typeof info === 'object' &&
    !Array.isArray(info) &&
    (box === null || box.byteLength <= MAX_OP) &&
    deleted === null,
  // A delete: of a message id, by an identity, at a time in bounds, its proof a proof's size
  deletion: ({ id, key, at, proof }) =>
    isMessageId(id) && isKey(key) && isAt(at) && proof.byteLength <= MAX_PROOF,
  // An edit: of a message id, by an identity, its number 1 to COUNT.editsPerMessage, at a
  // time in bounds, a box a sealed text could be (an iv and a tag at least, a block at most), and
  // its copies' place in a keys core or none (-1)
  edit: ({ id, key, n, at, box, wrapped, proof }) =>
    isMessageId(id) &&
    isKey(key) &&
    Number.isSafeInteger(n) &&
    n >= 1 &&
    n <= COUNT.editsPerMessage &&
    isAt(at) &&
    box.byteLength >= MIN_BOX &&
    box.byteLength <= MAX_OP &&
    Number.isSafeInteger(wrapped) &&
    wrapped >= -1 &&
    isProof(proof),
  profile: ({ key, name, status, at }) =>
    isKey(key) &&
    isLine(name, 1, MAX_NICK) &&
    typeof status === 'string' &&
    status.length <= MAX_STATUS &&
    isAt(at),
  receipt: ({ key, until, at }) => isKey(key) && isLine(until, 0, MAX_UNTIL) && isAt(at),
  // "this device has your messages up to here", never a read one, and never when: it
  // names a message and nothing else. `at` stays in the schema (append-only) and is always 0,
  // so a modified app can't write a time there
  delivered: ({ key, until, at }) => isKey(key) && isMessageId(until) && at === 0,
  // The status this identity picked, and when it ends (0 for no end)
  status: ({ key, status, until, at }) =>
    isKey(key) && isLine(status, 1, 16) && Number.isSafeInteger(until) && until >= 0 && isAt(at),
  pin: ({ id, key, at }) => isMessageId(id) && isKey(key) && isAt(at),
  // A clip's piece is named after its clip and its place, so it can't take another's
  video: ({ id, blob, info }) => {
    if (!info || typeof info !== 'object' || !isClipId(info.clip)) return false
    const { fragIdx } = info
    if (!Number.isInteger(fragIdx) || fragIdx < 0 || fragIdx > MAX_FRAGMENT) return false
    if (id !== fragmentId(info.clip, fragIdx)) return false
    return info.end === true || isBlob(blob)
  },
  segment: (data) =>
    isKey(data.key) && isLine(data.lang, 0, TEXT.segmentLang.max) && passes(segmentOf, data),
  // The batch is named after its first moment, so one can't be cut and signed again elsewhere
  talk: (data) => isKey(data.key) && passes(talkOf, data) && data.startMs === data.intervals[0][0],
  // A daily check-in: three answers as the app writes them, and a time in bounds
  checkin: ({ key, at, yesterday, today, blockers }) =>
    isKey(key) &&
    isAt(at) &&
    isCheckinText(yesterday) &&
    isCheckinText(today) &&
    isCheckinText(blockers),
  attendance: ({ callId, key, joinedMs, leftMs }) =>
    isCallId(callId) && isKey(key) && isMs(joinedMs) && isMs(leftMs) && joinedMs <= leftMs,
  minutes: (data) =>
    isKey(data.key) &&
    isLine(data.model, 0, TEXT.model.max) &&
    isAt(data.at) &&
    passes(minutesOf, data),
  canvas: (data) =>
    isCallId(data.boardId) && isKey(data.key) && isAt(data.at) && passes(canvasOpsOf, [data]),
  // A block of a call's shared notes: in the shape rules.noteBlockOf reads, with its task
  // one of this call's
  note: (data) =>
    isCallId(data.callId) &&
    isKey(data.key) &&
    isAt(data.at) &&
    isAt(data.base) &&
    passes(noteBlockOf, data) &&
    (data.task === '' || data.task.startsWith(data.callId + '.')),
  // The recap of a call that ended: the facts in the shape recap.recapDataOf reads
  recap: (data) =>
    isCallId(data.callId) && isKey(data.key) && isAt(data.at) && passes(recapDataOf, data.data),
  // The result of a poll, in the shape polls.pollResultOk reads
  poll: (data) => isCallId(data.callId) && isKey(data.key) && isAt(data.at) && pollResultOk(data),
  meeting: ({ key, at }) => isKey(key) && isAt(at),
  // One account on many devices: a device of the account, a room writer saying which
  // device it is, and a device removed
  device: ({ key, name, platform, origin, at, seen }) =>
    isKey(key) &&
    isLine(name, TEXT.deviceName.min, TEXT.deviceName.max) &&
    isLine(platform, 0, 16) &&
    ORIGINS.includes(origin) &&
    isAt(at) &&
    isAt(seen),
  claim: ({ key, identity, device, since }) =>
    isKey(key) && isKey(identity) && isKey(device) && isAt(since),
  removal: ({ device, key, at }) => isKey(device) && isKey(key) && isAt(at),
  // What a device of the account is (a lineage the words device made for it, or
  // that it keeps the words, and which device added it), a lineage revoked, a PIN reset
  deviceKey: ({ writer, key, lineage, words, by, at, proof }) =>
    isKey(writer) &&
    isKey(key) &&
    (lineage === null || lineage === undefined || isProof(lineage)) &&
    typeof words === 'boolean' &&
    (by === null || by === undefined || isKey(by)) &&
    isAt(at) &&
    isProof(proof),
  revocation: ({ key, device, lineage, at, proof }) =>
    isKey(key) && isKey(device) && isProof(lineage) && isAt(at) && isProof(proof),
  pinReset: ({ nonce, device, key, at, proof }) =>
    isKey(nonce) && isKey(device) && isKey(key) && isAt(at) && isProof(proof),
  // The name a device of the account was given, as every device shows it (one line, at
  // most TEXT.deviceName, nothing limits.cleanName would take out), or '' to take it off
  deviceName: ({ device, key, name, at, proof }) =>
    isKey(device) &&
    isKey(key) &&
    isLine(name, 0, TEXT.deviceName.max) &&
    name === cleanName(name) &&
    isAt(at) &&
    isProof(proof),
  // A device's prekey in a room: its writer, its identity, the X25519 key, its keys core
  prekey: ({ writer, key, prekey, core, at, proof }) =>
    isKey(writer) &&
    isKey(key) &&
    isKey(prekey) &&
    isKey(core) &&
    isAt(at) &&
    proof.byteLength <= MAX_PROOF,
  // A role: named by an identity for another one (never itself), one of the roles, at a
  // time in bounds
  role: ({ key, target, role, at }) =>
    isKey(key) && isKey(target) && !b4a.equals(key, target) && ROLES.includes(role) && isAt(at),
  // A mute: by an identity of another one (never itself), at a time in bounds
  mute: ({ key, target, at }) =>
    isKey(key) && isKey(target) && !b4a.equals(key, target) && isAt(at),
  // Every message of someone muted deleted: by an identity of another one (never
  // itself), up to a cut-off and at a time in bounds
  purge: ({ key, target, upTo, at, proof }) =>
    isKey(key) &&
    isKey(target) &&
    !b4a.equals(key, target) &&
    isAt(upTo) &&
    isAt(at) &&
    isProof(proof),
  // Someone leaving a room, and the room their account's list forgets
  departure: ({ key, at, proof }) => isKey(key) && isAt(at) && proof.byteLength <= MAX_PROOF,
  forgottenRoom: ({ id, at }) => typeof id === 'string' && id.length <= 64 && isAt(at),
  // A room renamed: by an identity, to a name as a room's at creation, at a time in bounds
  rename: ({ key, name, at, proof }) =>
    isKey(key) && isRoomName(name) && isAt(at) && proof.byteLength <= MAX_PROOF,
  // A room's picture: by an identity, a WebP a profile's photo could be (trust.photoOf)
  // or none to take it off, at a time in bounds
  roomPhoto: ({ key, photo, at, proof }) =>
    isKey(key) &&
    (photo === null || photoOf(photo) !== null) &&
    isAt(at) &&
    proof.byteLength <= MAX_PROOF,
  // A call's board locked or unlocked: by an identity, at a time in bounds
  canvasLock: ({ boardId, locked, key, at, proof }) =>
    isCallId(boardId) && typeof locked === 'boolean' && isKey(key) && isAt(at) && isProof(proof),
  // Ask to join turned on or off for the room's calls: by an identity, at a time in bounds
  askToJoin: ({ key, on, at, proof }) =>
    isKey(key) && typeof on === 'boolean' && isAt(at) && isProof(proof),
  // Who may record the room's calls: by an identity, at a time in bounds
  recordingRule: ({ key, who, at, proof }) =>
    isKey(key) && RECORDING_RULES.includes(who) && isAt(at) && isProof(proof)
}

// The roles a room's record names: 'member' is none
const ROLES = ['admin', 'moderator', 'member']

// Who may record a room's calls
const RECORDING_RULES = ['everyone', 'admins', 'owner']

// How a device came into its account: it made the identity, started fresh after a restore,
// or another device let it in, new or merging its own account
const ORIGINS = ['created', 'started', 'paired', 'merged']

function isMs(ms) {
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= MAX_CALL
}

// Fragments sort by id within their clip: the clip's id, then the place, zero-padded
function fragmentId(clipId, fragIdx) {
  return clipId + '/' + String(fragIdx).padStart(6, '0')
}

// Whether a record that names a moment replaces the one the room keeps: a later `at` wins; at
// the same `at` the later one in the log wins (or, with keyTie, the bigger signer key), except
// at MAX_AT, where the later one in the log always does. So a peer that signs a time far ahead
// can't freeze a record: the next honest change is written at that time or later (nextAt)
function replaces(current, data, { keyTie = false } = {}) {
  if (!current) return true
  if (data.at !== current.at) return data.at > current.at
  if (!keyTie || data.at >= MAX_AT) return true
  return b4a.compare(current.key, data.key) <= 0
}

// The `at` of a change this device makes to a record the room keeps: now, or just after the
// current one when that one is ahead of this clock (up to MAX_AT, where a tie goes to the
// later change)
function nextAt(current, now = Date.now()) {
  return Math.min(MAX_AT, Math.max(now, current ? current.at + 1 : 0))
}

// The newest message id a device shows: messages dated more than FUTURE ahead of its clock
// wait until then, so one dated in the far future can't sit last in the room or stop the read
// receipts there
const FUTURE = 60 * 60 * 1000

function latestId(now = Date.now()) {
  return String(now + FUTURE).padStart(15, '0') + '-g'
}

module.exports = {
  MAX_OP,
  ROLES,
  RECORDING_RULES,
  FUTURE,
  record,
  isRoomName,
  isMessageId,
  fragmentId,
  replaces,
  nextAt,
  latestId
}
