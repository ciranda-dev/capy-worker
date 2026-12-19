const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { fitsOn } = require('./bigfiles')
const { cleanName } = require('./files')
const { isClipId } = require('./rules')
const { WholeFile } = require('./shred')

// Calls this device records, on this device only: <dir>/<id>/ holds the WebM the window
// sends in pieces as the call goes, and meta.json. Log out and erase removes the identity's folder
// (main.js dataDirs), leaving a room removes that room's recordings
const META = 'meta.json'
const NOT_FOUND = 'Recording not found'

class Recordings {
  constructor(dir, { statfs } = {}) {
    this.dir = dir
    this.statfs = statfs
    this.open = new Map() // id -> { meta, chain, full, left }, while the window records it
    this.ending = new Map() // room/id -> the end under way
  }

  recordingIn(roomId) {
    return [...this.open.values()].some((rec) => rec.meta.roomId === roomId && !rec.left)
  }

  async start({ roomId, callId, offset, name }) {
    if (this.recordingIn(roomId)) throw new Error('You are recording this call already')
    const at = Date.now()
    const id = String(at).padStart(15, '0') + '-' + b4a.toString(crypto.randomBytes(4), 'hex')
    const meta = { id, roomId, callId, offset, name: webmName(name), at, ended: false }
    // in the map before the first await, so a second start for the room is refused
    const rec = { meta, chain: this._create(meta), full: false, left: false }
    this.open.set(id, rec)
    try {
      await rec.chain
    } catch (err) {
      this.open.delete(id)
      throw err
    }
    return this._view(meta)
  }

  // Resolves false, and takes no more pieces, once the disk is down to its spare
  append(roomId, id, data) {
    const rec = this._opened(roomId, id)
    return this._queue(rec, async () => {
      if (rec.full) return false
      try {
        await this._fits(data.byteLength)
      } catch {
        rec.full = true
        return false
      }
      await fs.promises.appendFile(this._file(rec.meta), data)
      return true
    })
  }

  // A recording left open by a crash ends here too. Two ends of one recording at once (the page's
  // Stop and an attach) are the same end
  end(roomId, id) {
    const key = roomId + '/' + id
    if (!this.ending.has(key)) {
      this.ending.set(
        key,
        this._end(roomId, id).finally(() => this.ending.delete(key))
      )
    }
    return this.ending.get(key)
  }

  async _end(roomId, id) {
    const rec = this.open.get(id)
    if (rec && rec.meta.roomId === roomId) {
      await rec.chain
      this.open.delete(id)
    }
    const meta = await this._meta(roomId, id)
    if (!meta.ended) {
      meta.ended = true
      await this._saveMeta(meta)
    }
    return this._view(meta)
  }

  // Its call was left: it no longer counts as recording, while the pieces the window still sends
  // until its 'recording-end' are written, in order, before it ends
  leave(roomId) {
    for (const rec of this.open.values()) {
      if (rec.meta.roomId === roomId) rec.left = true
    }
  }

  // The window that records went away (a reload, a crash, a window opened again): nothing more
  // comes, so every recording ends here and is offered again. Resolves the rooms they were in, and
  // why any end failed: one failing never keeps the others open
  async endAll() {
    const rooms = new Set()
    const failed = []
    for (const { meta } of [...this.open.values()]) {
      rooms.add(meta.roomId)
      try {
        await this.end(meta.roomId, meta.id)
      } catch (err) {
        if (err.message !== NOT_FOUND) failed.push(`${meta.id}: ${err.message}`)
      }
    }
    return { rooms, failed }
  }

  async save(roomId, id, to) {
    if (this.open.has(id)) throw new Error('Stop the recording first')
    const recording = await this.get(roomId, id)
    await fitsOn(path.dirname(to), recording.size, { tree: false, statfs: this.statfs })
    await fs.promises.copyFile(recording.path, to)
  }

  async discard(roomId, id) {
    await this._meta(roomId, id)
    const rec = this.open.get(id)
    if (rec) {
      this.open.delete(id)
      await rec.chain
    }
    await fs.promises.rm(path.join(this.dir, id), { recursive: true, force: true })
  }

  async purgeRoom(roomId) {
    for (const recording of await this.list()) {
      if (recording.roomId === roomId) await this.discard(roomId, recording.id)
    }
  }

  // Every recording here, the oldest first, those a crash left unended too
  async list() {
    const ids = await fs.promises.readdir(this.dir).catch(() => [])
    const out = []
    for (const id of ids.sort()) {
      const recording = await this._read(id)
        .then((meta) => this._view(meta))
        .catch(() => null)
      if (recording) out.push(recording)
    }
    return out
  }

  async get(roomId, id) {
    return this._view(await this._meta(roomId, id))
  }

  async _create(meta) {
    await fs.promises.mkdir(this.dir, { recursive: true })
    await this._fits(0)
    await this._saveMeta(meta)
    await fs.promises.writeFile(this._file(meta), b4a.alloc(0), { mode: 0o600 })
  }

  _queue(rec, fn) {
    const next = rec.chain.then(fn)
    rec.chain = next.catch(noop)
    return next
  }

  _opened(roomId, id) {
    const rec = this.open.get(id)
    if (!rec || rec.meta.roomId !== roomId) throw new Error(NOT_FOUND)
    return rec
  }

  async _meta(roomId, id) {
    const meta = await this._read(id).catch(() => null)
    if (!meta || meta.roomId !== roomId) throw new Error(NOT_FOUND)
    return meta
  }

  async _read(id) {
    if (!isClipId(id)) throw new Error(NOT_FOUND)
    return JSON.parse(await fs.promises.readFile(path.join(this.dir, id, META), 'utf8'))
  }

  _saveMeta(meta) {
    return new WholeFile(path.join(this.dir, meta.id, META), () => JSON.stringify(meta)).save()
  }

  _fits(bytes) {
    return fitsOn(this.dir, bytes, { tree: false, statfs: this.statfs })
  }

  _file(meta) {
    return path.join(this.dir, meta.id, meta.name)
  }

  async _view({ id, roomId, name, callId, offset, at, ended }) {
    const file = this._file({ id, name })
    const { size } = await fs.promises.stat(file)
    return { id, roomId, name, path: file, size, callId, offset, at, ended }
  }
}

function webmName(name) {
  return (cleanName(name).replace(/\.webm$/i, '') || 'file') + '.webm'
}

function noop() {}

module.exports = { Recordings }
