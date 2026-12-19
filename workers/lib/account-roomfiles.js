// Account's methods for a room's Files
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

const FILES_BATCH = 50 // files of an upload streamed in, then placed with one append
// What a same name in an upload does: a new version, a file beside it, or one in
// its place
const SAME = ['version', 'both', 'replace']

module.exports = class AccountRoomfiles {
  constructor(account) {
    this.account = account
  }

  // A room that has Files, for an identity: any open one but a secure one, which has none
  _filesRoom(roomId) {
    const room = this.account.roomOpen._keeping(roomId)
    if (!this.account.identity) throw new Error('Files need an identity')
    return room
  }

  // The tree (roomfiles.treeOf), this device's downloads, and whether this identity deletes
  // anyone's files (the room's owner or an admin; anyone deletes their own)
  // Each file node says `here` (its newest version is all on this device) and `removed` (this
  // device removed it, "Remove from this device", and hasn't downloaded it again)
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
      keep: await this._keepOf(roomId) // the versions this device keeps the bytes of
    }
  }

  // Files someone removed from Files whose bytes are still on this device (a removal
  // touches nobody's copy), so this person can free them: [{ id, name, size }], by name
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

  // "Remove from this device" (anyone, as 9.9's for chat files): every version of a file, or of
  // every file in a folder, off this device; the tree keeps it for everyone and it can be
  // downloaded again. Kept in the room's cleared list (cleared.js), so it stays so after a
  // restart. A file someone removed from Files has nothing else here, and its versions'
  // keys go too. The bytes leave the disk once the store compacts (reclaim.js). Resolves
  // with { cleared, bytes }: how many versions had bytes here, and how many bytes of their blocks
  async removeRoomFileHere(roomId, { id } = {}) {
    const room = this._filesRoom(roomId)
    const removed = await this._removedFile(room, id) // one removed from Files, kept here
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

  // A file someone removed from Files (its item, as the tree would name it), or null
  async _removedFile(room, id) {
    if (!roomfiles.isFileId(id)) return null
    const items = await room.files.getFileItems()
    const item = items.find((one) => one.id === id)
    if (!item || item.kind !== 'file' || !roomfiles.goneFiles(items).has(id)) return null
    return { id, kind: 'file', name: item.name }
  }

  // A file's versions, newest first
  async getFileVersions(roomId, id) {
    const room = this._filesRoom(roomId)
    await this._fileItem(room, id, 'file')
    return roomfiles.versionsOf(await room.files.getFileVersions(id))
  }

  async _tree(room) {
    return roomfiles.treeOf(await room.files.getFileItems(), await room.files.getFileVersions())
  }

  // An item of the tree that is there, of a kind ('file', 'folder', or either), or an error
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

  // What an upload would put where a file of the same name already is: the files
  // of the folders it goes to whose names a file of it has (inside a picked folder too, when it
  // goes into a folder of the same name), as the view asks before anything is read: [{ id, name,
  // size, mayReplace }] (mayReplace: this person may take it out of Files, as a delete)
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

  // Files and folders off disk into the room (the paths the system's dialog or a drop gave):
  // { parent, paths, ref, same }. A folder keeps its folders, and goes into one of its name that
  // is there. A file with the name of one in the folder it goes to (the view asked first)
  // is, by `same`: 'version', a new version of that file (as before 1.0.12, and the default);
  // 'both', a file of its own beside it ("name (2)"); 'replace', a file of its own that takes its
  // place, the other leaving Files as a delete does (by whoever may delete it). A file whose bytes
  // a file of the room's Files already has (the same size, then the same SHA-256, read off disk
  // before anything is stored) isn't stored again: it's said in `identical`. Bytes go in
  // batches of FILES_BATCH files streamed into this device's drive, each batch's records in one
  // append, one upload of a room after the other (so a second upload of a file sees the first).
  // Progress goes out as `room-files-progress` { ref, bytes, total, files, count, items: [{ id,
  // name, parent, size, bytes, checking }] (the batch going in now, or being compared) }, at most
  // every 250 ms. Resolves with { files, folders, identical: [{ name, id }] }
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
    let told = 0
    const tell = (force = false) => {
      if (!force && Date.now() - told < 250) return
      told = Date.now()
      Object.assign(progress, rate.read(progress.bytes, progress.total))
      this.account.emit('room-files-progress', roomId, { ...progress })
    }
    // A file the room's Files already has byte for byte goes no further
    const identical = await this._sameBytes(room, tree, files, progress, tell)
    const going = files.filter((file) => !identical.has(file))
    progress.count = going.length
    progress.total = going.reduce((sum, file) => sum + file.size, 0)
    await this._filesFit(progress.total) // before anything of it is written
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

  // The files of an upload whose bytes a file of the room's Files has already: Map file ->
  // { name, id } (the one that has them). Only a size some version has is read off disk, its
  // SHA-256 told as the file being compared ({ checking: true }); an empty file is no file's
  async _sameBytes(room, tree, files, progress, tell) {
    const live = new Set(roomfiles.filesUnder(tree).map(({ file }) => file.id))
    const sizes = new Map() // size -> [version]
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

  // A new version of a file, from a file on disk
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
    await this._trim(roomId, [id]) // the versions kept here
  }

  // An older version made the current one again: a new version record that names the same
  // bytes (nothing is uploaded again, and every version stays in the history)
  async restoreFileVersion(roomId, { id, version } = {}) {
    const room = await this.account.roomOpen._posting(roomId)
    this._filesRoom(roomId)
    await this._fileItem(room, id, 'file')
    const { drive, path: at, seq, size, hash, type, seal } = await this._version(room, id, version)
    await room.files.setFiles([{ op: 'version', id, drive, path: at, seq, size, hash, type, seal }])
  }

  // A new folder, named by the view: resolves with its id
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

  // Into another folder ('' for the top), never into itself or a folder inside it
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

  // By whoever placed it (a folder: with nothing of anyone else's in it), the room's owner or
  // an admin, as apply checks. It leaves the room's Files for everyone, and this device stops
  // sharing it: its versions' bytes go from this device's own drive and any copy here is
  // cleared, and their keys go from this device; the bytes leave the disk once the store
  // compacts (reclaim.js). Nobody else's device is asked or made to do anything: what is on
  // someone else's computer stays theirs, and people who downloaded it keep their copy and its
  // key. Resolves with { cleared, bytes }, as removeRoomFileHere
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

  // A node of the tree off this device for good (Remove from Files, and Replace): every
  // version of its files cleared, this device's own drive dropping them, and their keys gone.
  // Resolves with { cleared, bytes }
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

  // How many versions of each file keep their bytes on this device: 0 for all of
  // them (the default), else the newest that many. A setting of this device's, per room, in a
  // small file next to the freed-up list (a room left takes it). Every version stays in the
  // history; the others' bytes are cleared here, as Remove from this device does, and come again
  // on Download. Resolves with { keep, cleared, bytes }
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
      } catch {} // none yet, or one that can't be read: every version stays
      this.account._keeps.set(id, keep)
    }
    return this.account._keeps.get(id)
  }

  // The bytes of the versions past the newest `keep` of each file (of `ids`, or all of the
  // room's), off this device; never the bytes a version kept names (a restored one names an
  // older one's), nor `except`'s (a version just downloaded on purpose, by its download key)
  async _trim(roomId, ids = null, { except = null } = {}) {
    const room = this._filesRoom(roomId)
    const freed = { cleared: 0, bytes: 0 }
    const keep = await this._keepOf(roomId)
    if (keep === 0) return freed
    const versions = await room.files.getFileVersions()
    // the files of the tree only: what someone removed from Files is the person's to free here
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
        // nor one on its way here now: the person asked for it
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

  // Download: a file (its newest version, or the one named), or every file of a folder,
  // once what is still to come fits on this disk (a file of the room's Files has no cap)
  async downloadRoomFile(roomId, { id, version = null } = {}) {
    const room = this._filesRoom(roomId)
    const node = await this._fileItem(room, id)
    if (node.kind === 'file') {
      const record = await this._version(room, id, version || node.version)
      await this._filesFit(await room.drives.missing(record))
      await room.cleared.delete([clearedId(id)]) // back on this device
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

  // `bytes` more of a room's Files must fit on the disk of this device's store, with room
  // for the drives' trees, or on the disk of `dir`, where a save writes them, before anything is
  // written: as a big file's (bigfiles.fitsOn, NO_SPACE when they don't). The store's disk is the
  // one its reclaim watches
  async _filesFit(bytes, dir = null) {
    await fitsOn(dir || this.account.reclaim?.dir, bytes, {
      tree: !dir,
      statfs: this.account.reclaim?.statfs
    })
  }

  // A version's record by its id ('<at>.<key>')
  async _version(room, id, vid) {
    const { at, key } = roomfiles.parseVersionId(vid)
    const versions = await room.files.getFileVersions(id)
    const record = versions.find((one) => one.at === at && b4a.equals(one.key, key))
    if (!record) throw new Error('This version isn’t in the room’s files')
    return record
  }

  // Pause, resume or cancel one of this device's downloads, by its version ('<id>@<at>.<key>');
  // a folder's (its id) goes for every file of it. A resume once what is left fits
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

  // A downloaded file to a place on disk the system's save dialog gave (`dest`, the file's own
  // path), or a downloaded folder into one (`dest`, the folder it goes in, under its name, or
  // its name and a number when that is taken). Resolves with the path written
  async saveRoomFile(roomId, { id, version = null, dest } = {}) {
    const room = this._filesRoom(roomId)
    if (typeof dest !== 'string' || !path.isAbsolute(dest) || dest.length > 4096) {
      throw new Error('dest must be an absolute path')
    }
    const node = await this._fileItem(room, id)
    if (node.kind === 'file') {
      const record = await this._version(room, id, version || node.version)
      await this._filesFit(record.size, path.dirname(dest)) // on the disk it goes to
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
      dest // the folder it goes in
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

// Where what an upload holds (drives.walk) goes in the tree, below the folder `top`: a folder
// into one of its name that is there, else a new one ({ made: its records }); a file into its
// folder, with the file of its name there, if any ({ files: [{ path, name, parent, same }] })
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

// A file's SHA-256 off disk, as hex, streamed; onread(bytes) as it goes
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

// Every version of a file off this device (Drives#clear, `opts` its options), counted in `freed`
// ({ cleared, bytes }): the versions that had bytes here, and those bytes, each once (a restored
// version names the bytes of an older one). One that can't be cleared leaves the others to go
async function clearVersions(room, versions, freed, opts = {}) {
  for (const version of versions) {
    const here = { bytes: 0 }
    if (!(await room.drives.clear(version, { ...opts, freed: here }).catch(() => false))) continue
    freed.cleared++
    freed.bytes += here.bytes
  }
}

// A file of a room's Files on the room's cleared list (cleared.js keeps chat messages there
// too; the prefix keeps the two apart)
function clearedId(id) {
  return 'f-' + id
}

// Whether something is at a path on disk
async function exists(file) {
  try {
    await fs.promises.lstat(file)
    return true
  } catch {
    return false
  }
}
