const limits = require('./limits')

const { TEXT } = limits

const MAX_TEXT = TEXT.message.max // characters per chat message, both ways
const MAX_NAME = TEXT.roomName.max // characters per room name
const NICK_MIN = TEXT.nickname.min // code points per nickname
const NICK_MAX = TEXT.nickname.max
const MAX_STATUS = TEXT.status.max // characters per profile status
const LOOKS = 5 // avatar colours: lilac, mint, honey, sky, rose
// z32; blind-pairing checks the rest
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

// Why a nickname can't be used as typed: 'short', 'long', or null when it can. counted as
// every device shows it, without the controls and bidirectional marks a name never keeps
// (limits.cleanName), so a name of nothing but those is too short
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

// The privacy switches from the view; anything but false counts as on, the default.
// linkPreviews: whether this device fetches a page to make a link's preview card. That
// request shows the site this computer's address, so it is the other way round: off
// unless the view says true, which it does only once its person turned it on
// `downloads` is Download automatically, on unless the view says off (fetching.js)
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
