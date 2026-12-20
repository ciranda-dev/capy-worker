const { performance } = require('perf_hooks')
const fs = require('fs')
const path = require('path')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const idEnc = require('hypercore-id-encoding')
const getMimeType = require('get-mime-type')
const { createHash } = require('crypto')
const busy = require('./busy')

const { TEXT, COUNT, BYTES, UNSEEN } = require('./limits')
const MAX_FILE = BYTES.olderFile
const SEND_FILE = BYTES.file
const MAX_CLIP = BYTES.clip
const MAX_BIG_FILE = BYTES.bigFile
const SEND_SIZE = sizeText(SEND_FILE)
const ALONE = `A file over ${SEND_SIZE} goes in a message of its own`
const CLIP_FULL = `A video or voice message can be up to ${sizeText(MAX_CLIP)}`
const MAX_FILES = COUNT.filesPerMessage
const MAX_NAME = TEXT.fileName.max
const MAX_TEXT = TEXT.message.max
const MAX_CHUNK_BASE64 = 1400000
const MAX_PREVIEW = 96 * 1024
const MAX_KEPT = 20 * 1024 * 1024
const MAX_SIDE = 20000
const MAX_DURATION = 24 * 60 * 60
const PROGRESS_EVERY = 256 * 1024
const PROGRESS_WAIT = 250
const HASH = /^[0-9a-f]{64}$/
const UPLOAD_ID = /^[0-9a-f]{32}$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
const TYPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/
const PREVIEW = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/
const UNKNOWN = 'application/octet-stream'

class Uploads {
  constructor(blobs, { encrypted = false, big = false } = {}) {
    this.blobs = blobs
    this.encrypted = encrypted
    this.big = big
    this.open = new Map()
    this.reading = new Map()
  }

  async fromPath(filePath, opts = {}) {
    return busy.during('upload', this._fromPath(filePath, opts))
  }

  async _fromPath(filePath, { onProgress = () => {}, id = null } = {}) {
    const stat = await fs.promises.stat(filePath)
    if (!stat.isFile()) throw new Error('Only files can be shared')
    if (!this.big && stat.size > SEND_FILE) throw new Error(`A file must be at most ${SEND_SIZE}`)
    const name = cleanName(path.basename(filePath))
    const rs = fs.createReadStream(filePath)
    const ws = this.blobs.createWriteStream()
    if (id !== null) this.reading.set(id, rs)
    const hash = this.big ? createHash('sha256') : null
    let read = 0
    let told = 0
    let toldAt = -Infinity
    rs.on('data', (data) => {
      read += data.byteLength
      if (hash) hash.update(data)
      const now = performance.now()
      if (read < stat.size && (read - told < PROGRESS_EVERY || now - toldAt < PROGRESS_WAIT)) return
      told = read
      toldAt = now
      onProgress(read)
    })
    try {
      await new Promise((resolve, reject) => {
        ws.on('error', reject)
        rs.on('error', reject)
        rs.on('close', () => {
          if (rs.cancelled) reject(new Error('The file was cancelled'))
        })
        ws.on('close', resolve)
        rs.pipe(ws)
      })
    } catch (err) {
      ws.destroy()
      throw err
    } finally {
      if (this.reading.get(id) === rs) this.reading.delete(id)
    }
    const file = { name, type: cleanType(getMimeType(name)), size: read, blob: this._ref(ws.id) }
    if (hash) file.hash = b4a.toString(hash.digest(), 'hex')
    return file
  }

  _ref(id) {
    const blob = { key: idEnc.normalize(this.blobs.core.key), ...id }
    if (this.encrypted) blob.encrypted = true
    return blob
  }

  start({ name, type, size }) {
    const id = b4a.toString(crypto.randomBytes(16), 'hex')
    const kept = size <= MAX_KEPT ? [] : null
    const release = busy.hold('upload')
    const upload = {
      ws: this.blobs.createWriteStream(),
      name,
      type,
      size,
      written: 0,
      kept,
      release
    }
    upload.error = null
    // report a failed write on the next piece: an unhandled 'error' stops the Bare worker
    upload.ws.on('error', (err) => {
      upload.error = err
    })
    this.open.set(id, upload)
    return id
  }

