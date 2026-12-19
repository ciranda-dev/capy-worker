// A room's meetings and how a recurring one went over time. The unit is the meeting, one
// call: an occurrence of a scheduled meeting or an ad-hoc call of its own. There is never one
// number for the whole room, and nothing here says when anyone was online beyond the meetings
// they were in. Pure: the account hands over what the room holds and a clock.
const { insightsOf, speakingOf } = require('./notes')

const SHOWN = 100 // meetings listed, the newest
const SERIES = 6 // a series shows its latest meeting against the five before it
const YOURS = 12 // meetings of "Your speaking" over time

// heldOf(call, { meetings, now }) → how one meeting went
//   call: { callId, startedAt, talks: [{ key, intervals }], segments: [{ key, startMs, endMs }],
//     attendance: [{ key, joinedMs, leftMs }], title, link: { meetingId, occurrence } | null,
//     tasks: [{ done, dueAt }], decisions (how many were marked in it; 0 when absent) }
//   meetings: [{ id, title, minutes, repeat, changes }] (the room's scheduled meetings)
// → { callId, startedAt, durationMs, title, meetingId, occurrence, plannedMs, balance,
//     interruptions, people: [{ key, talkMs, share, quiet }], tasks: { total, done, late },
//     decisions }
// `title` is the meeting's (or this occurrence's) when it was scheduled, else the minutes'
// title, else null; `plannedMs` is null for a call nobody scheduled. A person is `quiet` when
// they were there and spoke less than half of an even share
function heldOf(call, { meetings = [], now = Date.now() } = {}) {
  const meeting = meetingOf(call, meetings)
  const change = meeting ? (meeting.changes?.[call.link.occurrence] ?? {}) : {}
  const insights = insightsOf({
    talks: call.talks,
    // the words aren't read here, only when each person was heard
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

// meetingsOf(calls, { meetings, now }) → { meetings: [held], series: [{ meetingId, title,
//   freq, plannedMs, occurrences: [held] (oldest first, at most SERIES), held (how many in
//   all), decisions (marked in those occurrences), previousMs (the average length of those before the latest, or null), people: [{ key,
//   present, share (average of the meetings they were in), quiet (how many of them) }] }] }
// The list is every meeting newest first (a call that left nothing, no times and nobody, isn't
// one); a series is a scheduled meeting that repeats, and the calls that were it
function meetingsOf(calls, { meetings = [], now = Date.now() } = {}) {
  const held = calls
    .filter((call) => call.talks.length > 0 || call.segments.length > 0 || call.attendance.length)
    .map((call) => heldOf(call, { meetings, now }))
    .sort((a, b) => b.startedAt - a.startedAt || (a.callId < b.callId ? -1 : 1))

  const series = []
  for (const meeting of meetings) {
    if (meeting.repeat.freq === 'none') continue
    // One call per occurrence counts: the longest, if the occurrence's call was started twice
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

// "Your speaking" over time, yours alone (never anyone else's): for each of the latest meetings
// where something you said was transcribed, newest first: { callId, startedAt, title, words,
// wpm, fillers, fillersPerMinute, pauses } from speakingOf on your own segments. The segments
// of call carry their text and language (here only `me`'s are read). The fillers are null when
// nothing you said was in a language Capy counts them in: not available, which is not 0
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

// People who spoke more first, and the same share by key, so every device lists them alike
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
