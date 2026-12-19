const b4a = require('b4a')
const c = require('compact-encoding')
const { newSecret, seal, open } = require('./shred')
const { wrap, unwrap } = require('./keybox')
const { isMessageId } = require('./checks')
const { MAX_AT } = require('./tasks')
const { TEXT, COUNT, BYTES, lengthOf } = require('./limits')

// Reports to a room's owner and admins, as Keet has them and as the app stores
// ask of an app where people write to each other (Apple's guideline 1.2, Google Play's policy on
// user-generated content): anyone in an open room reports a message or a person, and only the
// people who run the room read it, in a list they act on (delete the message, mute or remove the
// person) or let go of. There is no server to send a report to, so it goes in the room's log like
// every record, and what it says is sealed so the log carries nothing anyone else can read:
//
// - what it says, { v, target, message, reason, note }, is sealed with a secret of its own
//   (shred.js's AES-256-GCM, the room's key and the report's id as its additional data, so a box
//   moved under another report or room doesn't open);
// - that secret is wrapped, as the key box (keybox.js) wraps a message's, to the newest prekey
//   of each device of the room's owner and its admins at that moment, and of nobody else: never to
//   the reported person's devices, nor the reporter's own (unless the reporter runs the room), nor
//   a member's, nor the blind peer that keeps the room;
// - the record is signed by the identity that reports, and apply (room-people.js) keeps the first
//   copy of an id from someone the room doesn't keep out, a bounded number per person.
//
// A device opens a report with its prekey's private half, which never leaves it: so a report can
// be read on the devices of the people who ran the room when it was sent, for as long as that
// prekey lives there (keybox.js: a month at least), and an admin named later never reads it. A
// secure room has no key box, and no reports.
//
// a message can be edited, so a report of one also seals what it said when it was reported
// (`text`, as the reporter's device read it, cut as the Reports panel shows it), which version of
// it that was (`edit`: 0 for the first text, else the edit's number) and the secret that opens that
// version's box (`key`): the device that opens the report checks the text against the author's own
// sealed box while the room still has it, so a reporter's app can't make up what someone said, and
// an edit after the report hides nothing from the people who run the room. An app before 1.0.21
// reads the report without them (bodyOf below keeps only what it knows), and so does a report whose
// snapshot wouldn't fit in BYTES.report

const REASONS = ['spam', 'harassment', 'hate', 'violence', 'sexual', 'other']
const VERSION = 1
const SNAPSHOT = 280 // UTF-16 units of the reported message a report keeps: what its panel shows
const IV_TAG = 12 + 16 // what a sealed box adds to its JSON (shred.js)
const SEALED = 32 + 48 // a secret in a sealed box (keybox.js)
const KEY_HEX = /^[0-9a-f]{64}$/

const copyEncoding = {
  preencode(state, m) {
    c.fixed32.preencode(state, m.prekey)
    c.fixed(SEALED).preencode(state, m.box)
  },
  encode(state, m) {
    c.fixed32.encode(state, m.prekey)
    c.fixed(SEALED).encode(state, m.box)
  },
  decode(state) {
    return { prekey: c.fixed32.decode(state), box: c.fixed(SEALED).decode(state) }
  }
}
const copiesEncoding = c.array(copyEncoding)

function encodeCopies(list) {
  return c.encode(copiesEncoding, list)
}

// The copies a record carries, [{ prekey, box }], between 1 and COUNT.reportCopies of them and
// written as an app writes them (nothing after them), or null
function decodeCopies(buffer) {
  if (!b4a.isBuffer(buffer)) return null
  let list = null
  try {
    list = c.decode(copiesEncoding, buffer)
  } catch {
    return null
  }
  if (list.length < 1 || list.length > COUNT.reportCopies) return null
  return b4a.equals(encodeCopies(list), buffer) ? list : null
}

