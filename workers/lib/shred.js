const crypto = require('crypto') // bare-crypto in Bare (package.json#imports), Node's in tests
const hcrypto = require('hypercore-crypto')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')

// Crypto-shredding, after tombstone's lib/secret.js
// (https://github.com/ciranda-dev/tombstone): a room's log is append-only and every member
// keeps a copy, so a message can't be removed from it. What can go is a key: each message
// is sealed with a secret of its own, which never goes in the log. The secret lives here, in
// a small file of this device's that nothing replicates, and travels only over the room's
// encrypted connections (presence.js). When a message is deleted every honest device drops
// its secret, and the box left in the logs is noise.
//
// Sealing is AES-256-GCM, as tombstone does it, through bare-crypto (which mirrors Node's
// `crypto`: https://docs.pears.com/bare/reference/bare/modules/bare-crypto/). The box is the
// iv, the ciphertext and the 16-byte tag, so a box that was changed fails to open instead of
// opening to garbage, and the room and the message's id are its additional data, so a box
// copied into another message doesn't open under that one's key. The text and the files are
// sealed with keys derived from the secret, one for each use: the files go in a Hypercore of
// the message's own, encrypted with Hypercore's `encryption` option (room.js).

const SECRET = 32
const IV = 12
const TAG = 16
const TEXT = b4a.from('capy/message-text')
const MEDIA = b4a.from('capy/message-media')
const HEX = /^[0-9a-f]{64}$/
const ID = /^[0-9a-z-]{1,64}$/ // a message's id, as Room makes them
const MESSAGE_ID = /^\d{15}-[0-9a-f]{8}$/ // and exactly (checks.js)
// An edit's own secret, by '<the edit's 15-digit ms>-<its message's id>-<its number>-<16 hex
// of its box's hash>': the edit's time first, so it sorts (keyrounds.js) and dates (keybox.js
// expire) as the edit, and its box's hash, so two edits a person made at once never share an id
const EDIT_KEY = /^(\d{15})-(\d{15}-[0-9a-f]{8})-([1-9]\d?)-([0-9a-f]{16})$/

function newSecret() {
  return hcrypto.randomBytes(SECRET)
}

function isSecret(secret) {
  return b4a.isBuffer(secret) && secret.byteLength === SECRET
}

// The Hypercore encryption key of a message's files
function mediaKeyOf(secret) {
  return hcrypto.hash([MEDIA, secret])
}

function textKeyOf(secret) {
  return hcrypto.hash([TEXT, secret])
}

// What only the secret can open: content (JSON) as iv | ciphertext | tag
function seal(content, secret, aad) {
  const iv = hcrypto.randomBytes(IV)
  const cipher = crypto.createCipheriv('aes-256-gcm', textKeyOf(secret), iv)
  cipher.setAAD(b4a.from(aad))
  const body = cipher.update(b4a.from(JSON.stringify(content)))
  return b4a.concat([iv, body, cipher.final(), cipher.getAuthTag()])
}

// The content, or null when the secret is wrong, the box was changed or it isn't JSON
function open(box, secret, aad) {
  if (!b4a.isBuffer(box) || box.byteLength < IV + TAG || !isSecret(secret)) return null
  try {
    const iv = box.subarray(0, IV)
    const decipher = crypto.createDecipheriv('aes-256-gcm', textKeyOf(secret), iv)
    decipher.setAAD(b4a.from(aad))
    decipher.setAuthTag(box.subarray(box.byteLength - TAG))
    const body = decipher.update(box.subarray(IV, box.byteLength - TAG))
    return JSON.parse(b4a.toString(b4a.concat([body, decipher.final()])))
  } catch {
    return null // final() throws when the tag doesn't match
  }
}

// A key as it travels: { id, key } with the secret as hex. Null for anything else
function keyEntryOf(entry) {
  if (!entry || typeof entry.id !== 'string' || !ID.test(entry.id)) return null
  if (typeof entry.key !== 'string' || !HEX.test(entry.key)) return null
  return { id: entry.id, secret: b4a.from(entry.key, 'hex') }
}

