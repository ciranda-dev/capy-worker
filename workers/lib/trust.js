const c = require('compact-encoding')
const b4a = require('b4a')
const z32 = require('z32')
const { nickProblem, isValidLook, isValidStatus } = require('./rules')
const { TEXT, COUNT, BYTES } = require('./limits')

const MAX_PHOTO = BYTES.photo
// stays 512: apps already out reject a larger photo, so its owner would vanish for them
const MAX_PHOTO_SIDE = BYTES.photoSide
const MAX_CONTACT_NAME = TEXT.contactName.max
const MAX_BAN_WRITERS = COUNT.banWriters
const KEY_HEX = /^[0-9a-f]{64}$/
const KEY_Z32 = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/
const CONTACT_LINK = 'capy://contact/'
const MAX_CONTACT_NOTE = TEXT.contactNote.max
const OFFER_KINDS = ['dm', 'room', 'contact']
const ADD_KINDS = ['dm', 'room', 'contact', 'accept']
const OFFER_STATES = ['new', 'joined', 'declined']
const ADD_STATES = ['waiting', 'sent', 'dropped']

function photoOf(photo) {
  if (!b4a.isBuffer(photo) || photo.byteLength < 30 || photo.byteLength > MAX_PHOTO) return null
  if (ascii(photo, 0) !== 'RIFF' || ascii(photo, 8) !== 'WEBP') return null
  if (le(photo, 4, 4) !== photo.byteLength - 8) return null
  const size = sizeOf(ascii(photo, 12), photo)
  if (!size || size.width > MAX_PHOTO_SIDE || size.height > MAX_PHOTO_SIDE) return null
  return size
}

function sizeOf(chunk, photo) {
  if (chunk === 'VP8 ') {
    if (photo[23] !== 0x9d || photo[24] !== 0x01 || photo[25] !== 0x2a) return null
    return { width: le(photo, 26, 2) & 0x3fff, height: le(photo, 28, 2) & 0x3fff }
  }
  if (chunk === 'VP8L') {
    if (photo[20] !== 0x2f) return null
    const bits = le(photo, 21, 4)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') {
    return { width: le(photo, 24, 3) + 1, height: le(photo, 27, 3) + 1 }
  }
  return null
}

function le(buffer, start, bytes) {
  let value = 0
  for (let i = bytes - 1; i >= 0; i--) value = value * 256 + buffer[start + i]
  return value
}

function ascii(buffer, start) {
  return b4a.toString(buffer.subarray(start, start + 4), 'latin1')
}

function photoUrl(photo) {
  return photoOf(photo) ? 'data:image/webp;base64,' + b4a.toString(photo, 'base64') : null
}

function photoFromView(photo) {
  if (photo === undefined || photo === null) return photo
  const bytes = typeof photo === 'string' && isBase64(photo) ? b4a.from(photo, 'base64') : null
  if (!photoOf(bytes)) {
    throw new Error(`The photo must be a WebP of at most ${MAX_PHOTO / 1024} KB`)
  }
  return bytes
}

function isBase64(text) {
  return text.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(text)
}

function isProfileRecord(data) {
  return (
    isKey(data.key) &&
    nickProblem(data.name) === null &&
    isValidLook(data.look) &&
    isValidStatus(data.status) &&
    (data.photo === null || photoOf(data.photo) !== null)
  )
}

function isContactRecord(data) {
  return (
    isKey(data.key) &&
    isKey(data.by) &&
    typeof data.name === 'string' &&
    data.name.length <= MAX_CONTACT_NAME &&
    (data.nickname ?? '').length <= MAX_CONTACT_NAME &&
    (data.note ?? '').length <= MAX_CONTACT_NOTE &&
    (data.reach === null || data.reach === undefined || isKey(data.reach))
  )
}

