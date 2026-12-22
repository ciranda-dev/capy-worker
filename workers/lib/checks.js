const b4a = require('b4a')
const { MAX_AT } = require('./tasks')
const {
  MAX_TEXT,
  MAX_NAME,
  isCallId,
  segmentOf,
  voiceOf,
  slideOf,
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
const { lineEditOf, speakerNameOf, glossaryTermOf } = require('./transcript')
const { photoOf } = require('./trust')
const { TEXT, COUNT, BYTES, cleanName } = require('./limits')

const MAX_OP = BYTES.block
const MAX_NICK = TEXT.nickname.units
const MAX_STATUS = TEXT.status.max
const MAX_UNTIL = 64
const MAX_CALL = 7 * 24 * 60 * 60 * 1000
const MAX_FRAGMENT = 999999
const MAX_PROOF = BYTES.proof
const MESSAGE_ID = /^\d{15}-[0-9a-f]{8}$/
const MIN_BOX = 12 + 16
const CONTROL = /[\u0000-\u001f\u007f]/

function isLine(value, min, max) {
  return (
    typeof value === 'string' && value.length >= min && value.length <= max && !CONTROL.test(value)
  )
}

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
  message: ({ id, text, info, box, deleted }) =>
    isMessageId(id) &&
    typeof text === 'string' &&
    text.length <= MAX_TEXT &&
    info !== null &&
    typeof info === 'object' &&
    !Array.isArray(info) &&
    (box === null || box.byteLength <= MAX_OP) &&
    deleted === null,
  deletion: ({ id, key, at, proof }) =>
    isMessageId(id) && isKey(key) && isAt(at) && proof.byteLength <= MAX_PROOF,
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
  profile: ({ key, name, status, at, clears = 0 }) =>
    isKey(key) &&
    isLine(name, 1, MAX_NICK) &&
    typeof status === 'string' &&
    status.length <= MAX_STATUS &&
    isAt(at) &&
    isAt(clears),
  receipt: ({ key, until, at }) => isKey(key) && isLine(until, 0, MAX_UNTIL) && isAt(at),
  delivered: ({ key, until, at }) => isKey(key) && isMessageId(until) && at === 0,
  status: ({ key, status, until, at }) =>
    isKey(key) && isLine(status, 1, 16) && Number.isSafeInteger(until) && until >= 0 && isAt(at),
  pin: ({ id, key, at }) => isMessageId(id) && isKey(key) && isAt(at),
  video: ({ id, blob, info }) => {
    if (!info || typeof info !== 'object' || !isClipId(info.clip)) return false
    const { fragIdx } = info
    if (!Number.isInteger(fragIdx) || fragIdx < 0 || fragIdx > MAX_FRAGMENT) return false
    if (id !== fragmentId(info.clip, fragIdx)) return false
    return info.end === true || isBlob(blob)
  },
  segment: (data) =>
    isKey(data.key) && isLine(data.lang, 0, TEXT.segmentLang.max) && passes(segmentOf, data),
  segmentEdit: (data) => isKey(data.key) && isAt(data.at) && passes(lineEditOf, data),
  speakerName: (data) => isKey(data.key) && isAt(data.at) && passes(speakerNameOf, data),
  glossaryTerm: (data) => isKey(data.key) && isAt(data.at) && passes(glossaryTermOf, data),
  voice: (data) => passes(voiceOf, data),
  slide: (data) => isKey(data.key) && passes(slideOf, data),
  // name the batch after its first moment so it can't be cut and signed again elsewhere
  talk: (data) => isKey(data.key) && passes(talkOf, data) && data.startMs === data.intervals[0][0],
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
  note: (data) =>
    isCallId(data.callId) &&
    isKey(data.key) &&
    isAt(data.at) &&
    isAt(data.base) &&
    passes(noteBlockOf, data) &&
    (data.task === '' || data.task.startsWith(data.callId + '.')),
  recap: (data) =>
    isCallId(data.callId) && isKey(data.key) && isAt(data.at) && passes(recapDataOf, data.data),
  poll: (data) => isCallId(data.callId) && isKey(data.key) && isAt(data.at) && pollResultOk(data),
  meeting: ({ key, at }) => isKey(key) && isAt(at),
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
  deviceName: ({ device, key, name, at, proof }) =>
    isKey(device) &&
    isKey(key) &&
    isLine(name, 0, TEXT.deviceName.max) &&
    name === cleanName(name) &&
    isAt(at) &&
    isProof(proof),
  prekey: ({ writer, key, prekey, core, at, proof }) =>
    isKey(writer) &&
    isKey(key) &&
    isKey(prekey) &&
    isKey(core) &&
    isAt(at) &&
    proof.byteLength <= MAX_PROOF,
  role: ({ key, target, role, at }) =>
    isKey(key) && isKey(target) && !b4a.equals(key, target) && ROLES.includes(role) && isAt(at),
  mute: ({ key, target, at }) =>
    isKey(key) && isKey(target) && !b4a.equals(key, target) && isAt(at),
  purge: ({ key, target, upTo, at, proof }) =>
    isKey(key) &&
    isKey(target) &&
    !b4a.equals(key, target) &&
    isAt(upTo) &&
    isAt(at) &&
    isProof(proof),
  departure: ({ key, at, proof }) => isKey(key) && isAt(at) && proof.byteLength <= MAX_PROOF,
  forgottenRoom: ({ id, at }) => typeof id === 'string' && id.length <= 64 && isAt(at),
  rename: ({ key, name, at, proof }) =>
    isKey(key) && isRoomName(name) && isAt(at) && proof.byteLength <= MAX_PROOF,
  roomPhoto: ({ key, photo, at, proof }) =>
    isKey(key) &&
    (photo === null || photoOf(photo) !== null) &&
    isAt(at) &&
    proof.byteLength <= MAX_PROOF,
  canvasLock: ({ boardId, locked, key, at, proof }) =>
    isCallId(boardId) && typeof locked === 'boolean' && isKey(key) && isAt(at) && isProof(proof),
  askToJoin: ({ key, on, at, proof }) =>
    isKey(key) && typeof on === 'boolean' && isAt(at) && isProof(proof),
  recordingRule: ({ key, who, at, proof }) =>
    isKey(key) && RECORDING_RULES.includes(who) && isAt(at) && isProof(proof)
}

const ROLES = ['admin', 'moderator', 'member']

const RECORDING_RULES = ['everyone', 'admins', 'owner']

const ORIGINS = ['created', 'started', 'paired', 'merged']

function isMs(ms) {
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= MAX_CALL
}

function fragmentId(clipId, fragIdx) {
  return clipId + '/' + String(fragIdx).padStart(6, '0')
}

// a far-future signed time can't freeze a record: the next honest change goes at or past it
function replaces(current, data, { keyTie = false } = {}) {
  if (!current) return true
  if (data.at !== current.at) return data.at > current.at
  if (!keyTie || data.at >= MAX_AT) return true
  return b4a.compare(current.key, data.key) <= 0
}

function nextAt(current, now = Date.now()) {
  return Math.min(MAX_AT, Math.max(now, current ? current.at + 1 : 0))
}

const FUTURE = 60 * 60 * 1000

function latestId(now = Date.now()) {
  return String(now + FUTURE).padStart(15, '0') + '-g'
}

module.exports = {
  MAX_OP,
  MAX_CALL,
  ROLES,
  RECORDING_RULES,
  FUTURE,
  record,
  isAt,
  isRoomName,
  isMessageId,
  isMs,
  fragmentId,
  replaces,
  nextAt,
  latestId
}
