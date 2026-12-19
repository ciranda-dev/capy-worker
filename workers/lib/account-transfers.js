// Account's methods for files and video messages coming and going, big files included
const logged = require('./logged')
const Hyperblobs = require('hyperblobs')
const b4a = require('b4a')
const { createHash } = require('crypto')
const { SEND_SIZE, hashOf, isBlob, mediaOf } = require('./files')
const { Transfer } = require('./bigfiles')
const { Incoming, closeIncoming } = require('./incoming')
const { isGifMessage, isGif, GIF_CAP } = require('./fetching')
const { MAX_VOICE_BYTES } = require('./rules')
const { Rate } = require('./rate')
const { extrasOf } = require('./actions')
const fs = require('fs')
const path = require('path')
const { noop } = require('./account-store')

const CLIP_TYPE = 'video/webm' // what the blob server says a video message's pieces are
// Types the blob server says as they are, so photos, videos and sounds play in the view;
// anything else is served as bytes to save, never as something a page could run
const SHOWN_TYPE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|video\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+)$/

module.exports = class AccountTransfers {
  constructor(account) {
    this.account = account
  }

  // A video message: it's in the room from the start, and its pieces follow while it
  // records, so the others can watch it live. Returns the clip's id
  // A voice message is a clip of kind 'voice': its pieces go in as they were recorded
  // (no voice filter any more), and its length and waveform are the window's
  async startClip(roomId, { kind } = {}) {
    this.account.roomOpen._keeping(roomId)
    const room = await this.account.roomOpen._posting(roomId)
    return await room.clips.addClip({ at: Date.now(), ...(kind && { kind }) })
  }

  async addClipChunk(roomId, clipId, data) {
    await this.account.roomOpen._room(roomId).clips.addFragment(clipId, data)
  }

  // meta: { duration, waveform } of a voice message, or null
  async endClip(roomId, clipId, meta = null) {
    await this.account.roomOpen._room(roomId).clips.endClip(clipId, meta)
  }

  // A video message's pieces as links the view can fetch, in order, and whether it ended.
  // Until it ends, the account sends 'clip' each time it grows
  async getClip(roomId, clipId) {
    const live = this.account.roomOpen._liveOf(roomId)
    this.account.roomOpen._keeping(roomId)
    const clip = await this._clipOf(live.room, clipId)
    if (!clip.done) live.clips.set(clipId, JSON.stringify(clip))
    return clip
  }

  async _clipOf(room, clipId) {
    const { fragments, done, meta, refused } = await room.clips.getClip(clipId)
    // No links to one this device doesn't fetch by itself: its card's Download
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
    if (meta) clip.meta = meta // a voice message's length and waveform, once it ended
    if (manual) clip.manual = true
    if (refused) clip.refused = refused // 'long' or 'big': a voice message no device takes
    return clip
  }

  // (fetching.js): whether this device fetches a message's attachments without
  // a click, decided once per message (again when the switch changes): asked for with Download;
  // all of it here already; with Download automatically on, yes, but a sender's video and voice
  // messages only so many a minute; off, GIFs of at most GIF_CAP. A big file, never (its card's
  // Download). A message whose key isn't here yet is decided once it is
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

  // Download, on a message's card (or a clip past the minute's): its attachments come
  // now. A video or voice message's links go to the view as 'clip'; a photo's or a file's it asks
  // for again (ipc.js answers 'files-asked'). Resolves with what's here, as watchFiles does
  async downloadFiles(roomId, messageId) {
    if (typeof messageId !== 'string') throw new Error('messageId must be a message id')
    const room = this.account.roomOpen._keeping(roomId)
    const message = await room.getMessage(messageId)
    if (!message) throw new Error('Message not found')
    room.asked.add(messageId)
    room.fetches.delete(messageId)
    this.unwatchFiles(roomId, messageId) // made again, as one asked for
    if (message.info.clip === true) {
      this.account.emit('clip', roomId, messageId, await this._clipOf(room, messageId))
    }
    return await this.watchFiles(roomId, messageId)
  }

  // Photos, videos and files, the docs' way: a file the view picked or dropped comes
  // as its path and is streamed off disk into the room's Hyperblobs core; a photo or a video
  // gets its preview and size here, in the worker (opts.preview, bare-media). Resolves with
  // the file as the message will share it. onProgress(bytes) while it's read
  // a send's files (`draft`, the send's ref) go into a core of their own, which the
  // message's delete shreds with it
  // A file over SEND_FILE (bigOver: 10 MB since 1.0.15, 25 MB from 1.0.10) is a big one:
  // it goes in a send of its own, in the big files' store, once this disk has room for its copy
  // (the only limit on its size since 1.0.15), with no preview (a video of many GB isn't read for
  // one). `ref` names the read, which cancelFile stops
  async addFilePath(roomId, filePath, { onProgress, draft = '', ref = null } = {}) {
    const room = await this._sending(roomId)
    const { size } = await fs.promises.stat(filePath)
    const big = size > this.account.bigOver
    if (big && this.account.bigFiles) await this.account.bigFiles.fits(size)
    const { uploads } = await room.clips.draftFor(draft, { big })
    // onProgress(bytes, { speed, steady }): how fast it is read (rate.js), and whether that has
    // been steady, for the view to say a time left over all the files of the send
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

  // A send given up while its files were read (a big file's Cancel): the read stops, and
  // what it wrote leaves the disk
  async cancelFile(roomId, draft) {
    await this.account.roomOpen._room(roomId).clips.dropDraft(draft)
  }

  // Where a big file of a room is on this device: { state, bytes, size, sources } (see
  // bigfiles.js Transfer). Nothing downloads until downloadBig
  async bigStatus(roomId, messageId) {
    const transfer = await this._transfer(roomId, messageId)
    await transfer.ready()
    return transfer.status()
  }

  // Download (or Resume): once the rest of it fits on this disk. It comes only from devices
  // directly connected to this one; the view hears 'big-file' as it goes
  async downloadBig(roomId, messageId) {
    const transfer = await this._transfer(roomId, messageId)
    await transfer.ready()
    const { state, bytes, size } = transfer.status()
    if (state === 'done' || state === 'downloading') return transfer.status()
    await this.account.bigFiles.fits(size - bytes)
    const room = this.account.roomOpen._keeping(roomId)
    if (room.cleared.has(messageId)) await room.cleared.delete([messageId]) // asked for again
    transfer.resume()
    return transfer.status()
  }

  // Pause: what came stays, after a restart too, and Download goes on from there
  async pauseBig(roomId, messageId) {
    const transfer = await this._transfer(roomId, messageId)
    transfer.pause()
    return transfer.status()
  }

  // Cancel: what came is cleared
  async cancelBig(roomId, messageId) {
    const transfer = await this._transfer(roomId, messageId)
    const { bytes } = transfer.status()
    await transfer.cancel()
    this.account.bigFiles.reclaim?.soon(bytes) // and its space comes back
    return transfer.status()
  }

  // Save: the whole file, read off its core (decrypted with its message's key) block by block into
  // the file the person picked, once that disk has room for it, waiting on the disk as it goes (the
  // memory it uses stays flat). Its SHA-256 is worked out as it's written, and a file that doesn't
  // match the one its message names is removed. Resolves with its size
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

  // The transfer of a big file's message, made the first time it's asked about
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
    transfer.hash = hashOf(found.file) // what Save checks
    await transfer.ready()
    return transfer
  }

  // A room's messages deleted: their transfers end, their cores already purged
  async _dropTransfers(roomId, ids) {
    for (const messageId of ids) {
      const id = roomId + '/' + messageId
      const transfer = this.account._transfers.get(id)
      if (!transfer) continue
      this.account._transfers.delete(id)
      await (await transfer).close()
    }
  }

  // The view shows a message's files: what this device has of them, { state, bytes, size,
  // sources }, and their download, said as 'file-progress' as it goes until unwatchFiles. State
  // 'locked' while the message's secret isn't here (nothing to download yet), and 'pending' for a
  // video or voice message that hasn't ended (its pieces still come: nothing to measure yet).
  // Voice and video messages are watched the same way: their pieces are their files
  async watchFiles(roomId, messageId) {
    const incoming = await this._incomingOf(roomId, messageId)
    if (!(incoming instanceof Incoming)) return incoming
    // One this device doesn't fetch by itself says what's here, 'manual'
    if (!incoming.manual || this.account.roomOpen._keeping(roomId).asked.has(messageId)) {
      incoming.start()
    }
    return incoming.status()
  }

  // Try again, after it failed (or the view's photo didn't load)
  async retryFiles(roomId, messageId) {
    const incoming = await this._incomingOf(roomId, messageId)
    if (!(incoming instanceof Incoming)) return incoming
    if (!incoming.manual) incoming.retry() // one that waits for Download goes on waiting
    return incoming.status()
  }

  // The view stopped showing them (scrolled away, another room): the download stops, what came
  // stays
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
      // a key may come, a clip may end: asked again then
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
    if (refused) return { state: 'refused', ...told } // a voice message nobody takes
    // One this device doesn't fetch by itself waits for Download; a voice
    // message takes no more than one may, and a GIF that came by itself no more than GIF_CAP
    // each, measured as they come, and must be a GIF before the view is told it's here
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

  // What a message's attachments are doing here, for the view. a voice message past what
  // one weighs is refused here and what came goes; a GIF that came by itself is told
  // here only once its bytes begin as a GIF's, and one heavier than it said goes (what came of it
  // too): either waits for Download, as any file does
  async _fileProgress(room, roomId, messageId, status, { gif, incoming }) {
    const mine = !room.asked.has(messageId) // came by itself
    if (status.state === 'refused') await incoming.quiet() // what was on its way, first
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

  // Whether every file of a message here begins as a GIF does (one that can't be read here isn't)
  async _gifsHere(room, messageId) {
    for (const { core, blob } of (await room.clips.fileParts(messageId)).parts) {
      const blobs = new Hyperblobs(core.session())
      const [head] = await Promise.allSettled([blobs.get(blob, { start: 0, end: 5, wait: false })])
      await blobs.close()
      if (head.status !== 'fulfilled' || !isGif(head.value)) return false
    }
    return true
  }

  // A file with no path (pasted): its bytes come in pieces. Resolves with the upload's id
  async startFile(roomId, { name, type, size }, { draft = '' } = {}) {
    const { uploads } = await (await this._sending(roomId)).clips.draftFor(draft)
    return uploads.start({ name, type, size })
  }

  // A piece of it; resolves with how many bytes are in so far
  async writeFile(roomId, uploadId, data) {
    return await this.account.roomOpen._room(roomId).clips.uploadOf(uploadId).write(uploadId, data)
  }

  // All of it is in: the file as the message will share it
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
    } catch {
      // it ended or never started
    }
  }

  // The message that shares them: a caption (maybe empty) and the files, checked by
  // files.filesMessage, all uploaded under `ref`, one core sealed with the message's key.
  // Resolves with the message's id
  async addFiles(roomId, { text, files, preview, ...fields }, ref = '') {
    const extras = extrasOf(fields, text, { files: true }) // a reply, mentions
    const room = await this._sending(roomId)
    const info = {
      at: Date.now(),
      files,
      ...extras,
      ...this.account.messages._previewFor(room, preview, text),
      ...(await this.account.messages._inviteCardFor(text))
    }
    return await room.clips.addFiles(text, info, ref)
  }

  // A room to send files to: one that keeps them (not a secure one), where you may post
  async _sending(roomId) {
    this.account.roomOpen._keeping(roomId)
    return await this.account.roomOpen._posting(roomId)
  }

  // A message's files as blob-server links the view can load, with the type the docs pass
  // so <img> and <video> get the right Content-Type and stream with range requests:
  // [{ link }] in the message's order (null for a record another app wrote wrong)
  async getFiles(roomId, messageId) {
    const room = this.account.roomOpen._keeping(roomId)
    const files = await room.clips.getFiles(messageId)
    if (!files) throw new Error('Message not found')
    // None to a message this device doesn't fetch by itself: its card's Download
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

  // The view is typing in a room. Sent only when the switch is on (presence also needs an
  // identity it can show, and sends nothing while you're hidden: Invisible, or online status off)
  typing(roomId) {
    const live = this.account.roomOpen._liveOf(roomId)
    if (this.account.privacy.typing) live.presence.messages.sendTyping()
  }

  // A frame of your live audio for everyone in the call right now
  sendAudio(roomId, data, { seq, at }) {
    return this.account.roomOpen._liveOf(roomId).presence.streams.sendAudio(data, { seq, at })
  }

  // A frame of your camera or your shared screen for everyone in the call right now
  sendVideo(roomId, data, { seq, at, key, track = 'camera' }) {
    return this.account.roomOpen
      ._liveOf(roomId)
      .presence.streams.sendVideo(data, { seq, at, key, track })
  }
}

// Whether every block of a message's attachments is on this device
async function allHere(room, messageId) {
  const { blocks, length } = await room.space.fileSpace(messageId)
  return length > 0 && blocks >= length
}
