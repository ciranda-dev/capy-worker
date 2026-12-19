const { readRow } = require('./rows')
const guard = require('./guard')
const b4a = require('b4a')
const { record, isMessageId } = require('./checks')
const { counted } = require('./room-view')

const PACE = 'pace/'
// Only the signer's own clock, so a time signed far ahead can't drag an honest clock along
const OWN_TIMES = new Set([
  '@capy/add-message', // its id starts with the send time
  '@capy/set-profile',
  '@capy/set-receipt',
  '@capy/set-owner',
  '@capy/set-reaction',
  '@capy/delete-message',
  '@capy/edit-message',
  '@capy/hide-preview',
  '@capy/set-ban',
  '@capy/set-poll',
  '@capy/set-rsvp',
  '@capy/set-call-meeting',
  '@capy/set-call-agenda',
  '@capy/set-recap'
])

// The signer's own time (ms) for an op, or null
function claimOf(op) {
  if (op === null || !OWN_TIMES.has(op.name)) return null
  if (op.name === '@capy/add-message') {
    return isMessageId(op.value.id) ? Number(op.value.id.slice(0, 15)) : null
  }
  return op.value.at
}

// Stepped for every block, skipped ones too, in log order, so every device counts the same
class Paces {
  constructor(view) {
    this.view = view
    this.paces = new Map()
    this.room = null
    this.marks = []
  }

  async step(writer, op, bytes) {
    const who = await this._who(writer)
    let paces = this.paces.get(who)
    if (!paces) {
      // the free pace is stored only once it differs from the anchored one
      const free = await this.view.get('@capy/counters', { name: PACE + who + '/free/clock' })
      paces = {
        anchored: await this._read(who),
        free: free === null ? null : await this._read(who + '/free'),
        writers: new Set()
      }
      this.paces.set(who, paces)
    }
    paces.writers.add(b4a.toString(writer, 'hex'))
    const room = await this._room()
    const at = guard.capped(claimOf(op), room.max)
    const from = await this._from(who, at)
    const free = guard.pace(paces.free || paces.anchored, { at, bytes }, guard.PACE)
    paces.anchored = guard.pace(paces.anchored, { at, bytes, from }, guard.PACE)
    paces.free = paces.free === null && same(free, paces.anchored) ? null : free
    room.max = Math.max(room.max, free.clock, paces.anchored.clock)
  }

  async flush() {
    const counters = this.marks
    if (this.room !== null && this.room.max !== this.room.was) {
      counters.push({ name: PACE + 'max', count: this.room.max })
    }
    for (const [who, { anchored, free }] of this.paces) {
      for (const [name, state] of [
        [who, anchored],
        [who + '/free', free]
      ]) {
        if (state === null) continue
        for (const field of ['clock', 'blocks', 'bytes']) {
          counters.push({ name: PACE + name + '/' + field, count: state[field] })
        }
      }
    }
    for (const counter of counters) await this.view.insert('@capy/counters', counter)
  }

  flooding(now, self) {
    const { start, second, first } = this.room
    return floodingIn(this.paces, { start, second, first: (who) => first.get(who) }, now, self)
  }

  async _read(name) {
    return {
      clock: await counted(this.view, PACE + name + '/clock'),
      blocks: await counted(this.view, PACE + name + '/blocks'),
      bytes: await counted(this.view, PACE + name + '/bytes')
    }
  }

  // Read from the view each time: a reorder of the log would leave a cache in memory stale
  async _who(writer) {
    const record =
      (await readRow(this.view, '@capy/claims', { key: writer })) ||
      (await this.view.get('@capy/writers', { key: writer }))
    if (!record?.identity) return 'w:' + b4a.toString(writer, 'hex')
    return b4a.toString(record.identity, 'hex')
  }

  // Read once a call; 'pace/max' is in µs
  async _room() {
    if (this.room === null) {
      const max = await counted(this.view, PACE + 'max')
      this.room = {
        start: await counted(this.view, PACE + 'start'),
        second: await counted(this.view, PACE + 'start2'),
        max,
        was: max,
        first: new Map()
      }
    }
    return this.room
  }

  // The time (µs) below which `who`'s times count for nothing, or null
  async _from(who, at) {
    const room = this.room
    if (!room.first.has(who)) {
      room.first.set(who, (await counted(this.view, PACE + 'first/' + who)) > 0)
    }
    if (at !== null) {
      const us = Math.max(1, Math.min(at, guard.MAX_CLAIM) * 1000)
      if (room.start === 0) {
        room.start = us
        room.first.set(who, true)
        this.marks.push(
          { name: PACE + 'start', count: us },
          { name: PACE + 'first/' + who, count: 1 }
        )
      } else if (room.second === 0 && !room.first.get(who)) {
        room.second = us
        this.marks.push({ name: PACE + 'start2', count: us })
      }
    }
    return (room.first.get(who) ? room.second : room.start) || null
  }
}

function same(a, b) {
  return a.clock === b.clock && a.blocks === b.blocks && a.bytes === b.bytes
}

// Skips this device's own person (their devices hold the same words) and its own writer
function floodingIn(people, room, now, self) {
  const keys = []
  for (const [who, { anchored, free, writers }] of people) {
    if (who === self.mine) continue
    const from = (room.first(who) ? room.second : room.start) || null
    if (!guard.paced({ anchored, free: free || anchored }, now, from, guard.PACE)) continue
    for (const key of writers) if (key !== self.own) keys.push(key)
  }
  return keys
}

module.exports = { PACE, Paces, floodingIn }
