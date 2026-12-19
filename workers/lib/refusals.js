const fs = require('fs')
const path = require('path')

const HEX = /^[0-9a-f]{64}$/
const MAX = 1000

class Refusals {
  constructor(file = null) {
    this.file = file
    this.keys = new Map()
    this._writing = Promise.resolve()
    this._queued = null
  }

  async load() {
    if (!this.file) return
    let saved = null
    try {
      saved = JSON.parse(await fs.promises.readFile(this.file, 'utf8'))
    } catch {
      return
    }
    const refused = saved?.refused && typeof saved.refused === 'object' ? saved.refused : {}
    for (const [key, entry] of Object.entries(refused)) {
      if (this.keys.size >= MAX) break
      if (!HEX.test(key) || entry?.reason !== 'flooding') continue
      if (Number.isSafeInteger(entry.at)) this.keys.set(key, { reason: 'flooding', at: entry.at })
    }
  }

  has(key) {
    return this.keys.has(key)
  }

  list() {
    return [...this.keys.keys()]
  }

  add(key, at = Date.now()) {
    if (!HEX.test(key) || this.keys.has(key)) return Promise.resolve()
    while (this.keys.size >= MAX) this.keys.delete(this.keys.keys().next().value)
    this.keys.set(key, { reason: 'flooding', at })
    return this._save()
  }

  delete(keys) {
    let changed = false
    for (const key of keys) changed = this.keys.delete(key) || changed
    return changed ? this._save() : Promise.resolve()
  }

  _save() {
    if (!this.file) return Promise.resolve()
    if (!this._queued) {
      this._queued = this._writing.then(() => {
        this._queued = null
        return this._write()
      })
      this._writing = this._queued.catch(noop)
    }
    return this._queued
  }

  async _write() {
    const data = JSON.stringify({ v: 1, refused: Object.fromEntries(this.keys) })
    const temp = this.file + '.tmp'
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true })
    await fs.promises.writeFile(temp, data, { mode: 0o600 })
    await fs.promises.rename(temp, this.file)
  }

  async close() {
    await this._writing
  }
}

function noop() {}

module.exports = { Refusals, MAX }
