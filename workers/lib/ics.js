const { DAY, offsetAt, instantAt, isTimeZone } = require('./schedule')

const MAX_EVENTS = 10000
const BUSY = 0
const MAYBE = 1
const FREE = 2
const FREQS = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']
const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
const UNSUPPORTED = ['BYWEEKNO', 'BYYEARDAY', 'BYHOUR', 'BYMINUTE', 'BYSECOND']
const STAMP = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/
const OFFSET = /^([+-])(\d{2})(\d{2})(\d{2})?$/
const DURATION = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/
const BYDAY = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/

function parse(text, here) {
  const calendar = componentsOf(text).children.find((child) => child.name === 'VCALENDAR')
  if (!calendar) throw new Error('This file isn’t a calendar Capy can read')
  const zones = Object.create(null)
  for (const child of calendar.children) {
    const tzid = child.name === 'VTIMEZONE' && valueOf(child, 'TZID')
    const observances = tzid && !isTimeZone(tzid) ? observancesOf(child) : []
    if (observances.length > 0) zones[tzid] = observances
  }
  const zoneOf = (prop, stamp) => {
    if (stamp.utc) return 'UTC'
    const tzid = prop.params.TZID
    if (!tzid) return here
    if (isTimeZone(tzid)) return tzid
    const named = /[A-Za-z_]+\/[A-Za-z_+-]+$/.exec(tzid)?.[0]
    if (named && isTimeZone(named)) return named
    return Object.hasOwn(zones, tzid) ? tzid : here
  }
  const vevents = calendar.children.filter((child) => child.name === 'VEVENT')
  const moved = new Map()
  for (const vevent of vevents) {
    const id = propOf(vevent, 'RECURRENCE-ID')
    const stamp = id && stampOf(id.value)
    if (!stamp) continue
    const uid = valueOf(vevent, 'UID')
    if (!moved.has(uid)) moved.set(uid, [])
    moved.get(uid).push({ prop: id, stamp })
  }
  const events = []
  let partial = 0
  for (const vevent of vevents) {
    const event = eventOf(vevent, zoneOf, zones, here, moved)
    if (event) events.push(event)
    if (event?.partial) partial++
  }
  if (events.length === 0) throw new Error('This calendar has no events Capy can use')
  if (events.length > MAX_EVENTS) {
    throw new Error('This calendar has too many events. The most Capy keeps is 10,000')
  }
  const name = valueOf(calendar, 'X-WR-CALNAME')
  for (const event of events) delete event.partial
  return { name: name ? textOf(name).trim() : '', zones, events, partial }
}

function componentsOf(text) {
  const root = { name: '', props: [], children: [] }
  const stack = [root]
  for (const line of text
    .replace(/^\uFEFF/, '')
    .replace(/\r?\n[ \t]/g, '')
    .split(/\r?\n/)) {
    const prop = propertyOf(line)
    if (!prop) continue
    const top = stack[stack.length - 1]
    if (prop.name === 'BEGIN') {
      const child = { name: prop.value.toUpperCase(), props: [], children: [] }
      top.children.push(child)
      stack.push(child)
    } else if (prop.name === 'END') {
      if (stack.length > 1 && top.name === prop.value.toUpperCase()) stack.pop()
    } else {
      top.props.push(prop)
    }
  }
  return root
}

function propertyOf(line) {
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted
    if (line[i] !== ':' || quoted) continue
    const [name, ...rest] = line.slice(0, i).split(';')
    const params = {}
    for (const param of rest) {
      const eq = param.indexOf('=')
      if (eq < 1) continue
      params[param.slice(0, eq).toUpperCase()] = param.slice(eq + 1).replace(/^"|"$/g, '')
    }
    return { name: name.toUpperCase(), params, value: line.slice(i + 1).trim() }
  }
  return null
}

function propOf(component, name) {
  return component.props.find((prop) => prop.name === name) || null
}

function valueOf(component, name) {
  return propOf(component, name)?.value || ''
}

function textOf(text) {
  return text.replace(/\\([\\;,nN])/g, (all, c) => (c === 'n' || c === 'N' ? ' ' : c))
}