function isMessageId(id) {
  return typeof id === 'string' && ID.test(id)
}

// The id an edit's secret goes by, from the edit as its record says it ({ id, n, at, box })
function editKeyId({ id, n, at, box }) {
  const tag = b4a.toString(hcrypto.hash(box), 'hex').slice(0, 16)
  return String(at).padStart(15, '0') + '-' + id + '-' + n + '-' + tag
}

// Whether the edit whose key is `keyId` is no later than the one whose key is `than`, of the same
// message: a lower number, or the same one (another edit made at the same moment)
function olderEdit(keyId, than) {
  return editKeyOf(keyId).n <= editKeyOf(than).n
}

// { at, id (its message's), n } of an edit's key id, or null when it isn't one
function editKeyOf(keyId) {
  const match = typeof keyId === 'string' ? EDIT_KEY.exec(keyId) : null
  return match ? { at: Number(match[1]), id: match[2], n: Number(match[3]) } : null
}

// The secrets of a room's messages on this device: message id -> secret, and the ids of the
// deleted ones this device is done shredding. A file of its own (`file`, written whole: a
// temporary file renamed over it, so a dropped secret isn't left in an older copy of it; a
// secure room's is in its own directory), or memory only (file null).
// an edit's secret is kept as a message's, by its own id (editKeyId), and an edited
// message's first secret goes (retire): what kept it opened the first text, and its files too, so
// a message with files keeps only their key (`media`, mediaKeyOf the first secret: a one-way hash,
// which opens its files and gives back neither the secret nor the text key); `retired` says which
// edit this device has acted on for each edited message, so that's done once, after a restart too
class KeyStore {
  constructor(file = null) {
    this.file = file
    this.keys = new Map()
    this.shredded = new Set()
    this.media = new Map() // message id -> its files' key, once its first secret went
    this.retired = new Map() // message id -> the key id of the edit acted on here
    this._edits = new Map() // message id -> the ids of its edits' secrets kept here
    this._saver = new WholeFile(file, () => this._data())
  }

  async load() {
    if (!this.file) return
    let saved = null
    try {
      saved = JSON.parse(await fs.promises.readFile(this.file, 'utf8'))
    } catch {
      return // none yet, or one that can't be read: it starts again
    }
    for (const [id, key] of Object.entries(saved?.keys || {})) {
      const entry = keyEntryOf({ id, key })
      if (entry) this._keep(entry.id, entry.secret)
    }
    for (const id of Array.isArray(saved?.shredded) ? saved.shredded : []) {
      if (isMessageId(id)) this.shredded.add(id)
    }
    for (const [id, key] of Object.entries(saved?.media || {})) {
      if (MESSAGE_ID.test(id) && HEX.test(key)) this.media.set(id, b4a.from(key, 'hex'))
    }
    for (const [id, keyId] of Object.entries(saved?.retired || {})) {
      if (MESSAGE_ID.test(id) && editKeyOf(keyId)?.id === id) this.retired.set(id, keyId)
    }
  }

  has(id) {
    return this.keys.has(id)
  }

  get(id) {
    return this.keys.get(id) || null
  }

  ids() {
    return [...this.keys.keys()]
  }

  // Keeps a message's secret; the first one stays. Resolves once it's on disk. Never a deleted
  // message's, nor an edited one's first secret, nor an edit's of a deleted message
  set(id, secret) {
    const of = editKeyOf(id)?.id
    if (this.keys.has(id) || this.shredded.has(id) || this.shredded.has(of) || !isSecret(secret)) {
      return Promise.resolve(false)
    }
    if (this.retired.has(id)) return Promise.resolve(false)
    this._keep(id, b4a.from(secret))
    return this._save().then(() => true)
  }

  _keep(id, secret) {
    this.keys.set(id, secret)
    const of = editKeyOf(id)?.id
    if (!of) return
    if (!this._edits.has(of)) this._edits.set(of, new Set())
    this._edits.get(of).add(id)
  }

