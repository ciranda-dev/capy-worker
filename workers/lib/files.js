const fs = require('fs')
const path = require('path')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const idEnc = require('hypercore-id-encoding')
const getMimeType = require('get-mime-type')
const { createHash } = require('crypto')
const busy = require('./busy')

// Photos, videos and files in a room, the way the docs store and serve media
// (https://docs.pears.com/p2p/how-to/stream-and-share-media/store-and-serve-large-media-with-hyperblobs/,
// .../stream-stored-video-in-a-peer-to-peer-app/): a file the view picked or dropped comes as
// its path, and the worker streams it off disk into this device's Hyperblobs core
// (`fs.createReadStream(path).pipe(blobs.createWriteStream())`), its type from its name with
// get-mime-type, and keeps `{ key, ...ws.id }`. A file with no path (an image pasted from the
// clipboard) can't be read that way: its bytes come over the pipe in pieces instead (Uploads),
// a deviation from the docs. Then one signed message carries the files — name, type, size,
// blob, and for photos and videos their size and an inline preview, as the docs' photo backup
// keeps one — and the room's blob server hands the view links to them.
// Big files: a file over SEND_FILE, read by its path the same way, streamed, goes in a
// message of its own whose core is a big one (bigfiles.js): no preview, no link from the blob
// server, and it moves only over direct connections, once someone asks for it.

// Sizes are said as people read them, in MB of 10^6 bytes, GB of 10^9 and TB of 10^12. A
// file this device sends is at most SEND_FILE (10 MB since 1.0.15, 25 MB from 1.0.10) in an
// ordinary message, and over it a big one (alone in its message), which since 1.0.15 has no
// cap of its own: the disk's free space is its limit (limits.js BYTES.bigFile). SEND_FILE is the
// most the team's machines carry for a room: an ordinary message's files go to its blind peer,
// which keeps them for members who are offline, and over its blind relay when two devices have no
// direct link; a big file never does. A video or voice message this app records is held to it too
// (MAX_CLIP), since its core goes to the blind peer like a file's. What it takes from others is
// still up to MAX_FILE: the 100 MiB apps before 1.0.8 send, the 100 MB of 1.0.8 and 1.0.9 and the
// 25 MB of 1.0.10 to 1.0.14
const { TEXT, COUNT, BYTES, UNSEEN } = require('./limits') // every limit's number, in one place
const MAX_FILE = BYTES.olderFile // bytes in one file another app shared
const SEND_FILE = BYTES.file // bytes in one file this app shares in an ordinary message
const MAX_CLIP = BYTES.clip // bytes in one video or voice message this app records
const MAX_BIG_FILE = BYTES.bigFile // bytes a size may say: a big file's has no cap of its own
// The sizes the worker's sentences say, from the table, so a sentence never says another
// number than the one it holds to (the window translates each one as it is)
const SEND_SIZE = sizeText(SEND_FILE) // '10 MB'
const ALONE = `A file over ${SEND_SIZE} goes in a message of its own`
const CLIP_FULL = `A video or voice message can be up to ${sizeText(MAX_CLIP)}`
const MAX_FILES = COUNT.filesPerMessage // files in one message
const MAX_NAME = TEXT.fileName.max // characters in a file's name
const MAX_TEXT = TEXT.message.max // the caption, like any message
const MAX_CHUNK_BASE64 = 1400000 // characters: about a megabyte of file in one pipe frame
const MAX_PREVIEW = 96 * 1024 // characters of a preview's data: URL
const MAX_KEPT = 20 * 1024 * 1024 // bytes of a pasted image kept to make its preview
const MAX_SIDE = 20000 // pixels: a photo or a video bigger than this is a broken record
const MAX_DURATION = 24 * 60 * 60 // seconds
const PROGRESS_EVERY = 256 * 1024 // bytes between progress reports of a file read off disk
const PROGRESS_WAIT = 250 // ms between them, at least
const HASH = /^[0-9a-f]{64}$/ // a big file's SHA-256, as hex
const UPLOAD_ID = /^[0-9a-f]{32}$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
const TYPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/
const PREVIEW = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/
const UNKNOWN = 'application/octet-stream'

// Files coming into a room's Hyperblobs core, by path or in pieces. `encrypted`: the core is
// encrypted with the room's key, and the refs say so. `big`: a big file's core,
// which takes one file of any size by its path
class Uploads {
  constructor(blobs, { encrypted = false, big = false } = {}) {
    this.blobs = blobs
    this.encrypted = encrypted
    this.big = big
    this.open = new Map() // upload id -> { ws, size, written, kept }
    this.reading = new Map() // a read off disk's id (the view's ref) -> its read stream
  }

  // The docs' way: a file on disk, streamed into a blob, as fast as the core takes it (pipe's
  // backpressure: the memory it uses stays flat, for a big file too). onProgress(bytes) as it's
  // read, every PROGRESS_EVERY and PROGRESS_WAIT at most; `id` names the read, so cancel(id) can
  // stop it. Resolves with { name, type, size, blob }, and a big file's SHA-256 (`hash`), worked
  // out as it streams (SHA-256 takes up to 2^64 bits, so any size), which its Save checks again
  async fromPath(filePath, opts = {}) {
    return busy.during('upload', this._fromPath(filePath, opts)) // holds the restart
  }

