const limits = require('./limits')

const { TEXT } = limits

const MAX_TEXT = TEXT.message.max
const MAX_NAME = TEXT.roomName.max
const NICK_MIN = TEXT.nickname.min
const NICK_MAX = TEXT.nickname.max
const MAX_STATUS = TEXT.status.max
const LOOKS = 5
const INVITE = new RegExp('^[ybndrfg8ejkmcpqxot1uwisza345h769]{1,' + limits.INVITE + '}$')

function isValidInvite(invite) {
  return typeof invite === 'string' && INVITE.test(invite)
}

function isValidText(text) {
  return typeof text === 'string' && text.trim().length > 0 && text.length <= MAX_TEXT
}

function isValidName(name) {
  return typeof name === 'string' && name.trim().length > 0 && name.length <= MAX_NAME
}

function nickProblem(nick) {
  const length = typeof nick === 'string' ? [...limits.cleanName(nick)].length : 0
  if (length < NICK_MIN) return 'short'
  if (length > NICK_MAX) return 'long'
  return null
}

function isValidLook(look) {
  return Number.isInteger(look) && look >= 0 && look < LOOKS
}

function isValidStatus(status) {
  return typeof status === 'string' && status.length <= MAX_STATUS
}

function privacyOf({ readReceipts, typing, online, linkPreviews, downloads } = {}) {
  return {
    readReceipts: readReceipts !== false,
    typing: typing !== false,
    online: online !== false,
    linkPreviews: linkPreviews === true,
    downloads: downloads !== false
  }
}

module.exports = {
  MAX_TEXT,
  MAX_NAME,
  NICK_MIN,
  NICK_MAX,
  MAX_STATUS,
  LOOKS,
  INVITE,
  isValidInvite,
  isValidText,
  isValidName,
  nickProblem,
  isValidLook,
  isValidStatus,
  privacyOf
}