  // Forgets the secrets of these messages, here and on disk: since 1.0.21 their edits' and their
  // files' key too. done: they're shredded for good (their files cleared too), so a secret that
  // comes later is refused
  drop(ids, { done = false } = {}) {
    for (const id of ids) {
      this._forget(id)
      for (const keyId of this._edits.get(id) || []) this._forget(keyId)
      this.media.get(id)?.fill(0)
      this.media.delete(id)
      if (done) {
        this.retired.delete(id) // shredded says more
        this.shredded.add(id)
      }
    }
    return this._save()
  }

  _forget(id) {
    const secret = this.keys.get(id)
    if (secret) secret.fill(0)
    this.keys.delete(id)
    const of = editKeyOf(id)?.id
    const edits = of && this._edits.get(of)
    if (edits) {
      edits.delete(id)
      if (edits.size === 0) this._edits.delete(of)
    }
  }

  isShredded(id) {
    return this.shredded.has(id)
  }

  // A message edited (its edit `keyId` the one that counts now): its first secret and every
  // other edit's go, here and on disk, but a later edit's (one this device made, on its way into
  // the room), and only its files' key stays, `media` (a buffer) when this device has it by now.
  // Resolves once it's on disk; writes nothing when nothing changes
  retire(id, keyId, { media = null } = {}) {
    let changed = this.retired.get(id) !== keyId
    this.retired.set(id, keyId)
    if (this.keys.has(id)) {
      this._forget(id)
      changed = true
    }
    for (const other of [...(this._edits.get(id) || [])]) {
      if (other === keyId || !olderEdit(other, keyId)) continue
      this._forget(other)
      changed = true
    }
    if (media && !this.media.has(id) && isSecret(media)) {
      this.media.set(id, b4a.from(media))
      changed = true
    }
    return changed ? this._save() : Promise.resolve()
  }

  // The edit this device acted on for a message (its key id), or null
  retiredFor(id) {
    return this.retired.get(id) || null
  }

  isRetired(id) {
    return this.retired.has(id)
  }

  // An edited message's files' key, kept without its first secret; the first one stays,
  // and none for a deleted message. Resolves with whether it was kept, once it's on disk
  setMedia(id, key) {
    if (this.media.has(id) || this.shredded.has(id) || !isSecret(key)) {
      return Promise.resolve(false)
    }
    this.media.set(id, b4a.from(key))
    return this._save().then(() => true)
  }

  getMedia(id) {
    return this.media.get(id) || null
  }

  hasMedia(id) {
    return this.media.has(id)
  }

  _save() {
    return this._saver.save()
  }

  _data() {
    const keys = {}
    for (const [id, secret] of this.keys) keys[id] = b4a.toString(secret, 'hex')
    const media = {}
    for (const [id, key] of this.media) media[id] = b4a.toString(key, 'hex')
    const retired = Object.fromEntries(this.retired)
    return JSON.stringify({ v: 1, keys, shredded: [...this.shredded], media, retired })
  }

  async close() {
    await this._saver.close()
  }
}

// A small file written whole: a temporary file renamed over it, so what was dropped isn't
// left in an older copy, readable only by this user. Writes are serialized, and one waiting
// picks up every change made before it starts. data() gives the text, or a promise of it (a
// secure room's, sealed first:). No file (null): nothing is ever written
class WholeFile {
  constructor(file, data) {
    this.file = file
    this.data = data
    this._writing = Promise.resolve()
    this._queued = null
  }

  save() {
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
    const temp = this.file + '.tmp'
    const data = await this.data()
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true })
    await fs.promises.writeFile(temp, data, { mode: 0o600 })
    await fs.promises.rename(temp, this.file)
  }

  async close() {
    await this._writing
  }
}

function noop() {}

module.exports = {
  KeyStore,
  WholeFile,
  newSecret,
  isSecret,
  mediaKeyOf,
  seal,
  open,
  keyEntryOf,
  isMessageId,
  editKeyId,
  editKeyOf,
  olderEdit
}