  async write(id, data) {
    const upload = this._get(id)
    this._failed(id, upload)
    if (upload.written + data.byteLength > upload.size) {
      this.abort(id)
      throw new Error('More bytes than the file said it had')
    }
    upload.written += data.byteLength
    if (upload.kept) upload.kept.push(data)
    const size = this.blobs.blockSize
    let drained = true
    for (let at = 0; at < data.byteLength; at += size) {
      drained = upload.ws.write(data.subarray(at, at + size))
    }
    if (!drained) {
      await new Promise((resolve) => {
        upload.ws.once('drain', resolve)
        upload.ws.once('close', resolve)
      })
      this._failed(id, upload)
    }
    return upload.written
  }

  async end(id) {
    const upload = this._get(id)
    this._failed(id, upload)
    this.open.delete(id)
    upload.release()
    if (upload.written !== upload.size) {
      upload.ws.destroy()
      throw new Error('The file ended before all its bytes came')
    }
    upload.ws.end()
    await new Promise((resolve, reject) => {
      upload.ws.once('close', resolve)
      upload.ws.once('error', reject)
    })
    return {
      name: upload.name,
      type: upload.type,
      size: upload.size,
      blob: this._ref(upload.ws.id),
      bytes: upload.kept ? b4a.concat(upload.kept) : null
    }
  }

  cancel(id) {
    const rs = this.reading.get(id)
    if (!rs) return false
    rs.cancelled = true
    rs.destroy()
    return true
  }

  abort(id) {
    const upload = this.open.get(id)
    if (!upload) return
    this.open.delete(id)
    upload.release()
    upload.ws.destroy()
  }

  close() {
    for (const id of [...this.open.keys()]) this.abort(id)
    for (const id of [...this.reading.keys()]) this.cancel(id)
  }

  _failed(id, upload) {
    if (!upload.error) return
    this.abort(id)
    throw upload.error
  }

  _get(id) {
    const upload = this.open.get(id)
    if (!upload) throw new Error('No file is being sent with that id')
    return upload
  }
}

// strip bidi overrides so a name like 'invoice(RLO)fdp.exe' can't pass as a pdf
function cleanName(name) {
  if (typeof name !== 'string') return 'file'
  const base = name.split(/[/\\]/).pop()
  const clean = base.replace(UNSEEN, '').trim()
  if (!clean || clean === '.' || clean === '..') return 'file'
  return [...clean].slice(0, MAX_NAME).join('')
}

function cleanType(type) {
  if (typeof type !== 'string') return UNKNOWN
  const lower = type.toLowerCase().split(';')[0].trim()
  return lower.length <= 100 && TYPE.test(lower) ? lower : UNKNOWN
}

function isSize(value, max) {
  return Number.isInteger(value) && value >= 0 && value <= max
}

function isPreview(value) {
  return typeof value === 'string' && value.length <= MAX_PREVIEW && PREVIEW.test(value)
}

function isBlob(blob) {
  if (!blob || typeof blob !== 'object' || typeof blob.key !== 'string') return false
  if (blob.encrypted !== undefined && blob.encrypted !== true) return false
  try {
    idEnc.decode(blob.key)
  } catch {
    return false
  }
  return ['blockOffset', 'blockLength', 'byteOffset', 'byteLength'].every((field) =>
    isSize(blob[field], Number.MAX_SAFE_INTEGER)
  )
}

function blobOf(blob) {
  const { key, blockOffset, blockLength, byteOffset, byteLength, encrypted } = blob
  return { key, blockOffset, blockLength, byteOffset, byteLength, ...(encrypted && { encrypted }) }
}

function mediaOf(found) {
  const media = {}
  if (isSize(found?.width, MAX_SIDE) && isSize(found?.height, MAX_SIDE) && found.width > 0) {
    media.width = found.width
    media.height = found.height
  }
  if (
    typeof found?.duration === 'number' &&
    found.duration >= 0 &&
    found.duration <= MAX_DURATION
  ) {
    media.duration = found.duration
  }
  if (isPreview(found?.preview)) media.preview = found.preview
  return media
}

