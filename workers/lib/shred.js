const crypto = require('crypto')
const hcrypto = require('hypercore-crypto')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')

const SECRET = 32
const IV = 12
const TAG = 16
const TEXT = b4a.from('capy/message-text')
const MEDIA = b4a.from('capy/message-media')
const HEX = /^[0-9a-f]{64}$/
const ID = /^[0-9a-z-]{1,64}$/
const MESSAGE_ID = /^\d{15}-[0-9a-f]{8}$/
const EDIT_KEY = /^(\d{15})-(\d{15}-[0-9a-f]{8})-([1-9]\d?)-([0-9a-f]{16})$/

function newSecret() {
  return hcrypto.randomBytes(SECRET)
}

function isSecret(secret) {
  return b4a.isBuffer(secret) && secret.byteLength === SECRET
}

function mediaKeyOf(secret) {
  return hcrypto.hash([MEDIA, secret])
}

function textKeyOf(secret) {
  return hcrypto.hash([TEXT, secret])
}

function seal(content, secret, aad) {
  const iv = hcrypto.randomBytes(IV)
  const cipher = crypto.createCipheriv('aes-256-gcm', textKeyOf(secret), iv)
  cipher.setAAD(b4a.from(aad))
  const body = cipher.update(b4a.from(JSON.stringify(content)))
  return b4a.concat([iv, body, cipher.final(), cipher.getAuthTag()])
}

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
    return null
  }
}

function keyEntryOf(entry) {
  if (!entry || typeof entry.id !== 'string' || !ID.test(entry.id)) return null
  if (typeof entry.key !== 'string' || !HEX.test(entry.key)) return null
  return { id: entry.id, secret: b4a.from(entry.key, 'hex') }
}

function isMessageId(id) {
  return typeof id === 'string' && ID.test(id)
}

function editKeyId({ id, n, at, box }) {
  const tag = b4a.toString(hcrypto.hash(box), 'hex').slice(0, 16)
  return String(at).padStart(15, '0') + '-' + id + '-' + n + '-' + tag
}

function olderEdit(keyId, than) {
  return editKeyOf(keyId).n <= editKeyOf(than).n
}

function editKeyOf(keyId) {
  const match = typeof keyId === 'string' ? EDIT_KEY.exec(keyId) : null
  return match ? { at: Number(match[1]), id: match[2], n: Number(match[3]) } : null
}

class KeyStore {
  constructor(file = null) {
    this.file = file
    this.keys = new Map()
    this.shredded = new Set()
    this.media = new Map()
    this.retired = new Map()
    this._edits = new Map()
    this._saver = new WholeFile(file, () => this._data())
  }

  async load() {
    if (!this.file) return
    let saved = null
    try {
      saved = JSON.parse(await fs.promises.readFile(this.file, 'utf8'))
    } catch {
      return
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

  drop(ids, { done = false } = {}) {
    for (const id of ids) {
      this._forget(id)
      for (const keyId of this._edits.get(id) || []) this._forget(keyId)
      this.media.get(id)?.fill(0)
      this.media.delete(id)
      if (done) {
        this.retired.delete(id)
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

  retiredFor(id) {
    return this.retired.get(id) || null
  }

  isRetired(id) {
    return this.retired.has(id)
  }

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
