const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const limits = require('./limits')
const { readRow } = require('./rows')

const DELETED = 'deleted'
const SEALED = 'sealed'
const HIDDEN = 'hidden-previews'
const EDITED = 'edited'
const CORE_KEY = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/

function settingsIn(view) {
  return view.findOne('@capy/room-settings', {})
}

async function bannedIn(view, target) {
  const ban = await view.get('@capy/bans', { target })
  return ban !== null && ban.banned
}

async function mutedIn(view, target) {
  const mute = await view.get('@capy/mutes', { target })
  return mute !== null && mute.muted
}

async function deviceMutedIn(view, from) {
  const device =
    (await readRow(view, '@capy/claims', { key: from })) ||
    (await view.get('@capy/writers', { key: from }))
  return !!device && (await mutedIn(view, device.identity))
}

async function writersIn(view, identity) {
  const writers = new Map()
  const records = [
    ...(await view.find('@capy/claims', {}).toArray()),
    ...(await view.find('@capy/writers', {}).toArray())
  ]
  for (const { key, identity: whose } of records) {
    if (b4a.equals(whose, identity)) writers.set(b4a.toString(key, 'hex'), key)
  }
  return [...writers.values()]
}

function isLineInfo(info) {
  return (
    info.left !== undefined ||
    info.renamed !== undefined ||
    info.pictured !== undefined ||
    info.asking !== undefined ||
    info.ruled !== undefined ||
    info.joined !== undefined ||
    info.banned !== undefined
  )
}

function lineId(at, proof) {
  return String(at).padStart(15, '0') + '-' + b4a.toString(crypto.hash(proof), 'hex').slice(0, 8)
}

async function noteLine(view, id, info) {
  if (await view.get('@capy/messages', { id })) return
  await view.insert('@capy/messages', { id, text: '', info, proof: null, box: null, deleted: null })
}

async function isSecure(view) {
  return (await settingsIn(view)) !== null
}

function noop() {}

function latest(a, b) {
  return a === null || b.at > a.at ? b : a
}

async function counted(view, name) {
  const counter = await view.get('@capy/counters', { name })
  return counter ? counter.count : 0
}

async function bump(view, name, by) {
  const count = Math.max(0, (await counted(view, name)) + by)
  await view.insert('@capy/counters', { name, count })
}

async function another(view, kind, key, cap = kind) {
  const name = 'person/' + kind + '/' + (key ? b4a.toString(key, 'hex') : 'anonymous')
  const count = await counted(view, name)
  if (count >= limits.PER_PERSON[cap]) return false
  await view.insert('@capy/counters', { name, count: count + 1 })
  return true
}

module.exports = {
  DELETED,
  SEALED,
  HIDDEN,
  EDITED,
  CORE_KEY,
  settingsIn,
  bannedIn,
  mutedIn,
  deviceMutedIn,
  writersIn,
  isLineInfo,
  lineId,
  noteLine,
  isSecure,
  noop,
  latest,
  counted,
  bump,
  another
}
