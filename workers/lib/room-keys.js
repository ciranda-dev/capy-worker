const { readRow } = require('./rows')
const b4a = require('b4a')
const { mediaKeyOf, open, editKeyId, editKeyOf, olderEdit } = require('./shred')
const roomfiles = require('./roomfiles')
const { DELETED, SEALED, HIDDEN, EDITED, noop, counted } = require('./room-view')

const MAX_EARLY = 256
const MAX_HELD = 4
const MAX_OPENED = 1000
const WINDOW = 50
const FILES_KEY = /^[0-9a-f]{64}$/

module.exports = class RoomKeys {
  constructor(room) {
    this.room = room
  }

  _catchUp() {
    this.room._catching = this.room._catching.then(() => this._caughtUp()).catch(noop)
    return this.room._catching
  }

  settled() {
    return this._catchUp()
  }

  async _caughtUp() {
    if (this.room.closing) return
    const view = this.room.base.view
    const deleted = await counted(view, DELETED)
    if (deleted !== this.room._seen.deleted) {
      this.room._seen.deleted = deleted
      await this._shredNew()
    }
    const hidden = await counted(view, HIDDEN)
    if (hidden !== this.room._seen.hidden) {
      const first = this.room._seen.hidden === -1
      this.room._seen.hidden = hidden
      const ids = []
      for (const { id } of await view.find('@capy/hidden-previews', {}).toArray()) {
        if (this.room._hiddenSeen.has(id)) continue
        this.room._hiddenSeen.add(id)
        ids.push(id)
      }
      if (!first && ids.length > 0) this.room.emit('previews-removed', ids)
    }
    const sealed = await counted(view, SEALED)
    if (sealed !== this.room._seen.sealed) {
      const grew = this.room._seen.sealed === -1 ? Infinity : sealed - this.room._seen.sealed
      this.room._seen.sealed = sealed
      if (grew > 0) await this._findMissing(grew)
    }
    const edited = await counted(view, EDITED)
    if (edited !== this.room._seen.edited) {
      const first = this.room._seen.edited === -1
      this.room._seen.edited = edited
      await this._editsNew(first)
    }
  }

  async _editsNew(first) {
    const view = this.room.base.view
    const changed = []
    const unlocked = []
    const missing = []
    const sealed = []
    let bytes = 0
    for await (const edit of view.find('@capy/edits', {})) {
      const keyId = editKeyId(edit)
      const message = await view.get('@capy/messages', { id: edit.id })
      if (this.room.keys.retiredFor(edit.id) !== keyId) {
        const replaced = edit.copies.filter((copy) => copy.key !== keyId)
        if (this.room.keybox) bytes += await this._clearReplaced(message, replaced)
        const secret = this.room.keys.get(edit.id)
        const media = secret && this._filesCoreOf(message) ? mediaKeyOf(secret) : null
        await this.room.keys.retire(edit.id, keyId, { media })
        this._forgetEdits(edit.id, keyId)
        this.room._opened.delete(edit.id)
        changed.push(edit.id)
      }
      if (this.room.keys.has(keyId)) {
        await this._keepFilesKey(message, this._editContentOf(edit, keyId))
        continue
      }
      const held = this.room._early.get(keyId) || []
      this.room._early.delete(keyId)
      let found = false
      for (const secret of held) {
        if (!found) found = await this._takeEditKey(message, edit, secret)
      }
      if (found) {
        unlocked.push(edit.id, keyId)
        continue
      }
      if (!this.room._missing.has(keyId)) missing.push(keyId)
      sealed.push({
        id: keyId,
        info: { from: b4a.toString(edit.writer, 'hex'), wrapped: edit.wrapped }
      })
    }
    for (const id of missing) this.room._missing.add(id)
    if (this.room.keybox) this.room.keybox.seek(sealed)
    this.room.clips._giveBack({ main: bytes })
    if (!first && changed.length > 0) this.room.emit('edited', changed)
    if (unlocked.length > 0) this.room.emit('unlocked', unlocked)
    if (missing.length > 0) this.room.emit('missing', missing)
  }

  async _clearReplaced(message, copies) {
    let bytes = (await this.room.keybox.clear(message)).bytes
    for (const copy of copies) bytes += (await this.room.keybox.clear(copyOf(copy))).bytes
    return bytes
  }

  _forgetEdits(id, keep = null) {
    for (const known of [this.room._missing, this.room._early, this.room._opened]) {
      for (const keyId of [...known.keys()]) {
        if (keyId === keep || editKeyOf(keyId)?.id !== id) continue
        if (keep === null || olderEdit(keyId, keep)) known.delete(keyId)
      }
    }
  }

  async _takeEditKey(message, edit, secret) {
    const content = open(edit.box, secret, this._editAad(edit.id, edit.n))
    if (content === null) return false
    const keyId = editKeyId(edit)
    this.room._missing.delete(keyId)
    const kept = await this.room.keys.set(keyId, secret)
    await this._keepFilesKey(message, content)
    return kept
  }

  async _keepFilesKey(message, content) {
    if (!this._filesCoreOf(message) || this._hasFilesKey(message.id)) return
    if (typeof content?.media !== 'string' || !FILES_KEY.test(content.media)) return
    await this.room.keys.setMedia(message.id, b4a.from(content.media, 'hex'))
  }

  async _shredNew() {
    const shredding = []
    for (const { id } of await this.room.base.view.find('@capy/deletions', {}).toArray()) {
      const message = await this.room.base.view.get('@capy/messages', { id })
      const core = message.info.big ?? message.info.media
      if (await this.room.clips._claims(id, core)) this.room._dead.add(core)
      if (!this.room.keys.isShredded(id)) shredding.push(message)
    }
    if (shredding.length === 0) return
    const ids = shredding.map((message) => message.id)
    for (const id of ids) {
      this.room._missing.delete(id)
      this.room._early.delete(id)
      this.room._opened.delete(id)
      this._forgetEdits(id)
    }
    await this.room.keys.drop(ids)
    const gone = { main: 0, big: 0 }
    for (const message of shredding) {
      const cleared = await this.room.space._clearAll(message)
      gone.main += cleared.main
      gone.big += cleared.big
      if (this.room.keybox) {
        gone.main += (await this.room.keybox.clear(message)).bytes
        for (const copy of message.info.edits || []) {
          gone.main += (await this.room.keybox.clear(copyOf(copy))).bytes
        }
      }
      const key = message.info.big ?? message.info.media
      const media = this.room.media.get(key)
      if (media?.id === message.id) {
        this.room.media.delete(key)
        await (media.blobs || media.core).close()
      }
      const own = message.info.from === b4a.toString(this.room.base.local.key, 'hex')
      if (
        this.room.big &&
        (await this.room.clips._claims(message.id, message.info.big)) &&
        (await this.room.big.mayPurge(message.info.big, this.room.hex, own))
      ) {
        await this.room.big.purge(message.info.big)
      }
    }
    this.room.clips._giveBack(gone)
    await this.room.keys.drop(ids, { done: true })
    this.room.emit('deleted', ids)
  }

  async _findMissing(grew) {
    const view = this.room.base.view
    const edits = (await counted(view, EDITED)) > 0
    const messages =
      grew > WINDOW
        ? view.find('@capy/messages', {})
        : view.find('@capy/messages', {}, { reverse: true, limit: grew + WINDOW })
    const missing = []
    const unlocked = []
    const sealed = []
    for await (const message of messages) {
      if (!message.box || message.deleted || this.room.keys.has(message.id)) continue
      if (edits && (await readRow(view, '@capy/edits', { id: message.id }))) continue
      const held = this.room._early.get(message.id) || []
      this.room._early.delete(message.id)
      let found = false
      for (const secret of held) {
        if (!found) found = await this._takeKey(message, secret)
      }
      if (found) {
        unlocked.push(message.id)
      } else {
        if (!this.room._missing.has(message.id)) missing.push(message.id)
        sealed.push(message)
      }
    }
    // a key can come in while this reads the view
    const still = missing.filter((id) => !this.room.keys.has(id))
    for (const id of still) this.room._missing.add(id)
    if (this.room.keybox) this.room.keybox.seek(sealed.filter((m) => !this.room.keys.has(m.id)))
    if (unlocked.length > 0) this.room.emit('unlocked', unlocked)
    if (still.length > 0) this.room.emit('missing', still)
  }

  missingKeys() {
    return [...this.room._missing].filter((id) => !this.room.keys.has(id))
  }

  wantKeys(ids) {
    const fresh = ids.filter((id) => !this.room.keys.has(id) && !this.room._missing.has(id))
    for (const id of fresh) this.room._missing.add(id)
    if (fresh.length > 0) this.room.emit('missing', fresh)
  }

  async keysFor(ids) {
    const found = []
    for (const id of ids) {
      const secret = this.room.keys.get(id)
      if (!secret) continue
      if (roomfiles.fileKeyOf(id)) {
        if (await this._fileVersionOf(id)) found.push({ id, secret })
        continue
      }
      const edit = editKeyOf(id)
      if (edit) {
        const current = await this.room.messages._editOf(edit.id)
        if (current && editKeyId(current) === id) found.push({ id, secret })
        continue
      }
      const message = await this.room.base.view.get('@capy/messages', { id })
      if (!message.deleted && !(await this.room.messages._editOf(id))) found.push({ id, secret })
    }
    return found
  }

  async addKeys(entries) {
    const unlocked = []
    let files = false
    for (const { id, secret } of entries) {
      if (this.room.keys.has(id) || this.room.keys.isShredded(id)) continue
      if (roomfiles.fileKeyOf(id)) {
        const version = await this._fileVersionOf(id)
        if (!version || roomfiles.sealOf(secret) !== version.seal) continue
        if (await this.room.keys.set(id, secret)) {
          this.room._missing.delete(id)
          files = true
        }
        continue
      }
      const edit = editKeyOf(id)
      if (edit) {
        if (await this._addEditKey(edit.id, id, secret)) unlocked.push(edit.id, id)
        continue
      }
      const message = await this.room.base.view.get('@capy/messages', { id })
      if (!message) this._hold(id, secret)
      else if (await this._takeKey(message, secret)) unlocked.push(id)
    }
    if (unlocked.length > 0) this.room.emit('unlocked', unlocked)
    if (files && this.room.drives) this.room.drives.keyCame()
    return unlocked
  }

  async _addEditKey(id, keyId, secret) {
    const message = await this.room.base.view.get('@capy/messages', { id })
    if (message?.deleted) return false
    const current = message && (await this.room.messages._editOf(id))
    if (!current || !olderEdit(keyId, editKeyId(current))) {
      this._hold(keyId, secret)
      return false
    }
    if (editKeyId(current) !== keyId) return false
    return await this._takeEditKey(message, current, secret)
  }

  async _fileVersionOf(keyId) {
    const { id, path } = roomfiles.fileKeyOf(keyId)
    const item = await this.room.base.view.get('@capy/file-items', { id })
    if (!item || roomfiles.goneFiles(await this.room.files.getFileItems()).has(id)) return null
    return (
      (await this.room.files.getFileVersions(id)).find((version) => version.path === path) || null
    )
  }

  async _takeKey(message, secret) {
    if (!message.box) return false
    if (open(message.box, secret, this._aad(message.id)) === null) return false
    if (await this.room.messages._editOf(message.id)) {
      if (!this._filesCoreOf(message)) return false
      return await this.room.keys.setMedia(message.id, mediaKeyOf(secret))
    }
    this.room._missing.delete(message.id)
    return await this.room.keys.set(message.id, secret)
  }

  _hold(id, secret) {
    const held = this.room._early.get(id) || []
    if (held.length >= MAX_HELD || held.some((other) => b4a.equals(other, secret))) return
    if (!this.room._early.has(id) && this.room._early.size >= MAX_EARLY) {
      this.room._early.delete(this.room._early.keys().next().value)
    }
    held.push(secret)
    this.room._early.set(id, held)
  }

  _contentOf(message) {
    const cached = this.room._opened.get(message.id)
    if (cached) return cached
    const secret = this.room.keys.get(message.id)
    const content = secret ? open(message.box, secret, this._aad(message.id)) : null
    if (!content || typeof content.text !== 'string') return null
    this.room._opened.set(message.id, content)
    if (this.room._opened.size > MAX_OPENED) {
      this.room._opened.delete(this.room._opened.keys().next().value)
    }
    return content
  }

  _editContentOf(edit, keyId) {
    const cached = this.room._opened.get(keyId)
    if (cached) return cached
    const secret = this.room.keys.get(keyId)
    const content = secret ? open(edit.box, secret, this._editAad(edit.id, edit.n)) : null
    if (!content || typeof content.text !== 'string') return null
    this.room._opened.set(keyId, content)
    if (this.room._opened.size > MAX_OPENED) {
      this.room._opened.delete(this.room._opened.keys().next().value)
    }
    return content
  }

  _aad(id) {
    return `capy/box\n${this.room.hex}\n${id}`
  }

  _editAad(id, n) {
    return `capy/edit\n${this.room.hex}\n${id}\n${n}`
  }

  _filesKey(id) {
    const secret = this.room.keys.get(id)
    return secret ? mediaKeyOf(secret) : this.room.keys.getMedia(id)
  }

  _hasFilesKey(id) {
    return this.room.keys.has(id) || this.room.keys.hasMedia(id)
  }

  _filesCoreOf(message) {
    return typeof message.info.media === 'string' || typeof message.info.big === 'string'
  }
}

function copyOf({ key, writer, wrapped }) {
  return { id: key, info: { from: writer, wrapped } }
}
