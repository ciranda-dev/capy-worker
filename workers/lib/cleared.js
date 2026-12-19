const fs = require('fs')
const path = require('path')

// "Free up space on this device" (the Remove from this device, Keet's Clear cache) that
// lasts: the messages whose files this device cleared, each with the cores they were in,
// kept per room in a small file of this device's that nothing replicates. While a message is
// on it, nothing here fetches its files again (no links for the view, the blob server doesn't
// serve its own core), after a restart too, until the person asks for them back with
// "Download again". Memory only without a file (a test, or a room that keeps no files)

const ID = /^[0-9a-z-]{1,64}$/ // a message's id, as Room makes them
const CORE = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/ // a core's key, as hypercore-id-encoding writes it
const MAX_CORES = 64 // cores one message's files can be in: more than a send makes

class Cleared {
  constructor(file = null) {
    this.file = file
    this.ids = new Map() // message id -> [core keys]
    this._writing = Promise.resolve()
    this._queued = null
  }

  async load() {
    if (!this.file) return
    let saved = null
    try {
      saved = JSON.parse(await fs.promises.readFile(this.file, 'utf8'))
    } catch {
      return // none yet, or one that can't be read: nothing is cleared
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

  // Whether a core holds the files of a message cleared here
  hasCore(key) {
    for (const cores of this.ids.values()) if (cores.includes(key)) return true
    return false
  }

  // A message's files were cleared here, from these cores. Resolves once it's on disk
  add(id, cores) {
    const keys = [...new Set(cores)].filter((key) => CORE.test(key)).slice(0, MAX_CORES)
    this.ids.set(id, keys)
    return this._save()
  }

  // They're back (downloaded again), or the message was deleted: off the list
  delete(ids) {
    let changed = false
    for (const id of ids) changed = this.ids.delete(id) || changed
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
