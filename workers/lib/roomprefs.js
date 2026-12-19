const MAX_AT = 2 ** 52
const MAX_ID = 128
const MAX_IDS = 10000
const WRITER = /^[0-9a-f]{64}$/
const FLAGS = ['pin', 'mute']

function prefsOf(info) {
  const prefs = isObject(info) && isObject(info.prefs) ? info.prefs : {}
  const out = {}
  for (const name of FLAGS) {
    if (isFlag(prefs[name])) out[name] = pick(prefs[name], 'on')
  }
  if (isRead(prefs.read)) out.read = pick(prefs.read, 'until')
  return out
}

function merge(current, incoming) {
  const out = {}
  for (const name of FLAGS) {
    const winner = wins(current[name], incoming[name]) ? incoming[name] : current[name]
    if (winner) out[name] = winner
  }
  const read = later(current.read, incoming.read) ? incoming.read : current.read
  if (read) out.read = read
  return out
}

function changed(prefs, { pinned, muted, read } = {}, { now, by }) {
  const out = { ...prefs }
  let change = false
  for (const [name, on] of [
    ['pin', pinned],
    ['mute', muted]
  ]) {
    if (typeof on !== 'boolean' || (prefs[name] && prefs[name].on === on)) continue
    out[name] = { on, at: after(prefs[name], now), by }
    change = true
  }
  if (isMessageId(read) && read > (prefs.read ? prefs.read.until : '')) {
    out.read = { until: read, at: clamp(now), by }
    change = true
  }
  return change ? out : null
}

function migrated(prefs, { pin = 0, mute = false, read } = {}, { now, by }) {
  const out = { ...prefs }
  let change = false
  if (!prefs.pin && Number.isSafeInteger(pin) && pin > 0 && pin < MAX_AT) {
    out.pin = { on: true, at: pin, by }
    change = true
  }
  if (!prefs.mute && mute === true) {
    out.mute = { on: true, at: 1, by }
    change = true
  }
  const next = changed(out, { read }, { now, by })
  if (next) return next
  return change ? out : null
}

function viewOf(prefs) {
  return {
    pinned: prefs.pin ? prefs.pin.on : null,
    pinnedAt: prefs.pin ? prefs.pin.at : 0,
    muted: prefs.mute ? prefs.mute.on : null,
    read: prefs.read ? prefs.read.until : ''
  }
}

function entryOf(item, prefs) {
  const info = isObject(item.info) ? { ...item.info } : {}
  if (Object.keys(prefs).length > 0) info.prefs = prefs
  else delete info.prefs
  return { id: item.id, name: item.name, invite: item.invite, info }
}

function applied(current, data) {
  const prefs = merge(prefsOf(current && current.info), prefsOf(data.info))
  if (Object.keys(prefs).length === 0 && !hasPrefs(data.info)) return data
  return entryOf(data, prefs)
}

function imported(here, there) {
  const prefs = prefsOf(here.info)
  const merged = merge(prefs, prefsOf(there.info))
  return JSON.stringify(merged) === JSON.stringify(prefs) ? null : entryOf(here, merged)
}

function withoutPrefs(info) {
  if (!hasPrefs(info)) return info
  const { prefs, ...rest } = info
  return rest
}

function hasPrefs(info) {
  return isObject(info) && 'prefs' in info
}

function wins(current, incoming) {
  if (!incoming) return false
  if (!current) return true
  return incoming.at > current.at || (incoming.at === current.at && incoming.by > current.by)
}

function later(current, incoming) {
  if (!incoming) return false
  return !current || incoming.until > current.until
}

function after(current, now) {
  return clamp(Math.max(now, current ? current.at + 1 : 0))
}

function clamp(at) {
  return Number.isSafeInteger(at) && at >= 0 ? Math.min(at, MAX_AT) : 0
}

function pick(value, name) {
  return { [name]: value[name], at: value.at, by: value.by }
}

function isFlag(value) {
  return isObject(value) && typeof value.on === 'boolean' && isStamp(value)
}

function isRead(value) {
  return isObject(value) && isMessageId(value.until) && isStamp(value)
}

function isStamp(value) {
  return (
    Number.isSafeInteger(value.at) &&
    value.at >= 0 &&
    value.at <= MAX_AT &&
    typeof value.by === 'string' &&
    WRITER.test(value.by)
  )
}

function isMessageId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_ID && !/[\n\r]/.test(id)
}

function isIdList(list) {
  return (
    Array.isArray(list) &&
    list.length <= MAX_IDS &&
    list.every((id) => typeof id === 'string' && id.length > 0 && id.length <= MAX_ID)
  )
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

module.exports = {
  prefsOf,
  merge,
  changed,
  migrated,
  viewOf,
  entryOf,
  applied,
  imported,
  withoutPrefs,
  isMessageId,
  isIdList,
  MAX_AT
}
