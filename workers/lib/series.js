const { insightsOf, speakingOf } = require('./notes')

const SHOWN = 100
const SERIES = 6
const YOURS = 12

function heldOf(call, { meetings = [], now = Date.now() } = {}) {
  const meeting = meetingOf(call, meetings)
  const change = meeting ? (meeting.changes?.[call.link.occurrence] ?? {}) : {}
  const insights = insightsOf({
    talks: call.talks,
    segments: call.segments.map(({ key, startMs, endMs }) => ({ key, startMs, endMs, text: '' })),
    attendance: call.attendance
  })
  const n = insights.people.length
  const people = insights.people.map(({ key, talkMs, share }) => {
    return { key, talkMs, share, quiet: n > 1 && share < 0.5 / n }
  })
  return {
    callId: call.callId,
    startedAt: call.startedAt,
    durationMs: insights.durationMs,
    title: titleOf(call, meetings),
    meetingId: meeting ? meeting.id : null,
    occurrence: meeting ? call.link.occurrence : null,
    plannedMs: meeting ? (change.minutes ?? meeting.minutes) * 60000 : null,
    balance: insights.balance,
    interruptions: insights.people.reduce((sum, person) => sum + person.interruptions, 0),
    people,
    decisions: call.decisions ?? 0,
    tasks: {
      total: call.tasks.length,
      done: call.tasks.filter((task) => task.done).length,
      late: call.tasks.filter((task) => !task.done && task.dueAt > 0 && task.dueAt < now).length
    }
  }
}

function meetingOf(call, meetings) {
  return call.link ? (meetings.find((item) => item.id === call.link.meetingId) ?? null) : null
}

function titleOf(call, meetings) {
  const meeting = meetingOf(call, meetings)
  if (!meeting) return call.title || null
  return meeting.changes?.[call.link.occurrence]?.title ?? meeting.title
}

function meetingsOf(calls, { meetings = [], now = Date.now() } = {}) {
  const held = calls
    .filter((call) => call.talks.length > 0 || call.segments.length > 0 || call.attendance.length)
    .map((call) => heldOf(call, { meetings, now }))
    .sort((a, b) => b.startedAt - a.startedAt || (a.callId < b.callId ? -1 : 1))

  const series = []
  for (const meeting of meetings) {
    if (meeting.repeat.freq === 'none') continue
    const byOccurrence = new Map()
    for (const item of held) {
      if (item.meetingId !== meeting.id) continue
      const other = byOccurrence.get(item.occurrence)
      if (!other || item.durationMs > other.durationMs) byOccurrence.set(item.occurrence, item)
    }
    const all = [...byOccurrence.values()].sort((a, b) => a.startedAt - b.startedAt)
    if (all.length === 0) continue
    const occurrences = all.slice(-SERIES)
    const previous = occurrences.slice(0, -1)
    const people = new Map()
    for (const item of occurrences) {
      for (const { key, share, quiet } of item.people) {
        const person = people.get(key) || { key, present: 0, share: 0, quiet: 0 }
        person.present++
        person.share += share
        if (quiet) person.quiet++
        people.set(key, person)
      }
    }
    series.push({
      meetingId: meeting.id,
      title: occurrences[occurrences.length - 1].title,
      freq: meeting.repeat.freq,
      plannedMs: occurrences[occurrences.length - 1].plannedMs,
      occurrences,
      held: all.length,
      decisions: occurrences.reduce((sum, item) => sum + item.decisions, 0),
      previousMs:
        previous.length === 0
          ? null
          : Math.round(previous.reduce((sum, item) => sum + item.durationMs, 0) / previous.length),
      people: [...people.values()]
        .map((person) => ({ ...person, share: person.share / person.present }))
        .sort(byShare)
    })
  }
  series.sort((a, b) => lastStart(b) - lastStart(a) || (a.meetingId < b.meetingId ? -1 : 1))
  return { meetings: held.slice(0, SHOWN), series }
}

function yoursOf(calls, me, { meetings = [] } = {}) {
  const list = []
  for (const call of [...calls].sort((a, b) => b.startedAt - a.startedAt)) {
    const you = speakingOf(call.segments.filter((segment) => segment.key === me))
    if (!you) continue
    list.push({
      callId: call.callId,
      startedAt: call.startedAt,
      title: titleOf(call, meetings),
      words: you.words,
      wpm: you.pace.wpm,
      fillers: you.counted > 0 ? you.counts.fillers : null,
      fillersPerMinute: you.fillersPerMinute,
      pauses: you.counts.pauses
    })
    if (list.length === YOURS) break
  }
  return list
}

function lastStart(series) {
  return series.occurrences[series.occurrences.length - 1].startedAt
}

function byShare(a, b) {
  return b.share - a.share || (a.key < b.key ? -1 : 1)
}

module.exports = {
  byShare,
  heldOf,
  meetingsOf,
  yoursOf,
  titleOf,
  SHOWN,
  SERIES,
  YOURS
}