function stampOf(value) {
  const m = STAMP.exec(value)
  if (!m || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) return null
  const day = Date.UTC(+m[1], +m[2] - 1, +m[3]) / DAY
  if (!m[4]) return { day, date: true, wall: day * DAY, utc: false }
  if (+m[4] > 23 || +m[5] > 59 || +m[6] > 60) return null
  const wall = day * DAY + ((+m[4] * 60 + +m[5]) * 60 + Math.min(+m[6], 59)) * 1000
  return { day, date: false, wall, utc: m[7] === 'Z' }
}

function durationOf(value) {
  const m = DURATION.exec(value)
  if (!m || value.endsWith('T')) return NaN
  const [w, d, h, mi, s] = m.slice(2).map((part) => Number(part || 0))
  return (m[1] === '-' ? -1 : 1) * ((((w * 7 + d) * 24 + h) * 60 + mi) * 60 + s) * 1000
}

function offsetOf(value) {
  const m = OFFSET.exec(value)
  if (!m) return null
  return (m[1] === '-' ? -1 : 1) * ((+m[2] * 60 + +m[3]) * 60 + +(m[4] || 0)) * 1000
}

function observancesOf(vtimezone) {
  const out = []
  for (const child of vtimezone.children) {
    const start = stampOf(valueOf(child, 'DTSTART'))
    const from = offsetOf(valueOf(child, 'TZOFFSETFROM'))
    const to = offsetOf(valueOf(child, 'TZOFFSETTO'))
    if (!start || from === null || to === null) continue
    const rrule = valueOf(child, 'RRULE')
    out.push({ start: start.wall, from, to, rule: rrule ? ruleOf(rrule, null) : null })
  }
  return out
}

function eventOf(vevent, zoneOf, zones, here, moved) {
  const status = valueOf(vevent, 'STATUS').toUpperCase()
  const startProp = propOf(vevent, 'DTSTART')
  const start = startProp && stampOf(startProp.value)
  if (status === 'CANCELLED' || !start) return null
  const zone = start.date ? here : zoneOf(startProp, start)
  const rules = rulesOf(zones, zone)
  const at = instantOf(start.wall, rules)
  const endProp = propOf(vevent, 'DTEND')
  const end = endProp && stampOf(endProp.value)
  let length = start.date ? DAY : 0
  if (end && end.date === start.date) {
    length = start.date
      ? end.wall - start.wall
      : instantOf(end.wall, rulesOf(zones, zoneOf(endProp, end))) - at
  } else if (propOf(vevent, 'DURATION')) {
    length = durationOf(valueOf(vevent, 'DURATION'))
  }
  if (!(length > 0)) return null
  const transparent = valueOf(vevent, 'TRANSP').toUpperCase() === 'TRANSPARENT'
  const level = transparent || status === 'TENTATIVE' ? MAYBE : BUSY
  const rrule = !propOf(vevent, 'RECURRENCE-ID') && valueOf(vevent, 'RRULE')
  const rule = rrule ? ruleOf(rrule, rules) : null
  const datesOf = (name) =>
    vevent.props
      .filter((prop) => prop.name === name)
      .flatMap((prop) => prop.value.split(',').map((value) => ({ prop, stamp: stampOf(value) })))
  // a date in the event's own zone, at its start's time when the date has none
  const inZone = ({ prop, stamp }) => {
    const time = stamp.date ? start.wall - start.day * DAY : 0
    const own = stamp.date ? zone : zoneOf(prop, stamp)
    return wallOf(instantOf(stamp.wall + time, rulesOf(zones, own)), rules)
  }
  const extra = datesOf('RDATE')
    .filter(({ stamp }) => stamp)
    .map(inZone)
  const partial = !!rrule && !rule
  if (!rule && extra.length === 0) {
    const until = start.date ? instantOf(start.wall + length, rules) : at + length
    return { at, end: until, level, partial }
  }
  const others = moved.get(valueOf(vevent, 'UID')) || []
  const except = [...datesOf('EXDATE'), ...others].filter(({ stamp }) => stamp).map(inZone)
  return { start: start.wall, length, day: start.date, zone, rule, extra, except, level, partial }
}

