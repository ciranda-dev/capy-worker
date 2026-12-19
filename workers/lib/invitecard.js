// Room invite cards: a message that holds a room invite (a capy:// link or the web link to join,
// read as the apps' invite.js read them) shows a card of that room. The sender's device, when it
// is in the room, puts the room's name and photo in the message's sealed box, as a link's
// preview goes there; the reader never fetches anything, and with nothing in the box the card
// is a plain one.
const { isValidInvite, isValidName } = require('./rules')
const { inviteTopic, isSecureInvite } = require('./secure')
const { TRAILING, imageOf } = require('./linkpreview')
const { codeRanges, inCode } = require('./code')
const { shownName } = require('./limits')

const LINK = /\b(?:capy:\/\/|https:\/\/capy\.ciranda\.dev\/join\b)[^\s<>"'`]*/gi

// The invite of the first invite link in a text, out of code, or null
function inviteIn(text) {
  if (typeof text !== 'string') return null
  const code = codeRanges(text)
  for (const match of text.matchAll(LINK)) {
    if (inCode(code, match.index, match.index + match[0].length)) continue
    const invite = inviteOfLink(match[0].replace(TRAILING, ''))
    if (invite) return invite
  }
  return null
}

// Its `invite` parameter, else the last part of its path that is an invite, else its fragment.
// A device link (capy://device/) holds no room's invite
function inviteOfLink(link) {
  let url
  try {
    url = new URL(link.toLowerCase())
  } catch {
    return null
  }
  if (url.protocol === 'capy:' && url.host === 'device') return null
  const path = [url.host, ...url.pathname.split('/')].reverse()
  const parts = [url.searchParams.get('invite'), ...path, url.hash.slice(1)]
  return parts.find((part) => isValidInvite(part) && inviteTopic(part) !== null) ?? null
}

// A card as a box carries it, { invite, name, photo? } with the invite the text's (inviteIn) and
// the photo base64 of a WebP trust.photoOf takes; null for anything else
function inviteCardOf(card, text) {
  if (card === null || typeof card !== 'object') return null
  const { invite, name, photo = null } = card
  if (!invite || invite !== inviteIn(text) || !isValidName(name)) return null
  if (photo !== null && !imageOf(photo)) return null
  return photo === null ? { invite, name } : { invite, name, photo }
}

// What the view shows: { invite, secure, name?, photo? as a data: URL }; _views adds room?, its id
// when this identity is in it
function inviteView(invite, card) {
  const view = { invite, secure: isSecureInvite(invite) }
  if (card) view.name = shownName(card.name)
  if (card?.photo) view.photo = 'data:image/webp;base64,' + card.photo
  return view
}

module.exports = { inviteIn, inviteCardOf, inviteView }
