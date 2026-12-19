const b4a = require('b4a')
const c = require('compact-encoding')
const { newSecret, seal, open } = require('./shred')
const { wrap, unwrap } = require('./keybox')
const { isMessageId } = require('./checks')
const { MAX_AT } = require('./tasks')
const { TEXT, COUNT, BYTES, lengthOf } = require('./limits')

const REASONS = ['spam', 'harassment', 'hate', 'violence', 'sexual', 'other']
const VERSION = 1
const SNAPSHOT = 280
const IV_TAG = 12 + 16
const SEALED = 32 + 48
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

function snapshotOf(text) {
  if (text.length <= SNAPSHOT) return text
  const code = text.charCodeAt(SNAPSHOT - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? SNAPSHOT - 1 : SNAPSHOT)
}

function fitted(body) {
  if (IV_TAG + b4a.byteLength(JSON.stringify(body)) <= BYTES.report) return body
  const { text, edit, key, ...rest } = body
  return rest
}

function aadOf(roomKey, id) {
  return `capy/report\n${roomKey}\n${id}`
}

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
