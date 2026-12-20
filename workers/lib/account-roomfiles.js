const { performance } = require('perf_hooks')
const b4a = require('b4a')
const { createHash } = require('crypto')
const { fitsOn } = require('./bigfiles')
const { Rate } = require('./rate')
const roomfiles = require('./roomfiles')
const { walk, versionKey } = require('./drives')
const { may, runs } = require('./roles')
const { record } = require('./checks')
const fs = require('fs')
const path = require('path')
const { noop } = require('./account-store')

const FILES_BATCH = 50
const SAME = ['version', 'both', 'replace']

module.exports = class AccountRoomfiles {
  constructor(account) {
    this.account = account
  }

  _filesRoom(roomId) {
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Files need an identity')
    return room
  }

  async getRoomFiles(roomId) {
    const room = this._filesRoom(roomId)
    const versions = await room.files.getFileVersions()
    const items = await room.files.getFileItems()
    const tree = roomfiles.treeOf(items, versions)
    for (const { file } of roomfiles.filesUnder(tree)) {
      const head = versions.find(
        (one) => roomfiles.versionId(one) === file.version && one.id === file.id
      )
      file.here = await room.drives.has(head).catch(() => false)
      file.removed = room.cleared.has(clearedId(file.id))
    }
    return {
      tree,
      kept: await this._keptHere(room, items, versions),
      transfers: room.drives.list(),
      runs: may.run(await room.people.roleOf(this.account.identity.key)),
      keep: await this._keepOf(roomId)
    }
  }

  async _keptHere(room, items, versions) {
    const gone = roomfiles.goneFiles(items)
    const kept = []
    for (const item of items) {
      if (item.kind !== 'file' || !gone.has(item.id)) continue
      const own = versions.filter((one) => one.id === item.id)
      let size = 0
      for (const version of own) {
        if (await room.drives.has(version).catch(() => false)) size += version.size
      }
      if (size > 0) kept.push({ id: item.id, name: item.name, size })
    }
    return kept.sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1))
  }

  async removeRoomFileHere(roomId, { id } = {}) {
    const room = this._filesRoom(roomId)
    const removed = await this._removedFile(room, id)
    const node = removed || (await this._fileItem(room, id))
    const files = node.kind === 'file' ? [node] : roomfiles.filesUnder(node).map(({ file }) => file)
    const freed = { cleared: 0, bytes: 0 }
    for (const file of files) {
      const versions = await room.files.getFileVersions(file.id)
      await clearVersions(room, versions, freed)
      if (removed) await room.keys.drop(versions.map((one) => roomfiles.fileKeyId(one)))
      await room.cleared.add(clearedId(file.id), [])
    }
    this.account.emit('room-files-changed', roomId)
    return freed
  }

  async _removedFile(room, id) {
    if (!roomfiles.isFileId(id)) return null
    const items = await room.files.getFileItems()
    const item = items.find((one) => one.id === id)
    if (!item || item.kind !== 'file' || !roomfiles.goneFiles(items).has(id)) return null
    return { id, kind: 'file', name: item.name }
  }

  async getFileVersions(roomId, id) {
    const room = this._filesRoom(roomId)
    await this._fileItem(room, id, 'file')
    return roomfiles.versionsOf(await room.files.getFileVersions(id))
  }

  async _tree(room) {
    return roomfiles.treeOf(await room.files.getFileItems(), await room.files.getFileVersions())
  }

  async _fileItem(room, id, kind = null) {
    if (!roomfiles.isFileId(id)) throw new Error('id must be a file’s or a folder’s id')
    const node = roomfiles.findNode(await this._tree(room), id)
    if (!node || (kind && node.kind !== kind)) throw new Error('This isn’t in the room’s files')
    return node
  }

  async _folder(room, parent) {
    if (parent === '' || parent === undefined) return ''
    await this._fileItem(room, parent, 'folder')
    return parent
  }

  async checkRoomFiles(roomId, { parent = '', paths } = {}) {
    const room = this._filesRoom(roomId)
    checkPaths(paths)
    const top = await this._folder(room, parent)
    const { files } = placeUpload(await this._tree(room), top, await walk(paths))
    const runs = may.run(await room.people.roleOf(this.account.identity.key))
    const same = new Map()
    for (const { same: node } of files) {
      if (!node || same.has(node.id)) continue
      const mayReplace = runs || node.by === b4a.toString(this.account.identity.key, 'hex')
      same.set(node.id, { id: node.id, name: node.shownAs, size: node.size, mayReplace })
    }
    return [...same.values()]
  }

  addRoomFiles(roomId, opts = {}) {
    const queue = this.account._uploads.get(roomId) || Promise.resolve()
    const next = queue.then(() => this._addRoomFiles(roomId, opts))
    const settled = next.catch(noop)
    this.account._uploads.set(roomId, settled)
    settled.then(() => {
      if (this.account._uploads.get(roomId) === settled) this.account._uploads.delete(roomId)
    })
    return next
  }

  async _addRoomFiles(roomId, { parent = '', paths, ref = '', same = 'version' } = {}) {
    const room = await this.account.roomOpen._posting(roomId)
    this._filesRoom(roomId)
    checkPaths(paths)
    if (!SAME.includes(same)) throw new Error('same must be ' + SAME.join(', '))
    const top = await this._folder(room, parent)
    const found = await walk(paths)
    const tree = await this._tree(room)
    const { made, files: placed } = placeUpload(tree, top, found)
    const runs = may.run(await room.people.roleOf(this.account.identity.key))
    const me = b4a.toString(this.account.identity.key, 'hex')
    const files = []
    for (const item of placed) {
      const target = item.same
      if (target && same === 'replace' && !runs && target.by !== me) {
        throw new Error('Only whoever added it, the room’s owner or an admin can replace it')
      }
      const version = target && same === 'version' ? target.id : null
      files.push({
        path: item.path,
        id: version || roomfiles.newFileId(),
        name: item.name,
        parent: item.parent,
        version,
        replaces: target && same === 'replace' ? target.id : null,
        size: (await fs.promises.stat(item.path)).size
      })
    }
    const progress = { ref, bytes: 0, total: 0, files: 0, count: files.length, items: [] }
    const rate = new Rate()
    let told = -Infinity
    const tell = (force = false) => {
      if (!force && performance.now() - told < 250) return
      told = performance.now()
      Object.assign(progress, rate.read(progress.bytes, progress.total))
      this.account.emit('room-files-progress', roomId, { ...progress })
    }
    const identical = await this._sameBytes(room, tree, files, progress, tell)
    const going = files.filter((file) => !identical.has(file))
    progress.count = going.length
    progress.total = going.reduce((sum, file) => sum + file.size, 0)
    await this._filesFit(progress.total)
    progress.items = []
    tell(true)
    for (let i = 0; i < made.length; i += FILES_BATCH) {
      await room.files.setFiles(made.slice(i, i + FILES_BATCH))
    }
    for (let i = 0; i < going.length; i += FILES_BATCH) {
      const batch = going.slice(i, i + FILES_BATCH)
      progress.items = batch.map(({ id, name, parent, size }) => ({
        id,
        name,
        parent,
        size,
        bytes: 0
      }))
      const put = await room.drives.put(batch, {
        onProgress: (bytes, j) => {
          progress.bytes += bytes
          progress.items[j].bytes += bytes
          tell()
        }
      })
      const records = []
      put.forEach((bytes, j) => {
        const file = batch[j]
        records.push(
          file.version
            ? { op: 'version', ...bytes, id: file.id }
            : { op: 'file', ...bytes, id: file.id, parent: file.parent, name: file.name }
        )
        if (file.replaces) records.push({ op: 'delete', id: file.replaces })
      })
      await room.files.setFiles(records)
      for (const file of batch) {
        if (file.replaces) await this._dropHere(room, roomfiles.findNode(tree, file.replaces))
      }
      await this._trim(
        roomId,
        batch.map((file) => file.id)
      )
      progress.files += batch.length
      progress.items = []
      tell(true)
    }
    return {
      files: going.length,
      folders: made.length,
      identical: [...identical.values()]
    }
  }

  async _sameBytes(room, tree, files, progress, tell) {
    const live = new Set(roomfiles.filesUnder(tree).map(({ file }) => file.id))
    const sizes = new Map()
    for (const version of await room.files.getFileVersions()) {
      if (!live.has(version.id) || version.size === 0) continue
      if (!sizes.has(version.size)) sizes.set(version.size, [])
      sizes.get(version.size).push(version)
    }
    const identical = new Map()
    for (const file of files) {
      const candidates = sizes.get(file.size)
      if (!candidates) continue
      const item = { id: file.id, name: file.name, parent: file.parent, size: file.size }
      progress.items = [{ ...item, bytes: 0, checking: true }]
      tell(true)
      const hash = await hashFile(file.path, (bytes) => {
        progress.items[0].bytes += bytes
        tell()
      })
      const match = candidates.find((version) => version.hash === hash)
      if (match) identical.set(file, { name: file.name, id: match.id })
    }
    return identical
  }

  async addFileVersion(roomId, { id, path: filePath } = {}) {
    const room = await this.account.roomOpen._posting(roomId)
    this._filesRoom(roomId)
    await this._fileItem(room, id, 'file')
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
      throw new Error('path must be an absolute path')
    }
    await this._filesFit((await fs.promises.stat(filePath)).size)
    const [bytes] = await room.drives.put([{ path: filePath, id }])
    await room.files.setFiles([{ op: 'version', ...bytes, id }])
    await this._trim(roomId, [id])
  }

  async restoreFileVersion(roomId, { id, version } = {}) {
    const room = await this.account.roomOpen._posting(roomId)
    this._filesRoom(roomId)
    await this._fileItem(room, id, 'file')
    const { drive, path: at, seq, size, hash, type, seal } = await this._version(room, id, version)
    await room.files.setFiles([{ op: 'version', id, drive, path: at, seq, size, hash, type, seal }])
  }

  async addRoomFolder(roomId, { parent = '', name } = {}) {
    const room = await this.account.roomOpen._posting(roomId)
    this._filesRoom(roomId)
    const id = roomfiles.newFileId()
    const folder = await this._folder(room, parent)
    await room.files.setFiles([{ op: 'folder', id, parent: folder, name: roomfiles.nameOf(name) }])
    return id
  }

  async renameRoomFile(roomId, { id, name } = {}) {
    const room = await this.account.roomOpen._posting(roomId)
    this._filesRoom(roomId)
    await this._fileItem(room, id)
    await room.files.setFiles([{ op: 'rename', id, name: roomfiles.nameOf(name) }])
  }

  async moveRoomFile(roomId, { id, parent = '' } = {}) {
    const room = await this.account.roomOpen._posting(roomId)
    this._filesRoom(roomId)
    const node = await this._fileItem(room, id)
    const folder = await this._folder(room, parent)
    if (folder === id || (node.kind === 'folder' && roomfiles.findNode(node, folder))) {
      throw new Error('A folder can’t go inside itself')
    }
    await room.files.setFiles([{ op: 'move', id, parent: folder }])
  }

  async deleteRoomFile(roomId, { id } = {}) {
    const room = await this.account.roomOpen._posting(roomId)
    this._filesRoom(roomId)
    const node = await this._fileItem(room, id)
    const items = await room.files.getFileItems()
    const item = items.find((one) => one.id === id)
    const mine = (one) => b4a.equals(one.by, this.account.identity.key)
    const runs = may.run(await room.people.roleOf(this.account.identity.key))
    const inside = roomfiles.insideOf(items, id).filter((one) => !one.deleted)
    if (!runs && !(mine(item) && inside.every(mine))) {
      throw new Error(
        'Only whoever added it, the room’s owner or an admin can remove it from Files'
      )
    }
    await room.files.setFiles([{ op: 'delete', id }])
    const freed = await this._dropHere(room, node)
    this.account.emit('room-files-changed', roomId)
    return freed
  }

  async _dropHere(room, node) {
    const files = node.kind === 'file' ? [node] : roomfiles.filesUnder(node).map(({ file }) => file)
    const freed = { cleared: 0, bytes: 0 }
    for (const file of files) {
      const versions = await room.files.getFileVersions(file.id)
      await clearVersions(room, versions, freed, { drop: true })
      await room.keys.drop(versions.map((one) => roomfiles.fileKeyId(one)))
    }
    return freed
  }

  async setRoomFilesKeep(roomId, keep) {
    this._filesRoom(roomId)
    if (!Number.isInteger(keep) || keep < 0 || keep > roomfiles.MAX_VERSIONS) {
      throw new Error('keep must be 0 to ' + roomfiles.MAX_VERSIONS + ' versions')
    }
    this.account._keeps.set(roomId, keep)
    const file = this.account.roomOpen._filesOf(roomId).versions
    if (file) {
      await fs.promises.mkdir(path.dirname(file), { recursive: true })
      await fs.promises.writeFile(file, JSON.stringify({ v: 1, keep }))
    }
    const freed = await this._trim(roomId)
    this.account.emit('room-files-changed', roomId)
    return { keep, ...freed }
  }

  async _keepOf(id) {
    if (!this.account._keeps.has(id)) {
      let keep = 0
      try {
        const saved = JSON.parse(
          await fs.promises.readFile(this.account.roomOpen._filesOf(id).versions, 'utf8')
        )
        if (Number.isInteger(saved.keep) && saved.keep >= 0) keep = saved.keep
      } catch {}
      this.account._keeps.set(id, keep)
    }
    return this.account._keeps.get(id)
  }

  async _trim(roomId, ids = null, { except = null } = {}) {
    const room = this._filesRoom(roomId)
    const freed = { cleared: 0, bytes: 0 }
    const keep = await this._keepOf(roomId)
    if (keep === 0) return freed
    const versions = await room.files.getFileVersions()
    const live = new Set(roomfiles.filesUnder(await this._tree(room)).map(({ file }) => file.id))
    const byFile = new Map()
    for (const version of versions) {
      if (!live.has(version.id) || (ids && !ids.includes(version.id))) continue
      if (!byFile.has(version.id)) byFile.set(version.id, [])
      byFile.get(version.id).push(version)
    }
    const bytesOf = (one) => b4a.toString(one.drive, 'hex') + one.path
    for (const list of byFile.values()) {
      list.sort(roomfiles.newestFirst)
      const kept = new Set(list.slice(0, keep).map(bytesOf))
      for (const one of list) {
        const key = versionKey(one)
        const state = room.drives.transfers.get(key)?.state
        if (key === except || (state && state !== 'done' && state !== 'failed')) {
          kept.add(bytesOf(one))
        }
      }
      const old = list.slice(keep).filter((one) => !kept.has(bytesOf(one)))
      await clearVersions(room, old, freed)
    }
    return freed
  }

  async downloadRoomFile(roomId, { id, version = null } = {}) {
    const room = this._filesRoom(roomId)
    const node = await this._fileItem(room, id)
    if (node.kind === 'file') {
      const record = await this._version(room, id, version || node.version)
      await this._filesFit(await room.drives.missing(record))
      await room.cleared.delete([clearedId(id)])
      room.drives.download(record, { name: node.shownAs })
      return
    }
    const files = []
    let missing = 0
    for (const { file } of roomfiles.filesUnder(node)) {
      const record = await this._version(room, file.id, file.version)
      missing += await room.drives.missing(record)
      files.push({ file, record })
    }
    await this._filesFit(missing)
    for (const { file, record } of files) {
      await room.cleared.delete([clearedId(file.id)])
      room.drives.download(record, { name: file.shownAs, folder: id })
    }
  }

  async _filesFit(bytes, dir = null) {
    await fitsOn(dir || this.account.reclaim?.dir, bytes, {
      tree: !dir,
      statfs: this.account.reclaim?.statfs
    })
  }

  async _version(room, id, vid) {
    const { at, key } = roomfiles.parseVersionId(vid)
    const versions = await room.files.getFileVersions(id)
    const record = versions.find((one) => one.at === at && b4a.equals(one.key, key))
    if (!record) throw new Error('This version isn’t in the room’s files')
    return record
  }

  async controlDownload(roomId, { version, folder, action } = {}) {
    const room = this._filesRoom(roomId)
    if (!['pause', 'resume', 'cancel'].includes(action)) {
      throw new Error('action must be pause, resume or cancel')
    }
    const keys = folder
      ? room.drives
          .list()
          .filter((one) => one.folder === folder)
          .map((one) => one.version)
      : [version]
    if (action === 'resume') {
      let left = 0
      for (const key of keys) {
        const one = room.drives.transfers.get(key)
        if (one) left += one.total - one.bytes
      }
      await this._filesFit(left)
    }
    for (const key of keys) room.drives[action](key)
  }

  async saveRoomFile(roomId, { id, version = null, dest } = {}) {
    const room = this._filesRoom(roomId)
    if (typeof dest !== 'string' || !path.isAbsolute(dest) || dest.length > 4096) {
      throw new Error('dest must be an absolute path')
    }
    const node = await this._fileItem(room, id)
    if (node.kind === 'file') {
      const record = await this._version(room, id, version || node.version)
      await this._filesFit(record.size, path.dirname(dest))
      await room.drives.save(record, dest)
      return dest
    }
    const files = roomfiles.filesUnder(node)
    const records = []
    for (const { file } of files) {
      const record = await this._version(room, file.id, file.version)
      if (!(await room.drives.has(record))) throw new Error('Download the folder before saving it')
      records.push(record)
    }
    await this._filesFit(
      records.reduce((sum, one) => sum + one.size, 0),
      dest
    )
    const base = roomfiles.diskName(node.shownAs)
    let root = path.join(dest, base)
    for (let n = 2; await exists(root); n++) root = path.join(dest, `${base} (${n})`)
    await fs.promises.mkdir(root, { recursive: true })
    for (let i = 0; i < files.length; i++) {
      await room.drives.save(records[i], path.join(root, ...files[i].path))
    }
    return root
  }
}

function checkPaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 1000) {
    throw new Error('paths must be 1 to 1000 files or folders')
  }
  for (const one of paths) {
    if (typeof one !== 'string' || !path.isAbsolute(one) || one.length > 4096) {
      throw new Error('paths must be absolute paths')
    }
  }
}

function placeUpload(tree, top, found) {
  const folders = new Map([['', { id: top, node: top ? roomfiles.findNode(tree, top) : tree }]])
  const made = []
  const files = []
  for (const item of found) {
    const place = folders.get(item.names.slice(0, -1).join('/'))
    const name = item.names[item.names.length - 1]
    const same = place.node
      ? [...place.node.folders, ...place.node.files].find(
          (node) => node.name.toLowerCase() === name.toLowerCase()
        )
      : null
    if (item.kind === 'folder') {
      if (same && same.kind === 'folder') {
        folders.set(item.names.join('/'), { id: same.id, node: same })
        continue
      }
      const id = roomfiles.newFileId()
      made.push({ op: 'folder', id, parent: place.id, name })
      folders.set(item.names.join('/'), { id, node: null })
      continue
    }
    const file = same && same.kind === 'file' ? same : null
    files.push({ path: item.path, name, parent: place.id, same: file })
  }
  return { made, files }
}

function hashFile(file, onread) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const rs = fs.createReadStream(file)
    rs.on('data', (data) => {
      hash.update(data)
      onread(data.byteLength)
    })
    rs.on('error', reject)
    rs.on('end', () => resolve(hash.digest('hex')))
  })
}

async function clearVersions(room, versions, freed, opts = {}) {
  for (const version of versions) {
    const here = { bytes: 0 }
    if (!(await room.drives.clear(version, { ...opts, freed: here }).catch(() => false))) continue
    freed.cleared++
    freed.bytes += here.bytes
  }
}

function clearedId(id) {
  return 'f-' + id
}

async function exists(file) {
  try {
    await fs.promises.lstat(file)
    return true
  } catch {
    return false
  }
}