function ruleOf(value, rules) {
  const parts = {}
  for (const part of value.split(';')) {
    const eq = part.indexOf('=')
    parts[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1).toUpperCase()
  }
  if (!FREQS.includes(parts.FREQ) || UNSUPPORTED.some((name) => name in parts)) return null
  const list = (name, min, max) => {
    const out = parts[name] ? parts[name].split(',').map(Number) : []
    return out.every((n) => Number.isInteger(n) && n !== 0 && Math.abs(n) >= min && n <= max)
      ? out
      : null
  }
  const byDay = (parts.BYDAY ? parts.BYDAY.split(',') : []).map((text) => {
    const m = BYDAY.exec(text)
    return m && { n: Number(m[1] || 0), wd: WEEKDAYS.indexOf(m[2]) }
  })
  const byMonth = list('BYMONTH', 1, 12)
  const byMonthDay = list('BYMONTHDAY', 1, 31)
  const bySetPos = list('BYSETPOS', 1, 366)
  const interval = parts.INTERVAL ? Number(parts.INTERVAL) : 1
  const count = parts.COUNT ? Number(parts.COUNT) : 0
  const wkst = WEEKDAYS.indexOf(parts.WKST || 'MO')
  if (byDay.includes(null) || !byMonth || !byMonthDay || !bySetPos || wkst === -1) return null
  if (!Number.isInteger(interval) || interval < 1 || !Number.isInteger(count) || count < 0) {
    return null
  }
  const ordinal = byDay.some((day) => day.n !== 0)
  if (ordinal && (parts.FREQ === 'DAILY' || parts.FREQ === 'WEEKLY')) return null
  if (ordinal && (parts.FREQ === 'YEARLY' ? byMonth.length === 0 : byMonthDay.length > 0)) {
    return null
  }
  let until = null
  if (parts.UNTIL) {
    const stamp = stampOf(parts.UNTIL)
    if (!stamp) return null
    if (stamp.date) until = stamp.wall + DAY - 1
    else until = stamp.utc && rules ? wallOf(stamp.wall, rules) : stamp.wall
  }
  return { freq: parts.FREQ, interval, count, until, byDay, byMonth, byMonthDay, bySetPos, wkst }
}

function levelOf(calendars, start, end) {
  let level = FREE
  for (const { zones, events } of calendars) {
    for (const event of events) {
      if (event.level >= level || !overlaps(event, zones, start, end)) continue
      level = event.level
      if (level === BUSY) return BUSY
    }
  }
  return level
}

function overlaps(event, zones, start, end) {
  if (event.at !== undefined) return event.at < end && event.end > start
  const rules = rulesOf(zones, event.zone)
  if (instantOf(event.start, rules) >= end) return false
  const except = new Set(event.except)
  const from = wallOf(start, rules) - event.length - DAY
  const to = wallOf(end, rules) + DAY
  const starts = event.rule ? walls(event.start, event.rule, from, to) : [event.start]
  for (const wall of [...starts, ...event.extra]) {
    if (except.has(wall)) continue
    const at = instantOf(wall, rules)
    const until = event.day ? instantOf(wall + event.length, rules) : at + event.length
    if (at < end && until > start) return true
  }
  return false
}

function* walls(start, rule, from, to) {
  const time = mod(start, DAY)
  const first = (start - time) / DAY
  const skip = rule.count ? first : Math.floor(from / DAY)
  let n = 0
  for (const day of daysOf(rule, first, skip, Math.floor(to / DAY))) {
    const wall = day * DAY + time
    if (wall > to || (rule.until !== null && wall > rule.until)) return
    if (wall >= from) yield wall
    if (rule.count && ++n >= rule.count) return
  }
}

