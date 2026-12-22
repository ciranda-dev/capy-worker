const logged = require('./logged')
const Hyperblobs = require('hyperblobs')
const b4a = require('b4a')
const { createHash } = require('crypto')
const { SEND_SIZE, hashOf, isBlob, mediaOf } = require('./files')
const { Transfer } = require('./bigfiles')
const { Incoming, closeIncoming } = require('./incoming')
const { isGifMessage, isGif, GIF_CAP } = require('./fetching')
const { MAX_VOICE_BYTES, studioOf } = require('./rules')
const { Rate } = require('./rate')
const { extrasOf } = require('./actions')
const { recordingOf } = require('./comments')
const fs = require('fs')
const path = require('path')
const { noop } = require('./account-store')

const CLIP_TYPE = 'video/webm'
// served as bytes to save unless a known media type, never as something a page could run
const SHOWN_TYPE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|video\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+)$/

module.exports = class AccountTransfers {
  constructor(account) {
    this.account = account
  }

  async startClip(roomId, { kind, comment } = {}) {
    this.account.roomOpen._keeping(roomId)
    const room = await this.account.roomOpen._posting(roomId)
    const anchor =
      comment === undefined ? null : await this.account.comments._voiceAnchor(roomId, kind, comment)
    return await room.clips.addClip({
      at: Date.now(),
      ...(kind && { kind }),
      ...(anchor && { comment: anchor })
    })
  }

  async addClipChunk(roomId, clipId, data) {
    await this.account.roomOpen._room(roomId).clips.addFragment(clipId, data)
  }

  async endClip(roomId, clipId, meta = null) {
    const room = this.account.roomOpen._room(roomId)
    const recording = room._clips.has(clipId) // an end said again drops nothing
    const ending = this.account.comments._ending
    ending.add(clipId) // the room's sweep leaves it to this end
    try {
      await room.clips.endClip(clipId, meta)
    } catch (err) {
      ending.delete(clipId)
      if (recording) {
        await this.account.comments._dropVoice(room, clipId).catch(logged('voice comment'))
      }
      throw err
    }
    await this.account.comments._voiceEnded(room, clipId).finally(() => ending.delete(clipId))
  }

  async getClip(roomId, clipId) {
    const live = this.account.roomOpen._liveOf(roomId)
    this.account.roomOpen._keeping(roomId)
    const clip = await this._clipOf(live.room, clipId)
    if (!clip.done) live.clips.set(clipId, JSON.stringify(clip))
    const notes = this.account.myNotes
    const texts = notes ? await notes.getVoiceTexts(roomId).catch(logged('voice transcripts')) : {}
    if (texts && Object.hasOwn(texts, clipId)) clip.text = texts[clipId]
    return clip
  }

  async _clipOf(room, clipId) {
    const { fragments, done, meta, refused } = await room.clips.getClip(clipId)
    const manual = fragments.length > 0 && !(await this._fetches(room, clipId))
    const clip = {
      fragments: manual
        ? []
        : fragments.map(({ fragIdx, blob }) => ({
            fragIdx,
            link: this.account.blobServer.getLink(blob.key, { blob, type: CLIP_TYPE })
          })),
      done
    }
    if (meta) clip.meta = meta
    if (manual) clip.manual = true
    if (refused) clip.refused = refused
    return clip
  }

  async _fetches(room, messageId) {
    if (room.asked.has(messageId)) return true
    const known = room.fetches.get(messageId)
    if (known !== undefined) return known
    const message = await room.getMessage(messageId)
    if (!message || message.locked) return false
    let yes = false
    if (!message.deleted && typeof message.info.big !== 'string') {
      const clip = message.info.clip === true
      if (!clip && (this.account.privacy.downloads || isGifMessage(message))) yes = true
      else if (await allHere(room, messageId)) yes = true
      else if (clip) {
        yes = this.account.privacy.downloads && this.account.pace.take(message.info.from)
      }
    }
    room.fetches.set(messageId, yes)
    return yes
  }

  async downloadFiles(roomId, messageId) {
    if (typeof messageId !== 'string') throw new Error('messageId must be a message id')
    const room = this.account.roomOpen._keeping(roomId)
    const message = await room.getMessage(messageId)
    if (!message) throw new Error('Message not found')
    room.asked.add(messageId)
    room.fetches.delete(messageId)
    this.unwatchFiles(roomId, messageId)
    if (message.info.clip === true) {
      this.account.emit('clip', roomId, messageId, await this._clipOf(room, messageId))
    }
    return await this.watchFiles(roomId, messageId)
  }

  async addFilePath(roomId, filePath, { onProgress, draft = '', ref = null } = {}) {
    const room = await this._sending(roomId)
    const { size } = await fs.promises.stat(filePath)
    const big = size > this.account.bigOver
    if (big && this.account.bigFiles) await this.account.bigFiles.fits(size)
    const { uploads } = await room.clips.draftFor(draft, { big })
    const rate = new Rate()
    const progress =
      onProgress &&
      ((bytes) => {
        const { speed } = rate.read(bytes, size)
        onProgress(bytes, { speed, steady: rate.steady() })
      })
    const file = await uploads.fromPath(filePath, { onProgress: progress, id: ref })
    if (big) return file
    return { ...file, ...(await this._mediaOf(filePath, file.type)) }
  }

  async cancelFile(roomId, draft) {
    await this.account.roomOpen._room(roomId).clips.dropDraft(draft)
  }

  async bigStatus(roomId, messageId) {
    const transfer = await this._transfer(roomId, messageId)
    await transfer.ready()
    return transfer.status()
  }

  async downloadBig(roomId, messageId) {
    const transfer = await this._transfer(roomId, messageId)
    await transfer.ready()
    const { state, bytes, size } = transfer.status()
    if (state === 'done' || state === 'downloading') return transfer.status()
    await this.account.bigFiles.fits(size - bytes)
    const room = this.account.roomOpen._keeping(roomId)
    if (room.cleared.has(messageId)) await room.cleared.delete([messageId])
    transfer.resume()
    return transfer.status()
  }

  async pauseBig(roomId, messageId) {
    const transfer = await this._transfer(roomId, messageId)
    transfer.pause()
    return transfer.status()
  }

  async cancelBig(roomId, messageId) {
    const transfer = await this._transfer(roomId, messageId)
    const { bytes } = transfer.status()
    await transfer.cancel()
    this.account.bigFiles.reclaim?.soon(bytes)
    return transfer.status()
  }

  async saveBig(roomId, messageId, filePath) {
    const transfer = await this._transfer(roomId, messageId)
    await transfer.ready()
    if (transfer.status().state !== 'done') throw new Error("That file isn't all here yet")
    await this.account.bigFiles.fits(transfer.blob.byteLength, path.dirname(filePath))
    const blobs = new Hyperblobs(transfer.core.session())
    const hash = createHash('sha256')
    const ws = fs.createWriteStream(filePath)
    const closed = new Promise((resolve, reject) => {
      ws.on('error', reject)
      ws.on('close', resolve)
    })
    closed.catch(noop)
    try {
      for await (const block of blobs.createReadStream(transfer.blob, { wait: false })) {
        hash.update(block)
        if (!ws.write(block)) await new Promise((resolve) => ws.once('drain', resolve))
      }
      ws.end()
      await closed
      const expected = transfer.hash
      if (expected && b4a.toString(hash.digest(), 'hex') !== expected) {
        throw new Error("The file that came doesn't match the one that was sent")
      }
    } catch (err) {
      ws.destroy()
      await fs.promises.rm(filePath, { force: true })
      throw err
    } finally {
      await blobs.close()
    }
    return transfer.blob.byteLength
  }

  async _transfer(roomId, messageId) {
    const id = roomId + '/' + messageId
    const known = this.account._transfers.get(id)
    if (known) return await known
    const making = this._makeTransfer(roomId, messageId)
    this.account._transfers.set(id, making)
    try {
      const transfer = await making
      this.account._transfers.set(id, transfer)
      return transfer
    } catch (err) {
      this.account._transfers.delete(id)
      throw err
    }
  }

  async _makeTransfer(roomId, messageId) {
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.bigFiles) throw new Error(`Files over ${SEND_SIZE} can't be shared here`)
    const found = await room.clips.bigFile(messageId)
    if (!found) throw new Error('Message not found')
    const core = await this.account.bigFiles.get(found.key, found.encryption, room.hex)
    const onchange = (status) => this.account.emit('big-file', roomId, messageId, status)
    const transfer = new Transfer(core, found.file.blob, { onchange })
    transfer.hash = hashOf(found.file)
    await transfer.ready()
    return transfer
  }

  async _dropTransfers(roomId, ids) {
    for (const messageId of ids) {
      const id = roomId + '/' + messageId
      const transfer = this.account._transfers.get(id)
      if (!transfer) continue
      this.account._transfers.delete(id)
      await (await transfer).close()
    }
  }

  async watchFiles(roomId, messageId) {
    const incoming = await this._incomingOf(roomId, messageId)
    if (!(incoming instanceof Incoming)) return incoming
    if (!incoming.manual || this.account.roomOpen._keeping(roomId).asked.has(messageId)) {
      incoming.start()
    }
    return incoming.status()
  }

  async retryFiles(roomId, messageId) {
    const incoming = await this._incomingOf(roomId, messageId)
    if (!(incoming instanceof Incoming)) return incoming
    if (!incoming.manual) incoming.retry()
    return incoming.status()
  }

  unwatchFiles(roomId, messageId) {
    const id = roomId + '/' + messageId
    const known = this.account._incoming.get(id)
    if (!known) return
    this.account._incoming.delete(id)
    closeIncoming(known)
  }

  async _incomingOf(roomId, messageId) {
    const id = roomId + '/' + messageId
    let known = this.account._incoming.get(id)
    if (!known) {
      known = this._makeIncoming(roomId, messageId)
      this.account._incoming.set(id, known)
    }
    try {
      const incoming = await known
      if (!(incoming instanceof Incoming) && this.account._incoming.get(id) === known) {
        this.account._incoming.delete(id)
      }
      return incoming
    } catch (err) {
      if (this.account._incoming.get(id) === known) this.account._incoming.delete(id)
      throw err
    }
  }

  async _makeIncoming(roomId, messageId) {
    const room = this.account.roomOpen._keeping(roomId)
    const { parts, locked, pending, refused, voice } = await room.clips.fileParts(messageId)
    const told = { bytes: 0, size: 0, sources: 0, speed: null, left: null }
    if (locked) return { state: 'locked', ...told }
    if (pending) return { state: 'pending', ...told }
    if (refused) return { state: 'refused', ...told }
    const manual = !(await this._fetches(room, messageId))
    const message = await room.getMessage(messageId)
    const gif =
      !this.account.privacy.downloads && !room.asked.has(messageId) && isGifMessage(message)
    const limit = voice ? MAX_VOICE_BYTES : gif ? GIF_CAP * message.info.files.length : 0
    const incoming = new Incoming(parts, {
      manual,
      limit,
      onchange: (status) => {
        const progress = this._fileProgress(room, roomId, messageId, status, { gif, incoming })
        progress.catch(logged('file progress'))
      }
    })
    await incoming.ready()
    return incoming
  }

  async _fileProgress(room, roomId, messageId, status, { gif, incoming }) {
    const mine = !room.asked.has(messageId)
    if (status.state === 'refused') await incoming.quiet()
    if (status.state === 'refused' && !gif) await room.clips.refuseHere(messageId).catch(noop)
    const notGif =
      gif &&
      mine &&
      (status.state === 'refused' ||
        (status.state === 'done' && !(await this._gifsHere(room, messageId))))
    if (notGif) {
      room.fetches.set(messageId, false)
      if (status.state === 'refused') await room.clips.dropHere(messageId).catch(noop)
      status = { ...status, state: 'manual' }
    }
    this.account.emit('file-progress', roomId, messageId, status)
  }

  async _gifsHere(room, messageId) {
    for (const { core, blob } of (await room.clips.fileParts(messageId)).parts) {
      const blobs = new Hyperblobs(core.session())
      const [head] = await Promise.allSettled([blobs.get(blob, { start: 0, end: 5, wait: false })])
      await blobs.close()
      if (head.status !== 'fulfilled' || !isGif(head.value)) return false
    }
    return true
  }

  async startFile(roomId, { name, type, size }, { draft = '' } = {}) {
    const { uploads } = await (await this._sending(roomId)).clips.draftFor(draft)
    return uploads.start({ name, type, size })
  }

  async writeFile(roomId, uploadId, data) {
    return await this.account.roomOpen._room(roomId).clips.uploadOf(uploadId).write(uploadId, data)
  }

  async endFile(roomId, uploadId) {
    const { bytes, ...file } = await this.account.roomOpen
      ._room(roomId)
      .clips.uploadOf(uploadId)
      .end(uploadId)
    return { ...file, ...(bytes ? await this._mediaOf(bytes, file.type) : {}) }
  }

  async _mediaOf(source, type) {
    if (!this.account.preview) return {}
    return mediaOf(await this.account.preview(source, type))
  }

  abortFile(roomId, uploadId) {
    const room = this.account.roomOpen._room(roomId)
    try {
      room.clips.uploadOf(uploadId).abort(uploadId)
    } catch {}
  }

  async addFiles(roomId, { text, files, preview, studio, recording, ...fields }, ref = '') {
    const extras = extrasOf(fields, text, { files: true })
    if (studio !== undefined) {
      extras.studio = studioOf(studio)
      if (!extras.studio) throw new Error('studio must name a host, a call, a source and an offset')
    }
    const room = await this._sending(roomId)
    const link = recordingOf(recording)
    if (link && (await this.account.comments._knows(roomId, link.callId))) extras.recording = link
    const info = {
      at: Date.now(),
      files,
      ...extras,
      ...this.account.messages._previewFor(room, preview, text),
      ...(await this.account.messages._inviteCardFor(text))
    }
    return await room.clips.addFiles(text, info, ref)
  }

  async _sending(roomId) {
    this.account.roomOpen._keeping(roomId)
    return await this.account.roomOpen._posting(roomId)
  }

  async getFiles(roomId, messageId) {
    const room = this.account.roomOpen._keeping(roomId)
    const files = await room.clips.getFiles(messageId)
    if (!files) throw new Error('Message not found')
    const some = files.some((file) => isBlob(file?.blob))
    if (some && !(await this._fetches(room, messageId))) {
      return files.map(() => ({ link: null, manual: true }))
    }
    return files.map((file) => {
      if (!isBlob(file?.blob)) return { link: null }
      const type = SHOWN_TYPE.test(file.type) ? file.type : 'application/octet-stream'
      return { link: this.account.blobServer.getLink(file.blob.key, { blob: file.blob, type }) }
    })
  }

  typing(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (this.account.privacy.typing) live.presence.messages.sendTyping()
  }

  sendAudio(roomId, data, { seq, at, track = 'voice' }) {
    return this.account.roomOpen
      ._liveOf(roomId)
      .presence.streams.sendAudio(data, { seq, at, track })
  }

  sendVideo(roomId, data, { seq, at, key, track = 'camera' }) {
    return this.account.roomOpen
      ._liveOf(roomId)
      .presence.streams.sendVideo(data, { seq, at, key, track })
  }
}

async function allHere(room, messageId) {
  const { blocks, length } = await room.space.fileSpace(messageId)
  return length > 0 && blocks >= length
}

module.exports.allHere = allHere
