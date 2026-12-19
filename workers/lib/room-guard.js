const { readRow } = require('./rows')
const guard = require('./guard')
const b4a = require('b4a')
const { record } = require('./checks')
const { PACE, floodingIn } = require('./room-paces')
const { noop } = require('./room-view')

module.exports = class RoomGuard {
  constructor(room) {
    this.room = room
  }

  // Writers of one person are summed, so a flood spread over their devices is judged as theirs
  async _guardWriters() {
    if (this.room.closing || !this.room.base?.activeWriters) return
    const now = Date.now()
    const people = new Map()
    for (const writer of this.room.base.activeWriters) {
      const core = writer.core
      if (!core || core.writable || !core.key) continue
      const key = b4a.toString(core.key, 'hex')
      if (this.room.judged.isRefused(key)) {
        if (core.length > writer.length) await this._stopWriterCore(key)
        continue
      }
      const bytes = core.byteLength
      let seen = this.room._seenWriters.get(key)
      if (!seen) this.room._seenWriters.set(key, (seen = { at: null, length: 0, bytes: 0 }))
      if (seen.at === null) {
        // still taking in what it had written: from now on, what it appends is growth
        if (core.length > 0 && writer.length >= core.length) {
          Object.assign(seen, { at: now, length: core.length, bytes })
        }
        continue
      }
      const sample = {
        blocks: core.length - seen.length,
        bytes: bytes - seen.bytes,
        ms: now - seen.at
      }
      if (guard.floods(sample, this.room._floodLimits)) {
        this._refuseFlood(key)
        continue
      }
      if (!seen.identity) seen.identity = await this._whoseWriter(key)
      if (!seen.identity) continue
      let person = people.get(seen.identity)
      if (!person) people.set(seen.identity, (person = { keys: [], blocks: 0, bytes: 0, ms: 0 }))
      person.keys.push(key)
      person.blocks += sample.blocks
      person.bytes += sample.bytes
      person.ms = Math.max(person.ms, sample.ms) // over the longest look: the slowest rate
    }
    for (const { keys, ...sample } of people.values()) {
      if (keys.length < 2 || !guard.floods(sample, this.room._floodLimits)) continue
      for (const key of keys) this._refuseFlood(key)
    }
    // The view's paces also cover blocks this device never applied (Autobase fast-forwards)
    try {
      this._refuseFloods(await this._pacedWriters(now, this._self()))
    } catch {
      // the view is gone while the room closes
    }
  }

  async _pacedWriters(now, self) {
    const people = new Map()
    const firsts = new Set()
    const room = { start: 0, second: 0, first: (who) => firsts.has(who) }
    const person = (who) => {
      if (!people.has(who)) {
        const anchored = { clock: 0, blocks: 0, bytes: 0 }
        people.set(who, { anchored, free: null, writers: new Set() })
      }
      return people.get(who)
    }
    const view = this.room.base.view
    const range = { gte: { name: PACE }, lt: { name: 'pace0' } } // every name that starts 'pace/'
    for await (const { name, count } of view.find('@capy/counters', range)) {
      const [who, field, sub] = name.slice(PACE.length).split('/')
      if (who === 'max') continue // the room's newest clock, not a person
      if (who === 'start') room.start = count
      else if (who === 'start2') room.second = count
      else if (who === 'first') firsts.add(field)
      else if (field !== 'free') person(who).anchored[field] = count
      else (person(who).free ||= { clock: 0, blocks: 0, bytes: 0 })[sub] = count
    }
    const whose = new Map()
    for await (const { key, identity } of view.find('@capy/writers', {})) {
      if (identity) whose.set(b4a.toString(key, 'hex'), b4a.toString(identity, 'hex'))
    }
    for await (const { key, identity } of view.find('@capy/claims', {})) {
      whose.set(b4a.toString(key, 'hex'), b4a.toString(identity, 'hex'))
    }
    for (const [key, who] of whose) people.get(who)?.writers.add(key)
    for (const [who, pace] of people) {
      if (who.startsWith('w:')) pace.writers.add(who.slice(2))
      pace.free ||= pace.anchored // kept only once it differs
    }
    return floodingIn(people, room, now, self)
  }

  _self() {
    return {
      mine: this.room.identity ? b4a.toString(this.room.identity.key, 'hex') : null,
      own: this.room.base?.local ? b4a.toString(this.room.base.local.key, 'hex') : null
    }
  }

  _refuseFloods(keys) {
    if (this.room.closing) return
    for (const key of keys) if (!this.room.judged.isRefused(key)) this._refuseFlood(key)
  }

  _refuseFlood(key) {
    this.room.judged.refuse(key, 'flooding')
    this.room.refusals.add(key).catch(noop)
  }

  // Nothing reads a banned or departed person's cores any more, so their refusals can go
  async _pruneRefusals() {
    if (this.room.refusals.keys.size === 0) return
    const banned = await this.room.people.getBanned()
    const gone = []
    for (const key of this.room.refusals.list()) {
      const identity = await this._whoseWriter(key)
      if (identity === null) continue
      const left = await this.room.base.view.get('@capy/departures', {
        key: b4a.from(identity, 'hex')
      })
      if (banned.has(identity) || (left !== null && !left.back)) gone.push(key)
    }
    await this.room.refusals.delete(gone)
  }

  // Kept in `floods` too, for an account that starts listening only once the room is open
  _onWriterRefused(key, reason) {
    if (this.room.closing || !this.room.base?.activeWriters?.has(b4a.from(key, 'hex'))) return
    this._stopWriterCore(key).catch(noop)
    return this._whoseWriter(key).then((identity) => {
      const info = { key, reason, identity }
      this.room.floods.set(key, info)
      this.room.emit('writer-flooding', info)
    })
  }

  async _whoseWriter(key) {
    const writer = b4a.from(key, 'hex')
    try {
      const view = this.room.base.view
      const record =
        (await readRow(view, '@capy/claims', { key: writer })) ||
        (await view.get('@capy/writers', { key: writer }))
      return record?.identity ? b4a.toString(record.identity, 'hex') : null
    } catch {
      return null
    }
  }

  async _stopWriterCore(key) {
    const writer = this.room.base?.activeWriters?.get(b4a.from(key, 'hex'))
    const core = writer?.core
    if (!core || core.writable) return
    writer.range?.destroy()
    core.setActive(false)
    // Only unapplied blocks are cleared: nodes still reference the applied ones
    if (core.length > writer.length) {
      const blocks = await core.count(writer.length, core.length)
      await core.clear(writer.length, core.length)
      this.room.clips._giveBack({ main: Math.round((blocks * core.byteLength) / core.length) })
    }
  }
}