// DTSTART is always the first occurrence, then the rule's days after it, period by period up to last
function* daysOf(rule, first, skip, last) {
  yield first
  const { freq, interval, wkst } = rule
  const [y, m, d] = civil(first)
  const week = first - mod(weekday(first) - wkst, 7)
  const periods = {
    DAILY: (skip - first) / interval,
    WEEKLY: (skip - week) / (7 * interval),
    MONTHLY: (monthOf(skip) - monthOf(first)) / interval,
    YEARLY: (civil(skip)[0] - y) / interval
  }
  const every = rule.byDay.length > 0 || rule.byMonthDay.length > 0
  const months = rule.byMonth.length > 0 ? rule.byMonth : every ? MONTHS : [m]
  for (let k = Math.max(0, Math.floor(periods[freq])); ; k++) {
    let days
    if (freq === 'DAILY') {
      const day = first + k * interval
      if (day > last) return
      days = fits(rule, day) ? [day] : []
    } else if (freq === 'WEEKLY') {
      const base = week + 7 * k * interval
      if (base > last) return
      const wds = rule.byDay.length > 0 ? rule.byDay.map((by) => by.wd) : [weekday(first)]
      days = wds.map((wd) => base + mod(wd - wkst, 7))
    } else if (freq === 'MONTHLY') {
      const month = monthOf(first) + k * interval
      if (dayOfMonth(month) > last) return
      days = monthDays(rule, month, d)
    } else {
      const year = y + k * interval
      if (dayOfMonth(year * 12) > last) return
      days = months.flatMap((month) => monthDays(rule, year * 12 + month - 1, d))
    }
    days = days.filter((day) => rule.byMonth.length === 0 || rule.byMonth.includes(civil(day)[1]))
    days = [...new Set(days)].sort((a, b) => a - b)
    if (rule.bySetPos.length > 0) {
      days = rule.bySetPos.map((pos) => days.at(pos > 0 ? pos - 1 : pos)).filter(Number.isFinite)
      days.sort((a, b) => a - b)
    }
    for (const day of days) if (day > first) yield day
  }
}

function fits(rule, day) {
  const [, , d] = civil(day)
  const length = monthLength(monthOf(day))
  if (rule.byDay.length > 0 && !rule.byDay.some((by) => by.wd === weekday(day))) return false
  return (
    rule.byMonthDay.length === 0 || rule.byMonthDay.some((n) => (n > 0 ? n : length + n + 1) === d)
  )
}

function dayOfMonth(month) {
  return Date.UTC(Math.floor(month / 12), mod(month, 12), 1) / DAY
}

function monthDays(rule, month, dom) {
  const start = dayOfMonth(month)
  const all = Array.from({ length: monthLength(month) }, (_, i) => start + i)
  if (rule.byMonthDay.length > 0) return all.filter((day) => fits(rule, day))
  if (rule.byDay.length === 0) return all.slice(dom - 1, dom)
  return all.filter((day) =>
    rule.byDay.some(({ n, wd }) => {
      if (weekday(day) !== wd) return false
      const same = all.filter((other) => weekday(other) === wd)
      return n === 0 || same.at(n > 0 ? n - 1 : n) === day
    })
  )
}

function rulesOf(zones, zone) {
  return Object.hasOwn(zones, zone) ? zones[zone] : zone
}

function instantOf(wall, zone) {
  if (typeof zone === 'string') return instantAt(wall, zone)
  return wall - ruledOffset(wall - ruledOffset(wall, zone), zone)
}

function wallOf(at, zone) {
  return at + (typeof zone === 'string' ? offsetAt(at, zone) : ruledOffset(at, zone))
}

// A VTIMEZONE's offset at an instant: the TZOFFSETTO of the newest onset before it
function ruledOffset(at, observances) {
  let best = null
  for (const { start, from, to, rule } of observances) {
    const local = at + from
    const onsets = rule ? walls(start, rule, local - 400 * DAY, local) : [start]
    for (const onset of onsets) {
      if (onset - from <= at && (!best || onset - from > best.at)) best = { at: onset - from, to }
    }
  }
  return best ? best.to : observances[0].from
}

function civil(day) {
  const date = new Date(day * DAY)
  return [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()]
}

function monthOf(day) {
  const [y, m] = civil(day)
  return y * 12 + m - 1
}

function monthLength(month) {
  return dayOfMonth(month + 1) - dayOfMonth(month)
}

function weekday(day) {
  return mod(day + 4, 7)
}

function mod(n, m) {
  return ((n % m) + m) % m
}

module.exports = { parse, levelOf, BUSY, MAYBE, FREE, MAX_EVENTS }
