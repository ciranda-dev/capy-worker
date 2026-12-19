const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { WholeFile } = require('@ciranda/tombstone')

const MAX = 3
const MAX_FILE = 64 * 1024 * 1024
const INDEX = 'backgrounds.json'
const ID = /^[0-9a-f]{16}$/
const WIDTH = 1280
const HEIGHT = 720

function cover(width, height) {
  if (width * HEIGHT > height * WIDTH) {
    const w = Math.max(1, Math.round((height * WIDTH) / HEIGHT))
    return { left: Math.floor((width - w) / 2), top: 0, width: w, height }
  }
  const h = Math.max(1, Math.round((width * HEIGHT) / WIDTH))
  return { left: 0, top: Math.floor((height - h) / 2), width, height: h }
}

class Backgrounds {
  constructor(dir, { encode = null, now = Date.now, maxFile = MAX_FILE } = {}) {
    this.dir = dir
    this.encode = encode
    this.now = now
    this.maxFile = maxFile
    this.index = null
    this.file = new WholeFile(path.join(dir, INDEX), () => JSON.stringify(this.index))
  }

  async _load() {
    if (this.index) return this.index
    let list = []
    try {
      const data = JSON.parse(await fs.promises.readFile(path.join(this.dir, INDEX), 'utf8'))
      if (Array.isArray(data)) list = data
    } catch {}
    this.index = list
      .filter((item) => item && ID.test(item.id) && Number.isSafeInteger(item.at))
      .slice(0, MAX)
      .map(({ id, at }) => ({ id, at }))
    return this.index
  }

  async list() {
    const out = []
    for (const { id, at } of await this._load()) {
      const thumb = await fs.promises.readFile(this._path(id, 'thumb')).catch(() => null)
      if (thumb) out.push({ id, at, thumb: b4a.toString(thumb, 'base64') })
    }
    return out
  }

  async add(file) {
    const index = await this._load()
    if (index.length >= MAX) return { error: 'full' }
    // a path on this computer, never an address (bare-media's read would fetch one)
    if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('://')) {
      return { error: 'unreadable' }
    }
    let made
    try {
      const stat = await fs.promises.stat(file)
      if (!stat.isFile() || stat.size > this.maxFile || !this.encode) return { error: 'unreadable' }
      made = await this.encode(file)
    } catch {
      return { error: 'unreadable' }
    }
    if (!made || !(made.picture instanceof Uint8Array) || !(made.thumb instanceof Uint8Array)) {
      return { error: 'unreadable' }
    }
    const id = b4a.toString(crypto.randomBytes(8), 'hex')
    await fs.promises.mkdir(this.dir, { recursive: true })
    await fs.promises.writeFile(this._path(id, 'picture'), made.picture, { mode: 0o600 })
    await fs.promises.writeFile(this._path(id, 'thumb'), made.thumb, { mode: 0o600 })
    index.push({ id, at: this.now() })
    await this.file.save()
    return { id }
  }

  async get(id) {
    if (!ID.test(id) || !(await this._load()).some((item) => item.id === id)) return null
    const bytes = await fs.promises.readFile(this._path(id, 'picture')).catch(() => null)
    return bytes ? b4a.toString(bytes, 'base64') : null
  }

  async remove(id) {
    const index = await this._load()
    const at = index.findIndex((item) => item.id === id)
    if (!ID.test(id) || at < 0) return false
    index.splice(at, 1)
    await this.file.save()
    await fs.promises.rm(this._path(id, 'picture'), { force: true })
    await fs.promises.rm(this._path(id, 'thumb'), { force: true })
    return true
  }

  _path(id, kind) {
    return path.join(this.dir, id + (kind === 'thumb' ? '.thumb.webp' : '.webp'))
  }
}

module.exports = { Backgrounds, cover, MAX, MAX_FILE, WIDTH, HEIGHT }
