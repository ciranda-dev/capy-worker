const fs = require('fs')
const path = require('path')

const ID = /^[0-9a-z-]{1,64}$/
const CORE = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/
const MAX_CORES = 64

class Cleared {
  constructor(file = null) {
    this.file = file
    this.ids = new Map()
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
    const cleared = saved?.cleared && typeof saved.cleared === 'object' ? saved.cleared : {}
    for (const [id, cores] of Object.entries(cleared)) {
      if (!ID.test(id) || !Array.isArray(cores)) continue
      this.ids.set(
        id,
        cores.filter((key) => typeof key === 'string' && CORE.test(key))
      )
    }
  }

  has(id) {
    return this.ids.has(id)
  }

  hasCore(key) {
    for (const cores of this.ids.values()) if (cores.includes(key)) return true
    return false
  }

  add(id, cores) {
    const keys = [...new Set(cores)].filter((key) => CORE.test(key)).slice(0, MAX_CORES)
    this.ids.set(id, keys)
    return this._save()
  }

  delete(ids) {
    let changed = false
    for (const id of ids) changed = this.ids.delete(id) || changed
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
    const data = JSON.stringify({ v: 1, cleared: Object.fromEntries(this.ids) })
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

module.exports = { Cleared }