function fileStart({ name, mime, size }) {
  if (!isSize(size, SEND_FILE)) throw new Error(`A file must be at most ${SEND_SIZE}`)
  return { name: cleanName(name), type: cleanType(mime), size }
}

function fileChunk({ uploadId, data }) {
  if (!isUploadId(uploadId)) throw new Error('uploadId must be an upload id')
  if (
    typeof data !== 'string' ||
    data.length === 0 ||
    data.length > MAX_CHUNK_BASE64 ||
    data.length % 4 !== 0 ||
    !BASE64.test(data)
  ) {
    throw new Error('data must be a base64 piece of a file')
  }
  return { uploadId, data: b4a.from(data, 'base64') }
}

function bigBox(caption, file) {
  const line = `📎 ${cleanName(file?.name)}, ${sizeText(file?.size)}: a big file, which Capy 1.0.8 or later downloads`
  return { text: caption ? caption + '\n\n' + line : line, caption, big: file }
}

function boxOf(content) {
  if (typeof content.caption !== 'string' || !content.big) return content
  return { text: content.caption, files: [content.big] }
}

function sizeText(bytes) {
  const gb = (Number(bytes) || 0) / 1e9
  if (gb >= 1000) return (gb / 1000).toFixed(1) + ' TB'
  return gb >= 1 ? gb.toFixed(1) + ' GB' : Math.round(gb * 1000) + ' MB'
}

function hashOf(file) {
  return typeof file?.hash === 'string' && HASH.test(file.hash) ? file.hash : null
}

function isUploadId(uploadId) {
  return typeof uploadId === 'string' && UPLOAD_ID.test(uploadId)
}

function filePathOf({ path: filePath }) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || filePath.length > 4096) {
    throw new Error('path must be the absolute path of a file')
  }
  return filePath
}

function filesMessage({ text = '', files }) {
  if (typeof text !== 'string' || text.length > MAX_TEXT) {
    throw new Error(`text must be at most ${MAX_TEXT} characters`)
  }
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_FILES) {
    throw new Error(`A message shares 1 to ${MAX_FILES} files`)
  }
  if (files.length > 1 && files.some((file) => file?.size > SEND_FILE)) throw new Error(ALONE)
  return {
    text: text.trim(),
    files: files.map((file) => {
      if (!file || !isSize(file.size, MAX_BIG_FILE) || !isBlob(file.blob)) {
        throw new Error('Each file needs its size and where its bytes are')
      }
      if (file.blob.byteLength !== file.size) throw new Error("A file's bytes don't match its size")
      if (file.preview !== undefined && !isPreview(file.preview)) {
        throw new Error('A preview must be a small WebP, JPEG or PNG data: URL')
      }
      if (file.hash !== undefined && !(typeof file.hash === 'string' && HASH.test(file.hash))) {
        throw new Error("A file's hash must be its SHA-256 as hex")
      }
      return {
        name: cleanName(file.name),
        type: cleanType(file.type),
        size: file.size,
        blob: blobOf(file.blob),
        ...(file.hash && { hash: file.hash }),
        ...mediaOf(file)
      }
    })
  }
}

function filesView(files, { big = false } = {}) {
  if (!Array.isArray(files)) return []
  if (big) {
    const file = files[0]
    return [
      {
        name: cleanName(file?.name),
        type: cleanType(file?.type),
        size: isSize(file?.size, MAX_BIG_FILE) ? file.size : 0,
        big: true
      }
    ]
  }
  return files.slice(0, MAX_FILES).map((file) => ({
    name: cleanName(file?.name),
    type: cleanType(file?.type),
    size: isSize(file?.size, MAX_FILE) ? file.size : 0,
    ...mediaOf(file)
  }))
}

module.exports = {
  MAX_FILE,
  SEND_FILE,
  SEND_SIZE,
  MAX_CLIP,
  MAX_BIG_FILE,
  MAX_FILES,
  ALONE,
  CLIP_FULL,
  Uploads,
  cleanName,
  cleanType,
  bigBox,
  boxOf,
  hashOf,
  isBlob,
  isUploadId,
  mediaOf,
  fileStart,
  fileChunk,
  filePathOf,
  filesMessage,
  filesView
}
