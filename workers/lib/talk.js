const TURN_GAP = 1500
const SILENCE = 3000
const FLOOR = 1000
const HOLD = 1000
const OVERLAP = 600
const MAX_INTERVALS = 20000

class Tally {
  constructor() {
    this.people = new Map()
  }

  join(key) {
    this._person(key).here = true
  }

  speaking(key, on, ms) {
    const person = this._person(key)
    person.here = true
    if (on && person.since === null) person.since = ms
    else if (!on) this._stop(person, ms)
  }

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

  all(ms) {
    const all = new Map()
    for (const [key, person] of this.people) {
      const open = person.since !== null && ms > person.since ? [[person.since, ms]] : []
      all.set(key, [...person.done, ...open])
    }
    return all
  }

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
    if (person.taken === 0 && person.done.length > MAX_INTERVALS) {
      const [first, second] = person.done.splice(0, 2)
      person.done.unshift([first[0], Math.max(first[1], second[1])])
    }
  }
}

function talkOf(byKey) {
  const people = new Map()
  const turns = []
  for (const [key, given] of byKey) {
    const intervals = [...given].sort((a, b) => a[0] - b[0])
    const person = { key, intervals, turns: [], interruptions: 0, interrupted: 0, responses: [] }
    for (const [start, end] of intervals) {
      const last = person.turns[person.turns.length - 1]
      if (last && start - last.end < TURN_GAP) last.end = Math.max(last.end, end)
      else person.turns.push({ key, start, end })
    }
    people.set(key, person)
    turns.push(...person.turns)
  }
  turns.sort((a, b) => a.start - b.start || (a.key < b.key ? -1 : 1))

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

  for (let i = 1; i < turns.length; i++) {
    const before = turns[i - 1]
    const turn = turns[i]
    const gap = turn.start - before.end
    if (before.key !== turn.key && gap > 0) people.get(turn.key).responses.push(gap)
  }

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

function balanceOf(people) {
  const n = people.length
  const talked = people.some((person) => person.share > 0)
  if (n <= 1 || !talked) return 1
  const most = Math.max(...people.map((person) => person.share))
  return Math.round((1 - (most - 1 / n) / (1 - 1 / n)) * 1000) / 1000
}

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
