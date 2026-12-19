const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const tombstone = require('@ciranda/tombstone')

const { isSecret, keyOf } = tombstone
const TEXT = 'capy/message-text'
const MEDIA = 'capy/message-media'
const HEX = /^[0-9a-f]{64}$/
const ID = /^[0-9a-z-]{1,64}$/
const MESSAGE_ID = /^\d{15}-[0-9a-f]{8}$/
const EDIT_KEY = /^(\d{15})-(\d{15}-[0-9a-f]{8})-([1-9]\d?)-([0-9a-f]{16})$/

const newSecret = tombstone.secret

function mediaKeyOf(secret) {
  return keyOf(secret, MEDIA)
}

function seal(content, secret, aad) {
  return tombstone.seal(b4a.from(JSON.stringify(content)), keyOf(secret, TEXT), aad)
}

function open(box, secret, aad) {
  if (!isSecret(secret)) return null
  const body = tombstone.open(box, keyOf(secret, TEXT), aad)
  if (body === null) return null
  try {
    return JSON.parse(b4a.toString(body))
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

class KeyStore extends tombstone.KeyStore {
  constructor(file = null) {
    super(file)
    this.media = new Map()
    this.retired = new Map()
    this._edits = new Map()
  }

  async load() {
    const saved = await super.load()
    // only ids as Room makes them: the package takes any short string
    for (const id of this.ids()) if (!ID.test(id)) this._forget(id)
    for (const id of this.shredded) if (!isMessageId(id)) this.shredded.delete(id)
    for (const [id, key] of Object.entries(saved?.media || {})) {
      if (MESSAGE_ID.test(id) && HEX.test(key)) this.media.set(id, b4a.from(key, 'hex'))
    }
    for (const [id, keyId] of Object.entries(saved?.retired || {})) {
      if (MESSAGE_ID.test(id) && editKeyOf(keyId)?.id === id) this.retired.set(id, keyId)
    }
  }

  set(id, secret) {
    if (this.shredded.has(editKeyOf(id)?.id) || this.retired.has(id)) return Promise.resolve(false)
    return super.set(id, secret)
  }

  _keep(id, secret) {
    super._keep(id, secret)
    const of = editKeyOf(id)?.id
    if (!of) return
    if (!this._edits.has(of)) this._edits.set(of, new Set())
    this._edits.get(of).add(id)
  }

  drop(ids, { done = false } = {}) {
    const list = [...ids]
    for (const id of list) {
      for (const keyId of this._edits.get(id) || []) this._forget(keyId)
      this.media.get(id)?.fill(0)
      this.media.delete(id)
      if (done) this.retired.delete(id)
    }
    return super.drop(list, { done })
  }

  _forget(id) {
    super._forget(id)
    const of = editKeyOf(id)?.id
    const edits = of && this._edits.get(of)
    if (edits) {
      edits.delete(id)
      if (edits.size === 0) this._edits.delete(of)
    }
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
    return changed ? this.save() : Promise.resolve()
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
    return this.save().then(() => true)
  }

  getMedia(id) {
    return this.media.get(id) || null
  }

  hasMedia(id) {
    return this.media.has(id)
  }

  toJSON() {
    const media = {}
    for (const [id, key] of this.media) media[id] = b4a.toString(key, 'hex')
    return { ...super.toJSON(), media, retired: Object.fromEntries(this.retired) }
  }
}

module.exports = {
  KeyStore,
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
