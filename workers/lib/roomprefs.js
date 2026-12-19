// A room's place in your own sidebar, the same on every device of yours:
// whether it's pinned (and when, so the room pinned last goes first everywhere), whether it's
// muted, and the newest message read in it. It rides the room's own entry on the account's list,
// `info.prefs` of an add-room: the list only this identity's devices write and replicate, its
// cores encrypted with the account's key, the blind peers keeping them without it. An app before
// 1.0.11 keeps an entry as it comes and never reads `prefs`, so no schema changed and nothing of
// it is ever in a room, where other people are.
//
// `pin` and `mute` are { on, at, by }: the newest change of each one wins, a later `at` or, at the
// same `at`, the bigger writer key `by` (hex), so every device that has the same records says the
// same, whatever order they came in. A change made here is later than what this device saw
// (`at` past the one it replaces), so a clock behind never undoes it. `read` is { until, at, by }
// and only goes forward: the biggest message id wins. Pure
const MAX_AT = 2 ** 52 // a time past this is no time: past it nothing could ever be later
const MAX_ID = 128 // characters of a message id, or of a room id
const MAX_IDS = 10000 // rooms a window says it pinned or muted
const WRITER = /^[0-9a-f]{64}$/
const FLAGS = ['pin', 'mute']

// The prefs an entry's info holds, each field checked on its own: one of a shape this doesn't
// know is no field (the entry stays as it is)
function prefsOf(info) {
  const prefs = isObject(info) && isObject(info.prefs) ? info.prefs : {}
  const out = {}
  for (const name of FLAGS) {
    if (isFlag(prefs[name])) out[name] = pick(prefs[name], 'on')
  }
  if (isRead(prefs.read)) out.read = pick(prefs.read, 'until')
  return out
}

// What a record coming in leaves of the entry's prefs, field by field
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

// The prefs after a change asked on this device ({ pinned, muted, read }, each one optional),
// or null when nothing changes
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

// The first start with this: what this device kept for a room goes on the list only where
// the list has no word yet, so an older device never undoes a choice made since. A pin's `at` is
// its rank here (1 for the oldest, more for the ones pinned after), far before any change a
// device makes, which always wins over it; a mute's is 1. `read` only goes forward anyway.
// local: { pin (its rank, 0 for not pinned), mute (bool), read (a message id, or nothing) }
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

// What the window gets: true or false where the list has a word, null where it has none (the
// window then keeps what it had); `pinnedAt` orders the pinned rooms, the latest first
function viewOf(prefs) {
  return {
    pinned: prefs.pin ? prefs.pin.on : null,
    pinnedAt: prefs.pin ? prefs.pin.at : 0,
    muted: prefs.mute ? prefs.mute.on : null,
    read: prefs.read ? prefs.read.until : ''
  }
}

// The entry `item` of the list with these prefs, as the add-room that writes it: the whole entry,
// since an app before 1.0.11 keeps what comes as it comes
function entryOf(item, prefs) {
  const info = isObject(item.info) ? { ...item.info } : {}
  if (Object.keys(prefs).length > 0) info.prefs = prefs
  else delete info.prefs
  return { id: item.id, name: item.name, invite: item.invite, info }
}

// The entry a record writes on the list, its prefs merged with what the list had: a record from
// before 1.0.11 (or a rename, a join) says nothing of them, and keeps them as they were
function applied(current, data) {
  const prefs = merge(prefsOf(current && current.info), prefsOf(data.info))
  if (Object.keys(prefs).length === 0 && !hasPrefs(data.info)) return data
  return entryOf(data, prefs)
}

// The entry `here` with what `there` (the same room on a list this device leaves, a merge) says
// newer of its prefs, or null when there's nothing newer
function imported(here, there) {
  const prefs = prefsOf(here.info)
  const merged = merge(prefs, prefsOf(there.info))
  return JSON.stringify(merged) === JSON.stringify(prefs) ? null : entryOf(here, merged)
}

// An entry's info without its prefs, as the window gets it (the prefs go in their own field)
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

// Later than the change it replaces, and than now on this device's clock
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

// Room ids, as the window keeps them: a list of strings, not too many nor too long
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
