const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { fitsOn } = require('./bigfiles')
const { cleanName } = require('./files')
const { isClipId } = require('./rules')
const { WholeFile } = require('@ciranda/tombstone')

const META = 'meta.json'
const NOT_FOUND = 'Recording not found'

class Recordings {
  constructor(dir, { statfs } = {}) {
    this.dir = dir
    this.statfs = statfs
    this.open = new Map()
    this.ending = new Map()
  }

  recordingIn(roomId, source = null) {
    return [...this.open.values()].some(
      ({ meta, left }) =>
        meta.roomId === roomId && !left && (source === null || meta.source === source)
    )
  }

  async start({ roomId, callId, offset, name, source = 'call', host = null }) {
    if (this.recordingIn(roomId, source)) throw new Error('You are recording this call already')
    const at = Date.now()
    const id = String(at).padStart(15, '0') + '-' + b4a.toString(crypto.randomBytes(4), 'hex')
    const meta = {
      id,
      roomId,
      callId,
      offset,
      name: webmName(name),
      at,
      ended: false,
      source,
      host
    }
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

  leave(roomId) {
    for (const rec of this.open.values()) {
      if (rec.meta.roomId === roomId) rec.left = true
    }
  }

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

  // one from before studio takes says no source: it is of the call
  async _view({ id, roomId, name, callId, offset, at, ended, source = 'call', host = null }) {
    const file = this._file({ id, name })
    const { size } = await fs.promises.stat(file)
    return { id, roomId, name, path: file, size, callId, offset, at, ended, source, host }
  }
}

function webmName(name) {
  return (cleanName(name).replace(/\.webm$/i, '') || 'file') + '.webm'
}

function noop() {}

module.exports = { Recordings }
