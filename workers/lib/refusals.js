const fs = require('fs')
const path = require('path')

// The writers of a room this device refused as a flood (guard.js), kept per room in a
// small file of this device's that nothing replicates, next to the files it freed up (cleared.js),
// so the refusal lasts a restart: at the next open the room's judged store starts with them refused
// (refuse.js), Autobase stops each at its first block, and the person is shown again. Only writer
// keys (hex), the reason ('flooding') and when; a block Autobase can't link needs no file, since
// the same block is refused again as it's read. A writer the room took out (a ban, a leave) goes
// from the list. Memory only without a file (a secure room, which keeps nothing but its chat, or
// a test)

const HEX = /^[0-9a-f]{64}$/ // a writer's key
const MAX = 1000 // writers one room keeps refused here: the oldest go first past it

class Refusals {
  constructor(file = null) {
    this.file = file
    this.keys = new Map() // writer key (hex) -> { reason: 'flooding', at }
    this._writing = Promise.resolve()
    this._queued = null
  }

  async load() {
    if (!this.file) return
    let saved = null
    try {
      saved = JSON.parse(await fs.promises.readFile(this.file, 'utf8'))
    } catch {
      return // none yet, or one that can't be read: nobody is refused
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

  // A writer refused here as a flood. Resolves once it's on disk
  add(key, at = Date.now()) {
    if (!HEX.test(key) || this.keys.has(key)) return Promise.resolve()
    while (this.keys.size >= MAX) this.keys.delete(this.keys.keys().next().value)
    this.keys.set(key, { reason: 'flooding', at })
    return this._save()
  }

  // Writers the room took out: off the list
  delete(keys) {
    let changed = false
    for (const key of keys) changed = this.keys.delete(key) || changed
    return changed ? this._save() : Promise.resolve()
  }

  // Writes are serialized, and one waiting picks up every change made before it starts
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
