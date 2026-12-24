const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const Hyperdrive = require('hyperdrive')
const { isBlob } = require('./files')
const idEnc = require('hypercore-id-encoding')
const { record } = require('./checks')
const { isFilesCore, FILES } = require('./drives')
const { CORE_KEY, noop } = require('./room-view')
const { settles } = require('./account-store')
const { basesCores } = require('./erase')
const logged = require('./logged')

const RESTORE_IDLE = 10 * 1000

module.exports = class RoomSpace {
  constructor(room) {
    this.room = room
  }

  async removeLocal(id) {
    const message = await this.room.base.view.get('@capy/messages', { id })
    if (!message || message.deleted) throw new Error('Message not found')
    const ranges = await this._rangesOf(message)
    if (ranges.length === 0) throw new Error('That message has no files')
    await this.room.cleared.add(
      id,
      ranges.map((range) => range.key)
    )
    const cleared = await this._clearRanges(ranges, message)
    this.room.clips._giveBack(cleared)
    return cleared.blocks
  }

  async restoreLocal(id, { idle = RESTORE_IDLE } = {}) {
    const message = await this.room.base.view.get('@capy/messages', { id })
    if (!message || message.deleted) throw new Error('Message not found')
    if (!this.room.cleared.has(id)) throw new Error('Those files are on this device')
    if (typeof message.info.big === 'string') throw new Error('Download it from its card')
    const ranges = await this._rangesOf(message)
    let blocks = 0
    let length = 0
    let complete = true
    for (const range of ranges) {
      const got = await this._downloadRange(range, idle)
      blocks += got.blocks
      length += got.length
      if (got.blocks < got.length) complete = false
    }
    if (!complete) {
      this.room.clips._giveBack(await this._clearRanges(ranges, message))
      throw new Error('Nobody online has these files right now')
    }
    await this.room.cleared.delete([id])
    return { blocks, length }
  }

  async _downloadRange(range, idle) {
    let got = { blocks: 0, length: 0 }
    await this._withCore(range, async (core, end) => {
      const download = core.download({ start: range.start, end })
      let timer = null
      const quiet = new Promise((resolve) => {
        const wait = () => {
          clearTimeout(timer)
          timer = setTimeout(resolve, idle)
        }
        core.on('download', wait)
        wait()
      })
      await Promise.race([download.done().catch(noop), quiet, this.room._closed.catch(noop)])
      clearTimeout(timer)
      download.destroy()
      got = { blocks: await core.count(range.start, end), length: end - range.start }
    })
    return got
  }

  async fileSpace(id) {
    const message = await this.room.base.view.get('@capy/messages', { id })
    if (!message) throw new Error('Message not found')
    let blocks = 0
    let length = 0
    for (const range of await this._rangesOf(message)) {
      await this._withCore(range, async (core, end) => {
        length += end - range.start
        blocks += await core.count(range.start, end)
      })
    }
    return { blocks, length }
  }

  async _clearAll(message) {
    return await this._clearRanges(await this._rangesOf(message), message)
  }

  async _clearRanges(ranges, message) {
    const cleared = { blocks: 0, main: 0, big: 0 }
    for (const range of ranges) {
      const { blocks, bytes } = await this._clearRange(range, message)
      cleared.blocks += blocks
      cleared[range.big ? 'big' : 'main'] += bytes
    }
    return cleared
  }

  async _rangesOf(message) {
    const info = message.info
    const ranges = []
    if (
      (message.box || message.deleted) &&
      (await this.room.clips._claims(message.id, info.media))
    ) {
      ranges.push({ key: info.media, start: 0, end: -1 })
    }
    if ((message.box || message.deleted) && (await this.room.clips._claims(message.id, info.big))) {
      ranges.push({ key: info.big, start: 0, end: -1, big: true })
    }
    let blobs = []
    if (message.deleted) blobs = Array.isArray(info.blobs) ? info.blobs : []
    else if (!message.box && Array.isArray(info.files)) blobs = info.files.map((file) => file?.blob)
    if (info.clip === true && typeof info.media !== 'string') {
      for (const record of await this.room.clips._fragmentRecords(message.id)) {
        blobs.push(record.blob)
      }
    }
    for (const blob of blobs) {
      if (!isBlob(blob)) continue
      const end = blob.blockOffset + blob.blockLength
      ranges.push({ key: blob.key, start: blob.blockOffset, end })
    }
    return ranges
  }

  async _clearRange(range, message) {
    let blocks = 0
    let bytes = 0
    await this._withCore(range, async (core, end) => {
      if (!(await this._mayClear(range, core, message))) return
      // counted first: Hypercore 11.39 answers { blocks: 0 } to clear's diff, whatever it cleared
      blocks = await core.count(range.start, end)
      bytes = Math.round((blocks * core.byteLength) / core.length)
      await core.clear(range.start, end)
    })
    return { blocks, bytes }
  }

  // A modified app can name any core, so never clear one this device knows as something else
  async _mayClear(range, core, message) {
    const id = b4a.toString(core.discoveryKey, 'hex')
    const base = this.room.base
    const room = [
      crypto.discoveryKey(base.key),
      base.local.discoveryKey,
      base.view.core.discoveryKey
    ]
    if (base.core) room.push(base.core.discoveryKey)
    if (room.some((one) => b4a.toString(one, 'hex') === id)) return false
    if (await base.view.get('@capy/writers', { key: core.key })) return false
    if (isFilesCore(core) || this.room._elsewhere(id)) return false
    if (range.big && !(await this.room.big.mayPurge(range.key, this.room.hex, true))) return false
    if (!core.keyPair?.secretKey) return true
    if (message.info.from !== b4a.toString(base.local.key, 'hex')) return false
    if (this.room.blobs && b4a.equals(core.key, this.room.blobs.core.key)) return true
    return await this.room.clips._claims(message.id, range.key)
  }

  // asks storage first: opening a core this device doesn't have would create it
  async _withCore(range, fn) {
    const store = range.big ? this.room.big?.store : this.room.store
    if (!store || !CORE_KEY.test(range.key)) return
    const key = idEnc.decode(range.key)
    if (!(await store.storage.hasCore(crypto.discoveryKey(key)))) return
    const core = store.get({ key })
    try {
      await core.ready()
      const end = range.end === -1 ? core.length : Math.min(range.end, core.length)
      if (end > range.start) await fn(core, end)
    } finally {
      await core.close()
    }
  }

  // no view read, so it works on a room whose view never caught up; a base whose local core
  // isn't set yet joined no topic
  async held() {
    const cores = []
    // a store closed under it (the account closing as the room leaves) names what it got so far
    await this._filesHeld(cores).catch(logged('files of a room'))
    if (!this.room.base?.local) return { cores, topics: [] }
    cores.push(...this._coresHere())
    // a base that did not open may not have opened its views: they are found on the disk by who signs them
    if (!this.room.opened) await this._viewsHeld(cores).catch(logged('views of a room'))
    return { cores, topics: [this.room.base.discoveryKey, ...this._topics()] }
  }

  async _viewsHeld(cores) {
    const { key, local } = this.room.base
    const writers = [key, local.key]
    for (const id of await basesCores(this.room.store, [{ key, writers }])) {
      cores.push(b4a.from(id, 'hex'))
    }
  }

  async _filesHeld(cores) {
    const files = this.room.store.namespace(FILES)
    try {
      for await (const discoveryKey of files.list(files.ns)) {
        cores.push(discoveryKey)
        // a drive's bytes sit in a core with no name: its key comes from the drive's manifest, read from storage
        const auth = await files.getAuth(discoveryKey)
        const content =
          auth?.manifest?.version > 0 && Hyperdrive.getContentKey(auth.manifest, auth.key)
        if (content) cores.push(crypto.discoveryKey(content))
      }
    } finally {
      await files.close()
    }
  }

  async forget(held = null) {
    const { cores, topics } = held ?? (await this.held())
    if (this.room.opened && this.room.closing === null && this.room.drives) {
      const drives = this.room.files._fileDrives().then((keys) => this.room.drives.coresOf(keys))
      // others' drives are named in the view, which may wait for blocks no peer sends
      if (await settles(drives)) cores.push(...(await drives))
    }
    await this.room.close()
    for (const topic of topics) await this.room.swarm.leave(topic)
    return cores
  }

  async erasable(live = true) {
    const open = live && this.room.opened
    const cores = open ? this._coresHere() : (await this.held()).cores
    if (open && this.room.drives) {
      cores.push(...(await this.room.drives.coresOf(await this.room.files._fileDrives())))
    }
    return cores
  }

  _coresHere() {
    const keys = new Map()
    const add = (discoveryKey) => keys.set(b4a.toString(discoveryKey, 'hex'), discoveryKey)
    add(crypto.discoveryKey(this.room.base.key))
    add(this.room.base.local.discoveryKey)
    for (const session of this.room.store.sessions) add(session.discoveryKey)
    for (const session of this.room.base.store.sessions) add(session.discoveryKey)
    return [...keys.values()]
  }

  _topics() {
    return [...this.room.blobCores.values()].map((core) => core.discoveryKey)
  }

  async leftHere() {
    if (!this.room.identity) return false
    const gone = await this.room.base.view.get('@capy/departures', { key: this.room.identity.key })
    return gone !== null && !gone.back
  }
}
