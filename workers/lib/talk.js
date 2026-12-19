// Who talks how much in a meeting, and who cuts in on whom. Each person's
// voice detector runs on their own device and writes when it heard them (a signed `talk` batch
// in the room, rules.talkOf), so this works with times, never audio or words. The unit is the
// meeting: one call, which is a scheduled occurrence or an ad-hoc call of its own. Pure: the
// same intervals give the same numbers on every device, live and in the notes afterwards.
const TURN_GAP = 1500 // ms: one person's intervals closer than this are one turn
const SILENCE = 3000 // ms: a gap this long with nobody speaking is a silence
// Cutting in: B starts while A has been talking FLOOR ms, B keeps going HOLD ms (a quick
// "mm-hm" doesn't count), and both talk at once OVERLAP ms: the detector's 300 ms hangover plus
// 300 ms of real overlap, so taking turns right after someone stops doesn't count
const FLOOR = 1000
const HOLD = 1000
const OVERLAP = 600
// The intervals kept in memory for someone else in a live call. Their voice detector's
// changes come from their app, which may send them as fast as presence lets it; past this many,
// their two oldest are joined into one (the span they cover stays), so a long call with a
// modified app in it costs a fixed amount here. An honest detector says far fewer in a day
const MAX_INTERVALS = 20000

// Intervals as the live call notices them: a voice detector that turned on or off, per person.
// Times are the clock's ms (any base, as long as it's one). The one for this device's person
// hands over what's new for the room (`take`)
class Tally {
  constructor() {
    this.people = new Map() // identity key -> { done: [[start, end]], since, taken, here }
  }

  // Someone is in the call (they show up with nothing said yet)
  join(key) {
    this._person(key).here = true
  }

  // Someone's voice detector changed. The same state twice changes nothing
  speaking(key, on, ms) {
    const person = this._person(key)
    person.here = true
    if (on && person.since === null) person.since = ms
    else if (!on) this._stop(person, ms)
  }

  // Someone left the call: their turn ends, their times stay
  leave(key, ms) {
    const person = this.people.get(key)
    if (!person) return
    this._stop(person, ms)
    person.here = false
  }

  here(key) {
    return this.people.get(key)?.here === true
  }

  speakingNow(key) {
    const person = this.people.get(key)
    return person !== undefined && person.since !== null
  }

  // Every person's intervals so far, a turn still going counted up to `ms`:
  // Map identity key -> [[start, end], …]
  all(ms) {
    const all = new Map()
    for (const [key, person] of this.people) {
      const open = person.since !== null && ms > person.since ? [[person.since, ms]] : []
      all.set(key, [...person.done, ...open])
    }
    return all
  }

  // What this person's intervals gained since the last `take`, as [[start, end], …]. A turn
  // still going is cut at `ms` and goes on from there, so what the room has never lags far
  // behind (the two pieces touch and count as one turn)
  take(key, ms) {
    const person = this.people.get(key)
    if (!person) return []
    if (person.since !== null && ms > person.since) {
      person.done.push([person.since, ms])
      person.since = ms
    }
    const fresh = person.done.slice(person.taken)
    person.taken = person.done.length
    return fresh
  }

  // The last `count` intervals `take` gave were not written: they come again with the next one
  untake(key, count) {
    const person = this.people.get(key)
    person.taken = Math.max(0, person.taken - count)
  }

  _person(key) {
    let person = this.people.get(key)
    if (!person) {
      person = { done: [], since: null, taken: 0, here: true }
      this.people.set(key, person)
    }
    return person
  }

  _stop(person, ms) {
    if (person.since === null) return
    if (ms > person.since) person.done.push([person.since, ms])
    person.since = null
    // nothing of theirs is taken for the room (only this device's own person is): bounded
    if (person.taken === 0 && person.done.length > MAX_INTERVALS) {
      const [first, second] = person.done.splice(0, 2)
      person.done.unshift([first[0], Math.max(first[1], second[1])])
    }
  }
}