  async _fromPath(filePath, { onProgress = () => {}, id = null } = {}) {
    const stat = await fs.promises.stat(filePath)
    if (!stat.isFile()) throw new Error('Only files can be shared')
    // A big file's core takes any size (its disk's room was checked first, bigfiles.js fits)
    if (!this.big && stat.size > SEND_FILE) throw new Error(`A file must be at most ${SEND_SIZE}`)
    const name = cleanName(path.basename(filePath))
    const rs = fs.createReadStream(filePath)
    const ws = this.blobs.createWriteStream()
    if (id !== null) this.reading.set(id, rs)
    const hash = this.big ? createHash('sha256') : null
    let read = 0
    let told = 0
    let toldAt = 0
    rs.on('data', (data) => {
      read += data.byteLength
      if (hash) hash.update(data)
      const now = Date.now()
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

  // Where a blob is: the core's key and Hyperblobs' id, and whether the core is encrypted
  _ref(id) {
    const blob = { key: idEnc.normalize(this.blobs.core.key), ...id }
    if (this.encrypted) blob.encrypted = true
    return blob
  }

  // A file with no path starts ({ name, type, size }): its bytes will come in pieces.
  // Returns the upload's id
  start({ name, type, size }) {
    const id = b4a.toString(crypto.randomBytes(16), 'hex')
    const kept = size <= MAX_KEPT ? [] : null // small enough to preview from its bytes
    const release = busy.hold('upload') // until it ends or is given up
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
    // A write that fails while the pieces come (the room's core closing, a full disk) is kept
    // for the next piece or the end to say: an 'error' with no listener is thrown, and Bare
    // stops the worker on it
    upload.ws.on('error', (err) => {
      upload.error = err
    })
    this.open.set(id, upload)
    return id
  }

  // One piece, in order; resolves with how many bytes are in so far, once the stream can
  // take more
  async write(id, data) {
    const upload = this._get(id)
    this._failed(id, upload)
    if (upload.written + data.byteLength > upload.size) {
      this.abort(id)
      throw new Error('More bytes than the file said it had')
    }
    upload.written += data.byteLength
    if (upload.kept) upload.kept.push(data)
    // One block per write in a Hyperblobs stream: pieces are cut to its block size, as
    // blobs.put() cuts a buffer
    const size = this.blobs.blockSize
    let drained = true
    for (let at = 0; at < data.byteLength; at += size) {
      drained = upload.ws.write(data.subarray(at, at + size))
    }
    if (!drained) {
      // a stream that failed meanwhile never drains: it closes
      await new Promise((resolve) => {
        upload.ws.once('drain', resolve)
        upload.ws.once('close', resolve)
      })
      this._failed(id, upload)
    }
    return upload.written
  }

  // All of it is in: resolves with { name, type, size, blob, bytes } — bytes kept for a
  // preview, or null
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

  // A read off disk stopped while it runs (a big file's Cancel): fromPath rejects
  cancel(id) {
    const rs = this.reading.get(id)
    if (!rs) return false
    rs.cancelled = true
    rs.destroy()
    return true
  }

  // Given up (removed from the tray, or the view went away): what was written stays unused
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

  // A piece's write failed: the upload is given up, with that error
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

// A name to show and save under: no folders, no control characters, not too long. nor the
// bidirectional marks and overrides that make "invoice\u202Efdp.exe" read "invoiceexe.pdf"
// (limits.cleanName), on every device that shows it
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

// Where a blob's bytes are: a core key and Hyperblobs' id, as the docs share it, and
// `encrypted: true` when the core is encrypted with the room's key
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

// What a preview maker found ({ preview, width, height, duration }), checked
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

// A pasted file that starts: { name, mime, size } (`type` is the pipe message's own)
function fileStart({ name, mime, size }) {
  if (!isSize(size, SEND_FILE)) throw new Error(`A file must be at most ${SEND_SIZE}`)
  return { name: cleanName(name), type: cleanType(mime), size }
}

// A piece of it: base64, at most about a megabyte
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

// What a big file's sealed message holds: its file as `big` and its caption as `caption`,
// apart from the `text` and `files` an app from before 1.0.8 reads, so that app shows a line that
// says what it is (after the caption) and no file it can't get
function bigBox(caption, file) {
  const line = `📎 ${cleanName(file?.name)}, ${sizeText(file?.size)}: a big file, which Capy 1.0.8 or later downloads`
  return { text: caption ? caption + '\n\n' + line : line, caption, big: file }
}

// A sealed message's content as this app reads it ({ text, files }): a big file's caption and its
// file; a box without them (another app's) as it is
function boxOf(content) {
  if (typeof content.caption !== 'string' || !content.big) return content
  return { text: content.caption, files: [content.big] }
}

// A size the way a person reads it, for that line and the worker's sentences
function sizeText(bytes) {
  const gb = (Number(bytes) || 0) / 1e9 // GB of 10^9 bytes, as the app says sizes
  if (gb >= 1000) return (gb / 1000).toFixed(1) + ' TB' // a big file has no cap
  return gb >= 1 ? gb.toFixed(1) + ' GB' : Math.round(gb * 1000) + ' MB'
}

// A big file's SHA-256 as its message keeps it, or null
function hashOf(file) {
  return typeof file?.hash === 'string' && HASH.test(file.hash) ? file.hash : null
}

function isUploadId(uploadId) {
  return typeof uploadId === 'string' && UPLOAD_ID.test(uploadId)
}

// A path the view got for a picked or dropped file (Electron's webUtils.getPathForFile)
function filePathOf({ path: filePath }) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || filePath.length > 4096) {
    throw new Error('path must be the absolute path of a file')
  }
  return filePath
}

// The message that shares them: { text, files } → its caption and what goes into its info. A
// big file (over SEND_FILE) is the only file of its message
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
        ...(file.hash && { hash: file.hash }), // a big file's
        ...mediaOf(file)
      }
    })
  }
}

// What the view is shown of a message's files, whoever wrote them: checked again, since
// another member's app wrote the record. Where the bytes are stays in the worker. A big file's
// message says `big` on its file, which has no preview: the view offers Download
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
