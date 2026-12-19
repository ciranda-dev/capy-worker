// Your own pictures for the background in calls (the window's @ciranda/backdrop): up to
// three per identity, on this device only, in app-storage/backgrounds/<identity>/ (never in the
// account, never replicated, never in a bug report), which Log out and erase removes with the
// identity's other folders (erase.js, through main.js's dataDirs). Main's open dialog gives the
// window a path, the window passes it here, and the file is read once: decoded, cropped to 16:9,
// made at most 1280 × 720 and encoded again as WebP (workers/backgrounds.js, bare-media), so
// nothing of the original file (its metadata, its place, its size) is kept. The window gets a
// small thumbnail of each over the pipe, and the picture when an effect draws it.
//
// The encoder is handed in (encode(path) → { picture, thumb }, WebP bytes): bare-media is a
// native addon, so it lives outside workers/lib as previews.js does.
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { WholeFile } = require('./shred')

const MAX = 3 // pictures of your own (design-1.0.20/background-effects.md §3)
const MAX_FILE = 64 * 1024 * 1024 // a picture larger than this isn't read
const INDEX = 'backgrounds.json'
const ID = /^[0-9a-f]{16}$/
const WIDTH = 1280
const HEIGHT = 720

// The centre of a picture cut to 16:9, in whole pixels: { left, top, width, height }
function cover(width, height) {
  if (width * HEIGHT > height * WIDTH) {
    const w = Math.max(1, Math.round((height * WIDTH) / HEIGHT))
    return { left: Math.floor((width - w) / 2), top: 0, width: w, height }
  }
  const h = Math.max(1, Math.round((width * HEIGHT) / WIDTH))
  return { left: 0, top: Math.floor((height - h) / 2), width, height: h }
}

class Backgrounds {
  // dir: this identity's folder; encode(path) → { picture, thumb }, or null where pictures can't
  // be read (a phone build without bare-media): adding one then says it's unreadable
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
    } catch {} // none yet, or one that can't be read: none
    this.index = list
      .filter((item) => item && ID.test(item.id) && Number.isSafeInteger(item.at))
      .slice(0, MAX)
      .map(({ id, at }) => ({ id, at }))
    return this.index
  }

  // [{ id, at, thumb }] (thumb: base64 WebP), oldest first; one whose files went is left out
  async list() {
    const out = []
    for (const { id, at } of await this._load()) {
      const thumb = await fs.promises.readFile(this._path(id, 'thumb')).catch(() => null)
      if (thumb) out.push({ id, at, thumb: b4a.toString(thumb, 'base64') })
    }
    return out
  }

  // A picture from the path main's dialog gave → { id } or { error: 'full' | 'unreadable' }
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

  // The picture's WebP as base64, or null
  async get(id) {
    if (!ID.test(id) || !(await this._load()).some((item) => item.id === id)) return null
    const bytes = await fs.promises.readFile(this._path(id, 'picture')).catch(() => null)
    return bytes ? b4a.toString(bytes, 'base64') : null
  }

  // Gone from this device: its files deleted (plain files: the disk has the space back at once)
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