// talkOf(Map identity key -> [[start, end], …]) → { speakingMs, silences: { count, longestMs },
//   turns, balance, people: [{ key, talkMs, share, turns, longestTurnMs, interruptions,
//   interrupted, avgResponseMs, firstSpokeMs }] }, the most talkative first. Everyone in the map
//   is in the answer, with nothing said if that's the case. avgResponseMs and firstSpokeMs are
//   null for someone who never spoke (or never answered anyone)
function talkOf(byKey) {
  const people = new Map()
  const turns = []
  for (const [key, given] of byKey) {
    const intervals = [...given].sort((a, b) => a[0] - b[0])
    const person = { key, intervals, turns: [], interruptions: 0, interrupted: 0, responses: [] }
    // Turns: a person's speech, with short gaps closed
    for (const [start, end] of intervals) {
      const last = person.turns[person.turns.length - 1]
      if (last && start - last.end < TURN_GAP) last.end = Math.max(last.end, end)
      else person.turns.push({ key, start, end })
    }
    people.set(key, person)
    turns.push(...person.turns)
  }
  turns.sort((a, b) => a.start - b.start || (a.key < b.key ? -1 : 1))

  // Cutting in: B's turn starts inside A's, after A held the floor, lasts, and overlaps
  for (const b of turns) {
    if (b.end - b.start < HOLD) continue
    let counted = false
    for (const a of turns) {
      if (a.key === b.key || b.start - a.start < FLOOR || a.end - b.start < OVERLAP) continue
      people.get(a.key).interrupted++
      counted = true
    }
    if (counted) people.get(b.key).interruptions++
  }

  // Answering: how long after someone else's turn ended a person started theirs
  for (let i = 1; i < turns.length; i++) {
    const before = turns[i - 1]
    const turn = turns[i]
    const gap = turn.start - before.end
    if (before.key !== turn.key && gap > 0) people.get(turn.key).responses.push(gap)
  }

  // The meeting: how much of it someone was speaking, and the silences between
  const speech = union(turns.map(({ start, end }) => [start, end]))
  const speakingMs = total(speech)
  let count = 0
  let longestMs = 0
  for (let i = 1; i < speech.length; i++) {
    const gap = speech[i][0] - speech[i - 1][1]
    if (gap < SILENCE) continue
    count++
    longestMs = Math.max(longestMs, gap)
  }

  const talkMsOf = (person) => total(union(person.intervals))
  const allTalk = [...people.values()].reduce((sum, person) => sum + talkMsOf(person), 0)
  const list = [...people.values()].map((person) => {
    const talkMs = talkMsOf(person)
    return {
      key: person.key,
      talkMs,
      share: allTalk === 0 ? 0 : talkMs / allTalk,
      turns: person.turns.length,
      longestTurnMs: Math.max(0, ...person.turns.map(({ start, end }) => end - start)),
      interruptions: person.interruptions,
      interrupted: person.interrupted,
      avgResponseMs: person.responses.length === 0 ? null : Math.round(mean(person.responses)),
      firstSpokeMs: person.turns.length === 0 ? null : person.turns[0].start
    }
  })
  list.sort((a, b) => b.talkMs - a.talkMs || (a.key < b.key ? -1 : 1))

  return {
    speakingMs,
    silences: { count, longestMs },
    turns: turns.length,
    balance: balanceOf(list),
    people: list
  }
}

// 1 when everyone talked as much, 0 when one person did all of it (1 for one person or none)
function balanceOf(people) {
  const n = people.length
  const talked = people.some((person) => person.share > 0)
  if (n <= 1 || !talked) return 1
  const most = Math.max(...people.map((person) => person.share))
  return Math.round((1 - (most - 1 / n) / (1 - 1 / n)) * 1000) / 1000
}

// Intervals merged where they overlap or touch, by start
function union(intervals) {
  const merged = []
  for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1]
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  return merged
}

function total(intervals) {
  return intervals.reduce((sum, [start, end]) => sum + end - start, 0)
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

module.exports = {
  MAX_INTERVALS,
  Tally,
  talkOf,
  union,
  total,
  mean,
  TURN_GAP,
  SILENCE
}
