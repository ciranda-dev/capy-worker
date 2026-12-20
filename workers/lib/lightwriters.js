const { performance } = require('perf_hooks')
const { readRow } = require('./rows')
const b4a = require('b4a')

const EVERY = 200
const TRIES = 100
const MAX = 32
const PER_PERSON = 4
const LOOK = 1000

const noop = () => {}
const hexOf = (key) => b4a.toString(key, 'hex')

class LightWriters {
  constructor(
    base,
    store,
    {
      signed,
      refused = () => false,
      every = EVERY,
      tries = TRIES,
      max = MAX,
      perPerson = PER_PERSON,
      look = LOOK
    }
  ) {
    this.base = base
    this.store = store
    this.signed = signed
    this.refused = refused
    this.every = every
    this.tries = tries
    this.max = max
    this.perPerson = perPerson
    this.look = look
    this.held = new Map()
    this.closed = false
    this.hints = 0
    this.acks = 0
    this._looking = false
    this._dirty = false
    this._lastLook = -Infinity
    this._timer = null
    this._sleeps = new Set()
  }

  update() {
    if (this.closed || this._timer) return
    const wait = Math.max(0, this._lastLook + this.look - performance.now())
    this._timer = setTimeout(() => {
      this._timer = null
      this._look().catch(noop)
    }, wait)
    if (this._timer.unref) this._timer.unref()
  }

  keys() {
    return [...this.held.keys()]
  }

  async _look() {
    if (this._looking) {
      this._dirty = true
      return
    }
    this._looking = true
    this._lastLook = performance.now()
    try {
      const want = await this.candidates()
      for (const hex of this.keys()) if (!want.has(hex)) await this._drop(hex)
      for (const [hex, key] of want) if (!this.closed && !this.held.has(hex)) this._hold(hex, key)
    } finally {
      this._looking = false
      if (this._dirty) {
        this._dirty = false
        this.update()
      }
    }
  }

  async candidates() {
    const want = new Map()
    if (this.closed) return want
    const { base } = this
    const view = base.view
    const own = base.local.key
    const people = new Map()
    for await (const writer of view.find('@capy/writers', {})) {
      if (want.size >= this.max) break
      if (!writer.identity || b4a.equals(writer.key, own)) continue
      const hex = hexOf(writer.key)
      const person = hexOf(writer.identity)
      const theirs = people.get(person) || 0
      if (theirs >= this.perPerson || this.refused(hex)) continue
      if (await readRow(view, '@capy/claims', { key: writer.key })) continue
      const info = await base.system.get(writer.key)
      if (!info || info.isRemoved || info.isIndexer) continue
      if (!(await this.signed(view, writer))) continue
      people.set(person, theirs + 1)
      want.set(hex, writer.key)
    }
    return want
  }

  _hold(hex, key) {
    const core = this.store.get({ key })
    const entry = { key, hex, core, waking: false, last: -Infinity, onappend: null }
    entry.onappend = () => this._wake(entry).catch(noop)
    core.on('append', entry.onappend)
    this.held.set(hex, entry)
    core.ready().then(entry.onappend, noop)
  }

  async _drop(hex) {
    const entry = this.held.get(hex)
    this.held.delete(hex)
    entry.core.removeListener('append', entry.onappend)
    await entry.core.close()
  }

  _holds(entry) {
    return !this.closed && this.held.get(entry.hex) === entry && !this.refused(entry.hex)
  }

  async _wake(entry) {
    if (entry.waking) return
    entry.waking = true
    try {
      for (let i = 0; i < this.tries; i++) {
        const wait = entry.last + this.every - performance.now()
        if (wait > 0) await this._sleep(wait)
        if (!this._holds(entry)) return
        const info = await this.base.system.get(entry.key)
        const length = entry.core.length
        if (!this._holds(entry) || !info || info.isRemoved || info.length >= length) return
        entry.last = performance.now()
        this.base.hintWakeup([{ key: entry.key, length }])
        this.hints++
        if (!this.base.isIndexer) continue
        await this.base.ack()
        this.acks++
      }
    } finally {
      entry.waking = false
    }
  }

  _sleep(ms) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this._sleeps.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      if (timer.unref) timer.unref()
      this._sleeps.add(done)
    })
  }

  async close() {
    this.closed = true
    clearTimeout(this._timer)
    this._timer = null
    for (const done of [...this._sleeps]) done()
    for (const hex of this.keys()) await this._drop(hex)
  }
}

module.exports = { LightWriters, EVERY, TRIES, MAX, PER_PERSON, LOOK }
