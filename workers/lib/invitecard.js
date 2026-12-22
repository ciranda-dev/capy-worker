const { isValidInvite, isValidName } = require('./rules')
const { inviteTopic, isSecureInvite } = require('./secure')
const { TRAILING, imageOf } = require('./linkpreview')
const { codeRanges, inCode } = require('./code')
const { shownName } = require('./limits')
const { contactKeyOf } = require('./trust')

const LINK = /\b(?:capy:\/\/|https:\/\/capy\.ciranda\.dev\/join\b)[^\s<>"'`]*/gi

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

function contactIn(text) {
  if (typeof text !== 'string') return null
  const code = codeRanges(text)
  for (const match of text.matchAll(LINK)) {
    if (inCode(code, match.index, match.index + match[0].length)) continue
    const link = match[0].replace(TRAILING, '')
    if (link.toLowerCase().startsWith('capy://contact/') && contactKeyOf(link)) return link
  }
  return null
}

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

function inviteCardOf(card, text) {
  if (card === null || typeof card !== 'object') return null
  const { invite, name, photo = null } = card
  if (!invite || invite !== inviteIn(text) || !isValidName(name)) return null
  if (photo !== null && !imageOf(photo)) return null
  return photo === null ? { invite, name } : { invite, name, photo }
}

function inviteView(invite, card) {
  const view = { invite, secure: isSecureInvite(invite) }
  if (card) view.name = shownName(card.name)
  if (card?.photo) view.photo = 'data:image/webp;base64,' + card.photo
  return view
}

module.exports = { inviteIn, inviteCardOf, inviteView, contactIn }