function isContactOfferRecord(data) {
  return (
    isKey(data.key) &&
    isKey(data.by) &&
    OFFER_KINDS.includes(data.kind) &&
    OFFER_STATES.includes(data.state) &&
    data.id.length <= 64 &&
    data.invite.length <= 512 &&
    data.name.length <= TEXT.roomName.max &&
    data.person.length <= MAX_CONTACT_NAME &&
    (data.text ?? '').length <= TEXT.messageRequest.max &&
    (data.reach === null || data.reach === undefined || isKey(data.reach))
  )
}

function isContactAddRecord(data) {
  return (
    isKey(data.key) &&
    isKey(data.by) &&
    ADD_KINDS.includes(data.kind) &&
    ADD_STATES.includes(data.state) &&
    data.room.length > 0 &&
    data.room.length <= 64 &&
    data.invite.length <= 512 &&
    (data.text ?? '').length <= TEXT.messageRequest.max
  )
}

function contactLinkOf(key, reach) {
  return CONTACT_LINK + z32.encode(b4a.from(key, 'hex')) + '/' + z32.encode(reach)
}

function contactOf(text) {
  if (typeof text !== 'string' || text.length > 512) return null
  let tidy = text.replace(/\s+/g, '').toLowerCase().replace(/\/+$/, '')
  if (tidy.startsWith(CONTACT_LINK)) tidy = tidy.slice(CONTACT_LINK.length)
  const [first, second, ...rest] = tidy.split('/')
  if (rest.length > 0 || (second !== undefined && !KEY_Z32.test(second))) return null
  const reach = second ? z32.decode(second) : null
  if (KEY_HEX.test(first)) return { key: first, reach }
  return KEY_Z32.test(first) ? { key: b4a.toString(z32.decode(first), 'hex'), reach } : null
}

function contactKeyOf(text) {
  return contactOf(text)?.key ?? null
}

function isBanRecord(data) {
  if (!isKey(data.key) || !isKey(data.target) || b4a.equals(data.key, data.target)) return false
  const writers = data.writers
  if (writers === null) return true
  return writers.length <= MAX_BAN_WRITERS && writers.every(isKey)
}

function isKey(key) {
  return b4a.isBuffer(key) && key.byteLength === 32
}

function isKeyHex(key) {
  return typeof key === 'string' && KEY_HEX.test(key)
}

const VERSION = 1
const Join = {
  preencode(state, m) {
    c.uint.preencode(state, VERSION)
    c.fixed32.preencode(state, m.writer)
    c.fixed32.preencode(state, m.identity)
    c.buffer.preencode(state, m.proof)
  },
  encode(state, m) {
    c.uint.encode(state, VERSION)
    c.fixed32.encode(state, m.writer)
    c.fixed32.encode(state, m.identity)
    c.buffer.encode(state, m.proof)
  },
  decode(state) {
    if (c.uint.decode(state) !== VERSION) throw new Error('Unknown join version')
    const writer = c.fixed32.decode(state)
    const identity = c.fixed32.decode(state)
    return { writer, identity, proof: c.buffer.decode(state) }
  }
}

function encodeOpenJoin(join) {
  return c.encode(Join, join)
}

function openJoinOf(userData) {
  if (!b4a.isBuffer(userData)) return null
  if (userData.byteLength === 32) return { writer: userData, identity: null, proof: null }
  try {
    const join = c.decode(Join, userData)
    return join.proof?.byteLength ? join : null
  } catch {
    return null
  }
}

module.exports = {
  MAX_PHOTO,
  MAX_PHOTO_SIDE,
  MAX_CONTACT_NAME,
  MAX_CONTACT_NOTE,
  MAX_BAN_WRITERS,
  photoOf,
  photoUrl,
  photoFromView,
  isProfileRecord,
  isContactRecord,
  isContactOfferRecord,
  isContactAddRecord,
  contactLinkOf,
  contactKeyOf,
  contactOf,
  isBanRecord,
  isKey,
  isKeyHex,
  encodeOpenJoin,
  openJoinOf
}
