const refuse = require('./refuse')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const Hyperblobs = require('hyperblobs')
const { Uploads, MAX_CLIP, SEND_SIZE, ALONE, CLIP_FULL, isBlob } = require('./files')
const busy = require('./busy')
const idEnc = require('hypercore-id-encoding')
const Dispatch = require('../../spec/dispatch')
const { newSecret, mediaKeyOf } = require('./shred')
const {
  isVoiceEnd,
  voiceFits,
  isVoicePiece,
  MAX_VOICE_BYTES,
  MAX_VOICE_PIECES
} = require('./rules')
const { record, fragmentId } = require('./checks')
const limits = require('./limits')
const { counted, bump } = require('./room-view')

const MAX_DRAFTS = 32
// Counters per clip id; VOICE_REFUSED holds LONG (past 5 minutes) or BIG (too heavy)
const VOICE_PIECES = 'voice-pieces/'
const VOICE_BYTES = 'voice-bytes/'
const VOICE_REFUSED = 'voice-refused/'
const LONG = 1
const BIG = 2

module.exports = class RoomMedia {
  constructor(room) {
    this.room = room
  }

  _addMediaRoutes() {
    this.room.router.add('@capy/add-video', async (data, context) => {
      // Only the clip message's writer adds its pieces, and the first with an id wins
      if (!record.video(data)) return
      const message = await context.view.get('@capy/messages', { id: data.info.clip })
      if (!message?.info.clip || message.deleted) return
      if (message.info.from !== b4a.toString(context.from, 'hex')) return
      if (await context.view.get('@capy/videos', { id: data.id })) return
      // Checked in apply so every device refuses an oversized voice message alike
      if (message.info.kind === 'voice' && !(await voiceTakes(context.view, data))) return
      const pieces = 'clip/pieces/' + data.info.clip
      if ((await counted(context.view, pieces)) >= limits.PER_CLIP.pieces) return
      await bump(context.view, pieces, 1)
      await context.view.insert('@capy/videos', data)
    })
  }

  // The message and the files uploaded under `ref` are sealed with one secret
  async addFiles(text, info, ref) {
    const draft = this.room._drafts.get(ref)
    const files = Array.isArray(info.files) ? info.files : []
    if (!draft && files.length === 0) return await this.room.messages.addMessage(text, info)
    if (draft?.big && files.length !== 1) throw new Error(ALONE)
    if (!draft || !files.every((file) => file?.blob?.key === draft.key)) {
      throw new Error('Send the files again')
    }
    this.room._drafts.delete(ref)
    try {
      const id = await this.room.messages.addMessage(text, info, { draft })
      this._own(id, draft)
      return id
    } catch (err) {
      this.room._drafts.set(ref, draft)
      throw err
    }
  }

  async addClip(info) {
    const text = info.kind === 'voice' ? 'Voice message' : 'Video message'
    const ref = 'clip-' + b4a.toString(crypto.randomBytes(8), 'hex')
    const draft = await this.draftFor(ref)
    this.room._drafts.delete(ref)
    const id = await this.room.messages.addMessage(text, { ...info, clip: true }, { draft })
    this._own(id, draft)
    this.room._clips.set(id, {
      next: 0,
      voice: info.kind === 'voice',
      bytes: 0,
      queue: Promise.resolve(),
      blobs: draft.blobs,
      key: draft.key,
      release: busy.hold('clip')
    })
    return id
  }

  // Encrypted with a key from the message's secret, so deleting the message shreds its files
  async draftFor(ref, { big = false } = {}) {
    let draft = this.room._drafts.get(ref)
    if (draft && draft.big !== big) throw new Error(ALONE)
    if (!draft) {
      if (this.room._drafts.size >= MAX_DRAFTS) throw new Error('Too many sends on their way')
      if (big && !this.room.big) {
        throw new Error(`Files over ${SEND_SIZE} can't be shared in this room`)
      }
      const secret = newSecret()
      const name = 'media/' + b4a.toString(crypto.randomBytes(16), 'hex')
      const encryption = mediaKeyOf(secret)
      const made = { secret, core: null, blobs: null, uploads: null, key: null, ready: null, big }
      const opening = big
        ? this.room.big.create(name, encryption, this.room.hex)
        : this.room.store.get({ name, encryption })
      made.ready = Promise.resolve(opening).then(async (core) => {
        const blobs = new Hyperblobs(core)
        await blobs.ready()
        made.core = core
        made.blobs = blobs
        made.uploads = new Uploads(blobs, { big })
        made.key = idEnc.normalize(core.key)
      })
      draft = made
      this.room._drafts.set(ref, draft)
    }
    await draft.ready
    return draft
  }

  async dropDraft(ref) {
    const draft = this.room._drafts.get(ref)
    if (!draft) return
    this.room._drafts.delete(ref)
    await draft.ready
    draft.uploads.close()
    await this._purgeDraft(draft)
  }

  async _purgeDraft(draft) {
    if (!draft.big) {
      const bytes = draft.core.byteLength
      await draft.core.purge()
      this._giveBack({ main: bytes })
      return
    }
    await draft.blobs.close()
    await this.room.big.purge(draft.key)
  }

  _giveBack({ main = 0, big = 0 }) {
    if (main > 0) this.room.onfreed(main)
    if (big > 0) this.room.big.reclaim?.soon(big)
  }

  uploadOf(uploadId) {
    for (const draft of this.room._drafts.values()) {
      if (draft.uploads?.open.has(uploadId)) return draft.uploads
    }
    throw new Error('No file is being sent with that id')
  }

  // 'blobs' hands the core to the blind peers, which never get a big file's
  _own(id, draft) {
    const encryption = mediaKeyOf(draft.secret)
    this.room.media.set(draft.key, {
      id,
      core: draft.core,
      blobs: draft.blobs,
      big: draft.big,
      encryption
    })
    if (!draft.big) this.room.emit('blobs', draft.core)
  }

  // A blind peer carries at most MAX_CLIP for one file, so a piece past it is refused
  addFragment(clipId, data) {
    const clip = this._recording(clipId)
    if (clip.bytes + data.byteLength > MAX_CLIP) throw new Error(CLIP_FULL)
    if (clip.voice && clip.bytes + data.byteLength > MAX_VOICE_BYTES) {
      throw new Error('Voice messages are up to 5 minutes')
    }
    clip.bytes += data.byteLength
    const fragIdx = clip.next++
    clip.queue = clip.queue.then(async () => {
      const ws = clip.blobs.createWriteStream()
      // An 'error' with no listener would crash the worker, so a failed write rejects the piece
      const written = new Promise((resolve, reject) => {
        ws.on('error', reject)
        ws.on('close', resolve)
      })
      ws.write(data)
      ws.end()
      await written
      const blob = { key: clip.key, ...ws.id }
      await this.room._append(
        Dispatch.encode('@capy/add-video', {
          id: fragmentId(clipId, fragIdx),
          blob,
          info: { clip: clipId, fragIdx }
        })
      )
    })
    return clip.queue
  }

  // meta: a voice message's { duration, waveform }, kept on the end entry
  async endClip(clipId, meta = null) {
    const clip = this._recording(clipId)
    this.room._clips.delete(clipId)
    try {
      await clip.queue
    } finally {
      clip.release()
    }
    await this.room._append(
      Dispatch.encode('@capy/add-video', {
        id: fragmentId(clipId, clip.next),
        blob: {},
        info: { clip: clipId, fragIdx: clip.next, end: true, ...meta }
      })
    )
  }

  async getClip(clipId) {
    const message = await this.room.base.view.get('@capy/messages', { id: clipId })
    if (message?.deleted) return { fragments: [], done: true, meta: null }
    const refused = message?.info.kind === 'voice' && (await this._voiceRefused(clipId))
    if (refused) return { fragments: [], done: true, meta: null, refused }
    const cleared = this.room.cleared.has(clipId)
    const media = message?.box ? await this._mediaOf(message) : null
    if (message?.box && !media) return { fragments: [], done: false, meta: null }
    const fragments = []
    let done = false
    let meta = null
    for (const record of await this._fragmentRecords(clipId)) {
      if (record.info.end) {
        done = true
        const { duration, waveform } = record.info
        if (duration !== undefined) meta = { duration, waveform }
        continue
      }
      if (media && record.blob?.key !== media) continue // a sealed clip's pieces are in its own core
      if (cleared) continue
      if (!media) await this._openBlobs(record.blob.key, record.blob.encrypted === true)
      fragments.push({ fragIdx: record.info.fragIdx, blob: record.blob })
    }
    return { fragments, done, meta }
  }

  async refuseHere(id) {
    this.room.refusedHere.add(id)
    await this.dropHere(id)
  }

  async dropHere(id) {
    const message = await this.room.base.view.get('@capy/messages', { id })
    if (message) this._giveBack(await this.room.space._clearAll(message))
  }

  async _voiceRefused(clipId) {
    const why = await counted(this.room.base.view, VOICE_REFUSED + clipId)
    if (why === LONG) return 'long'
    if (why === BIG || this.room.refusedHere.has(clipId)) return 'big'
    return null
  }

  _fragmentRecords(clipId) {
    const range = { gte: { id: clipId + '/' }, lt: { id: clipId + '0' } }
    return this.room.base.view.find('@capy/videos', range).toArray()
  }

  _recording(clipId) {
    const clip = this.room._clips.get(clipId)
    if (!clip) throw new Error('No video message is recording with that id')
    return clip
  }

  // Only an encrypted core goes to the blind peers; a plain one is from an older app
  async _openBlobs(key, encrypted = false) {
    if (key === idEnc.normalize(this.room.blobs.core.key) || this.room.blobCores.has(key)) return
    const opts = encrypted ? { encryption: this.room.base.encryptionKey } : {}
    const core = this.room.store.get({ key: idEnc.decode(key), ...opts })
    this.room.blobCores.set(key, core)
    if (encrypted) this.room.sealed.add(key)
    await core.ready()
    this.room.swarm.join(core.discoveryKey)
    if (encrypted) this.room.emit('blobs', core)
  }

  async _mediaOf(message) {
    const key = message.info?.media
    if (!(await this._claims(message.id, key))) return null
    if (this.room.media.has(key)) return key
    const encryption = this.room.messageKeys._filesKey(message.id) // an edited message keeps it without its secret
    if (!encryption) return null
    const core = this.room.store.get({ key: idEnc.decode(key), encryption })
    this.room.media.set(key, { id: message.id, core, blobs: null, encryption })
    await core.ready()
    this.room.emit('blobs', core)
    return key
  }

  async _claims(id, key) {
    if (typeof key !== 'string') return false
    const claim = await this.room.base.view.get('@capy/media', { key })
    return claim?.id === id
  }

  hasBlobs(key) {
    if (this.room._dead.has(key)) return false
    const media = this.room.media.get(key)
    // Serving a cleared core would fetch it again, and a big file only comes by a transfer
    if (media) {
      if (
        media.big ||
        !this.room.messageKeys._hasFilesKey(media.id) ||
        this.room.cleared.has(media.id)
      ) {
        return false
      }
      return this.room.serves(media.id)
    }
    return (
      this.room.blobs !== null &&
      (key === idEnc.normalize(this.room.blobs.core.key) || this.room.blobCores.has(key))
    )
  }

  // Null for a plain core from an older app
  blobKeyOf(key) {
    const media = this.room.media.get(key)
    if (media) return media.encryption
    const own = key === idEnc.normalize(this.room.blobs.core.key)
    return own || this.room.sealed.has(key) ? this.room.base.encryptionKey : null
  }

  async getFiles(id) {
    const message = await this.room.getMessage(id)
    if (!message || message.deleted || message.locked) return null
    const files = Array.isArray(message.info.files) ? message.info.files : []
    // Loading a link fetches the file, so a cleared or big file gets none
    const big = typeof message.info.big === 'string'
    if (big || this.room.cleared.has(id)) return files.map((file) => ({ ...file, blob: null }))
    if (message.box) {
      const media = await this._mediaOf(message)
      return files.map((file) =>
        media && file?.blob?.key === media ? file : { ...file, blob: null }
      )
    }
    for (const file of files) {
      if (isBlob(file?.blob)) await this._openBlobs(file.blob.key, file.blob.encrypted === true)
    }
    return files
  }

  async fileParts(id) {
    const message = await this.room.getMessage(id)
    if (message?.locked) {
      // A refusal is in the view, so it shows without the key
      const refused = message.info.kind === 'voice' && (await this._voiceRefused(id))
      if (refused) return { parts: [], locked: false, pending: false, refused }
      return { parts: [], locked: true, pending: false }
    }
    if (message?.info?.clip === true) return await this.clipParts(id)
    const parts = []
    for (const file of (await this.getFiles(id)) || []) {
      if (isBlob(file?.blob)) {
        parts.push({ core: this._coreOf(file.blob.key), blob: file.blob })
      }
    }
    return { parts, locked: false, pending: false }
  }

  async clipParts(id) {
    const { fragments, done, refused } = await this.getClip(id)
    if (!done) return { parts: [], locked: false, pending: true }
    const parts = []
    for (const { blob } of fragments) {
      if (isBlob(blob)) parts.push({ core: this._coreOf(blob.key), blob })
    }
    // Pieces can lie about their size, so a sealed voice message is measured by its own core
    const message = await this.room.base.view.get('@capy/messages', { id })
    const voice = message?.info.kind === 'voice'
    if (voice && !refused && message.box) {
      const own = parts.find((part) => part.blob.key === message.info.media)
      if (own && own.core.byteLength > MAX_VOICE_BYTES) {
        this.room.refusedHere.add(id)
        return { parts: [], locked: false, pending: false, refused: 'big' }
      }
    }
    return { parts, locked: false, pending: false, refused: refused || null, voice }
  }

  _coreOf(key) {
    return this.room.media.get(key)?.core || this.room.blobCores.get(key) || this.room.blobs.core
  }

  async bigFile(id) {
    const message = await this.room.getMessage(id)
    if (!message || message.deleted || message.locked) return null
    const key = message.info.big
    if (typeof key !== 'string' || !(await this._claims(id, key))) return null
    const file = message.info.files?.[0]
    if (!isBlob(file?.blob) || file.blob.key !== key) return null
    const encryption = this.room.messageKeys._filesKey(id) // an edited message keeps it without its secret
    if (!encryption) return null
    return { key, encryption, file }
  }
}

// Run in apply, so one bad piece refuses the whole voice message on every device from then on
async function voiceTakes(view, data) {
  const clip = data.info.clip
  if (await counted(view, VOICE_REFUSED + clip)) return false
  const refuse = async (why) => {
    await bump(view, VOICE_REFUSED + clip, why)
    return false
  }
  const bytes = await counted(view, VOICE_BYTES + clip)
  if (data.info.end === true) {
    if (!isVoiceEnd(data.info)) return await refuse(LONG)
    return voiceFits(bytes, data.info.duration) || (await refuse(BIG))
  }
  const { blob } = data
  if ((await counted(view, VOICE_PIECES + clip)) >= MAX_VOICE_PIECES) return await refuse(BIG)
  if (!isVoicePiece(blob) || !voiceFits(bytes + blob.byteLength)) return await refuse(BIG)
  await bump(view, VOICE_BYTES + clip, blob.byteLength)
  await bump(view, VOICE_PIECES + clip, 1)
  return true
}