// What a report says, as its sender typed it or as a device opened it: { v, target (an identity
// as hex), message (the id of one of theirs, or null for the person), reason, note }, or null.
// a message's report may also carry its snapshot, all three or none: text (at most
// SNAPSHOT units), edit (0 to COUNT.editsPerMessage) and key (a secret, as hex)
function bodyOf(value) {
  if (!value || typeof value !== 'object' || value.v !== VERSION) return null
  const { target, message, reason, note } = value
  if (typeof target !== 'string' || !KEY_HEX.test(target)) return null
  if (message !== null && !isMessageId(message)) return null
  if (!REASONS.includes(reason)) return null
  if (typeof note !== 'string' || lengthOf(note) > TEXT.reportNote.max) return null
  const body = { v: VERSION, target, message, reason, note }
  const { text, edit, key } = value
  if (text === undefined && edit === undefined && key === undefined) return body
  if (message === null || typeof text !== 'string' || lengthOf(text) > SNAPSHOT) return null
  if (!Number.isSafeInteger(edit) || edit < 0 || edit > COUNT.editsPerMessage) return null
  if (typeof key !== 'string' || !KEY_HEX.test(key)) return null
  return { ...body, text, edit, key }
}

// A message's text as a report keeps it, its first SNAPSHOT units (a pair of surrogates
// isn't cut in two)
function snapshotOf(text) {
  if (text.length <= SNAPSHOT) return text
  const code = text.charCodeAt(SNAPSHOT - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? SNAPSHOT - 1 : SNAPSHOT)
}

// What a report seals: the body, without its snapshot when that wouldn't fit in BYTES.report
// (only a note full of characters JSON writes long does that), which an app before 1.0.21 skips
function fitted(body) {
  if (IV_TAG + b4a.byteLength(JSON.stringify(body)) <= BYTES.report) return body
  const { text, edit, key, ...rest } = body
  return rest
}

// The additional data a report's box is sealed with: its room and its id
function aadOf(roomKey, id) {
  return `capy/report\n${roomKey}\n${id}`
}

// Seals what a report says (bodyOf) for the room's owner and admins: { box, copies }, the copies of
// its secret wrapped to each of these prekeys (32-byte buffers), or null when none takes one
function sealReport(roomKey, id, body, prekeys) {
  const secret = newSecret()
  const box = seal(fitted(body), secret, aadOf(roomKey, id))
  const list = []
  for (const prekey of prekeys.slice(0, COUNT.reportCopies)) {
    const sealed = wrap(secret, prekey)
    if (sealed) list.push({ prekey, box: sealed })
  }
  secret.fill(0)
  if (list.length === 0) return null
  return { box, copies: encodeCopies(list) }
}

// What a report record says, opened with one of this device's prekeys (keybox.js PreKeys), or
// null when none of its copies is this device's, or what it opens to isn't a report
function openReport(roomKey, record, prekeys) {
  const list = decodeCopies(record.copies)
  if (!list || !prekeys) return null
  for (const copy of list) {
    const pair = prekeys.get(copy.prekey)
    const secret = pair && unwrap(copy.box, pair)
    if (!secret) continue
    const body = bodyOf(open(record.box, secret, aadOf(roomKey, record.id)))
    secret.fill(0)
    return body
  }
  return null
}

// A report record as apply takes it: an id shaped as a message's, the identity that reports, a
// time in bounds, a box of at most BYTES.report, its copies (decodeCopies) and a proof's size.
// The signature is apply's to check, over this room (identity.signable.report)
function isReportRecord({ id, key, at, box, copies, proof }) {
  return (
    isMessageId(id) &&
    b4a.isBuffer(key) &&
    key.byteLength === 32 &&
    Number.isSafeInteger(at) &&
    at >= 0 &&
    at <= MAX_AT &&
    b4a.isBuffer(box) &&
    box.byteLength > 0 &&
    box.byteLength <= BYTES.report &&
    decodeCopies(copies) !== null &&
    b4a.isBuffer(proof) &&
    proof.byteLength > 0 &&
    proof.byteLength <= BYTES.proof
  )
}

module.exports = {
  REASONS,
  SNAPSHOT,
  bodyOf,
  snapshotOf,
  sealReport,
  openReport,
  isReportRecord,
  encodeCopies,
  decodeCopies
}
