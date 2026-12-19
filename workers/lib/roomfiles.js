const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { signable } = require('./identity')
const { signedIn } = require('./lineage')
const { isTime } = require('./tasks')
const { replaces } = require('./checks')
const { roleIn, may } = require('./roles')

const OPS = ['file', 'folder', 'rename', 'move', 'version', 'delete']
const { TEXT, COUNT, BYTES, UNSEEN, shownName } = require('./limits')

const NAME_MAX = TEXT.fileName.max
const MAX_DEPTH = COUNT.folderDepth
const MAX_ITEMS = COUNT.roomFiles
const MAX_VERSIONS = COUNT.fileVersions
const MAX_SIZE = BYTES.bigFile
const OLDER_MAX = BYTES.olderRoomFile
const BIG = 100 * 1024 * 1024
const MAX_PROOF = BYTES.proof
const ITEM_ID = /^\d{15}-[0-9a-f]{8}$/
const DRIVE_PATH = /^\/(\d{15}-[0-9a-f]{8})\/\d{15}-[0-9a-f]{8}$/
const HASH = /^[0-9a-f]{64}$/
const TYPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/
const CONTROL = /[\u0000-\u001f\u007f]/
const SLASH = /[\\/]/
const COUNTER = 'room-files'
const DELETES = 'room-files-deleted'
const VERSIONS = 'room-file-versions'
const OVER = 'room-files-over'
const OVER_ITEM = 'room-file-over/'

function newFileId(at = Date.now()) {
  return String(at).padStart(15, '0') + '-' + b4a.toString(crypto.randomBytes(4), 'hex')
}

function isFileId(id) {
  return typeof id === 'string' && ITEM_ID.test(id)
}

function isName(name) {
  return (
    typeof name === 'string' &&
    name.length >= 1 &&
    name.length <= NAME_MAX &&
    !CONTROL.test(name) &&
    !SLASH.test(name) &&
    name !== '.' &&
    name !== '..' &&
    name === name.trim() &&
    !name.endsWith('.')
  )
}

function nameOf(text) {
  if (typeof text !== 'string') throw new Error('name must be text')
  let name = text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(UNSEEN, '')
    .replace(/[\\/]+/g, '-')
    .replace(/^[\s.]+|[\s.]+$/g, '')
  if (name.length > NAME_MAX) {
    const dot = name.lastIndexOf('.')
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : ''
    name = name.slice(0, NAME_MAX - ext.length).trim() + ext
  }
  if (!isName(name)) throw new Error(`name must be 1 to ${NAME_MAX} characters, without / or \\`)
  return name
}

function diskName(name) {
  const clean = name.replace(/[<>:"|?*]/g, '-')
  return /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(clean) ? '_' + clean : clean
}

function isKey(key) {
  return b4a.isBuffer(key) && key.byteLength === 32
}

function hasBytes(r) {
  const path = DRIVE_PATH.exec(r.path)
  return (
    isKey(r.drive) &&
    path !== null &&
    path[1] === r.id &&
    Number.isSafeInteger(r.seq) &&
    r.seq >= 1 &&
    Number.isSafeInteger(r.size) &&
    r.size >= 0 &&
    r.size <= MAX_SIZE &&
    HASH.test(r.hash) &&
    (r.type === '' || (r.type.length <= 100 && TYPE.test(r.type))) &&
    HASH.test(r.seal)
  )
}

function noBytes(r) {
  return (
    r.drive.byteLength === 0 &&
    r.path === '' &&
    r.seq === 0 &&
    r.size === 0 &&
    r.hash === '' &&
    r.type === '' &&
    r.seal === ''
  )
}

function isFileRecord(r) {
  if (!r || !isFileId(r.id) || !OPS.includes(r.op) || !isTime(r.at) || !isKey(r.key)) return false
  if (!b4a.isBuffer(r.proof) || r.proof.byteLength > MAX_PROOF) return false
  if (!b4a.isBuffer(r.drive) || typeof r.path !== 'string' || typeof r.hash !== 'string') {
    return false
  }
  if (typeof r.type !== 'string' || typeof r.name !== 'string' || typeof r.seal !== 'string') {
    return false
  }
  if (r.parent !== '' && !isFileId(r.parent)) return false
  if (r.parent === r.id) return false
  switch (r.op) {
    case 'file':
      return isName(r.name) && hasBytes(r)
    case 'folder':
      return isName(r.name) && noBytes(r)
    case 'rename':
      return isName(r.name) && r.parent === '' && noBytes(r)
    case 'move':
      return r.name === '' && noBytes(r)
    case 'version':
      return r.name === '' && r.parent === '' && hasBytes(r)
    default:
      return r.name === '' && r.parent === '' && noBytes(r)
  }
}

function changeOf(fields) {
  const { op } = fields
  const named = op === 'file' || op === 'folder' || op === 'rename'
  const placed = op === 'file' || op === 'folder' || op === 'move'
  const bytes = op === 'file' || op === 'version'
  return {
    id: fields.id,
    op,
    parent: (placed && fields.parent) || '',
    name: (named && fields.name) || '',
    drive: (bytes && fields.drive) || b4a.alloc(0),
    path: (bytes && fields.path) || '',
    seq: (bytes && fields.seq) || 0,
    size: (bytes && fields.size) || 0,
    hash: (bytes && fields.hash) || '',
    type: (bytes && fields.type) || '',
    seal: (bytes && fields.seal) || '',
    at: fields.at
  }
}

async function applyFile(data, context, roomKey) {
  if (!isFileRecord(data)) return
  if (!(await signedIn(context.view, data.proof, signable.roomFile(roomKey, data), data.key))) {
    return
  }
  const view = context.view
  if (await view.findOne('@capy/room-settings', {})) return
  const mute = await view.get('@capy/mutes', { target: data.key })
  if (mute && mute.muted) return
  const current = await view.get('@capy/file-items', { id: data.id })

  if (data.op === 'file' || data.op === 'folder') {
    if (current) return
    if ((await chainOf(view, data.parent)) === null) return
    const over = data.op === 'file' && data.size > OLDER_MAX
    const count = await countOf(view, COUNTER)
    const overs = await countOf(view, OVER)
    if (over ? count + overs >= MAX_ITEMS : count >= MAX_ITEMS) return
    if (over) {
      await view.insert('@capy/counters', { name: OVER, count: overs + 1 })
      await view.insert('@capy/counters', { name: OVER_ITEM + data.id, count: 1 })
    } else {
      await view.insert('@capy/counters', { name: COUNTER, count: count + 1 })
    }
    await view.insert('@capy/file-items', {
      id: data.id,
      kind: data.op,
      parent: data.parent,
      name: data.name,
      by: data.key,
      created: data.at,
      deleted: false,
      at: data.at,
      key: data.key
    })
    if (data.op === 'file') await addVersion(view, data)
    return
  }
  if (!current || current.deleted) return

  if (data.op === 'version') {
    if (current.kind !== 'file') return
    const same = await view.get('@capy/file-versions', { id: data.id, at: data.at, key: data.key })
    if (same && (same.size <= OLDER_MAX || data.size > OLDER_MAX)) return
    const range = { gte: { id: data.id }, lte: { id: data.id } }
    const versions = await view.find('@capy/file-versions', range).toArray()
    const older = versions.filter((one) => one.size <= OLDER_MAX).length
    if (data.size > OLDER_MAX ? versions.length >= MAX_VERSIONS : older >= MAX_VERSIONS) return
    await addVersion(view, data)
    return
  }
  if (data.op === 'delete') {
    if (!(await mayDelete(view, current, data.key))) return
    await view.insert('@capy/file-items', { ...current, deleted: true, at: data.at, key: data.key })
    const deletes = await view.get('@capy/counters', { name: DELETES })
    await view.insert('@capy/counters', { name: DELETES, count: (deletes ? deletes.count : 0) + 1 })
    return
  }
  if (!replaces(current, data, { keyTie: true })) return
  if (data.op === 'rename') {
    await view.insert('@capy/file-items', {
      ...current,
      name: data.name,
      at: data.at,
      key: data.key
    })
    return
  }
  const chain = await chainOf(view, data.parent)
  if (chain === null || chain.includes(data.id)) return
  await view.insert('@capy/file-items', {
    ...current,
    parent: data.parent,
    at: data.at,
    key: data.key
  })
}

async function countOf(view, name) {
  const counter = await view.get('@capy/counters', { name })
  return counter ? counter.count : 0
}

async function addVersion(view, data) {
  await view.insert('@capy/file-versions', versionOf(data))
  const counter = await view.get('@capy/counters', { name: VERSIONS })
  await view.insert('@capy/counters', { name: VERSIONS, count: (counter ? counter.count : 0) + 1 })
}

function versionOf(data) {
  const { id, at, key, drive, path, seq, size, hash, type, seal } = data
  return { id, at, key, drive, path, seq, size, hash, type, seal }
}

async function chainOf(view, id) {
  const chain = []
  while (id !== '') {
    if (chain.length >= MAX_DEPTH) return null
    const item = await view.get('@capy/file-items', { id })
    if (!item || item.kind !== 'folder' || item.deleted) return null
    chain.push(id)
    id = item.parent
  }
  return chain
}

async function mayDelete(view, item, key) {
  if (may.run(await roleIn(view, key))) return true
  if (!b4a.equals(item.by, key)) return false
  if (item.kind === 'file') return true
  const items = await view.find('@capy/file-items', {}).toArray()
  for (const one of insideOf(items, item.id)) {
    if (one.deleted || b4a.equals(one.by, key)) continue
    if (!(await view.get('@capy/counters', { name: OVER_ITEM + one.id }))) return false
  }
  return true
}

function insideOf(items, id) {
  const children = new Map()
  for (const item of items) {
    if (!children.has(item.parent)) children.set(item.parent, [])
    children.get(item.parent).push(item)
  }
  const inside = []
  const queue = [id]
  const seen = new Set(queue)
  while (queue.length) {
    for (const child of children.get(queue.shift()) || []) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      inside.push(child)
      if (child.kind === 'folder') queue.push(child.id)
    }
  }
  return inside
}

function goneFiles(items) {
  const byId = new Map(items.map((item) => [item.id, item]))
  const gone = new Set()
  for (const item of items) {
    if (item.kind !== 'file') continue
    for (
      let one = item, depth = 0;
      one && depth <= MAX_DEPTH + 1;
      one = byId.get(one.parent), depth++
    ) {
      if (one.deleted) {
        gone.add(item.id)
        break
      }
    }
  }
  return gone
}

const FILE_KEY = /^f-(\d{15}-[0-9a-f]{8})-(\d{15}-[0-9a-f]{8})$/
const SEAL = b4a.from('capy/file-seal')

function fileKeyId(version) {
  return 'f-' + version.id + '-' + version.path.slice(version.path.lastIndexOf('/') + 1)
}

function fileKeyOf(keyId) {
  const match = typeof keyId === 'string' ? FILE_KEY.exec(keyId) : null
  return match ? { id: match[1], path: '/' + match[1] + '/' + match[2] } : null
}

function sealOf(secret) {
  return b4a.toString(crypto.hash([SEAL, secret]), 'hex')
}

function versionId(version) {
  return version.at + '.' + b4a.toString(version.key, 'hex')
}

function parseVersionId(vid) {
  const match = typeof vid === 'string' ? /^(\d{1,16})\.([0-9a-f]{64})$/.exec(vid) : null
  if (!match || !isTime(Number(match[1]))) throw new Error('version must be a version id')
  return { at: Number(match[1]), key: b4a.from(match[2], 'hex') }
}

function newestFirst(a, b) {
  return b.at - a.at || b4a.compare(b.key, a.key)
}

function treeOf(items, versions) {
  const byId = new Map(items.map((item) => [item.id, item]))
  const latest = new Map()
  for (const version of versions) {
    if (!latest.has(version.id)) latest.set(version.id, [])
    latest.get(version.id).push(version)
  }
  for (const list of latest.values()) list.sort(newestFirst)
  const root = { folders: [], files: [], count: 0, size: 0 }
  const nodes = new Map([['', root]])
  const live = (item) => {
    for (let depth = 0; item; depth++) {
      if (item.deleted || depth > MAX_DEPTH) return false
      if (item.parent === '') return true
      item = byId.get(item.parent)
      if (item && item.kind !== 'folder') return false
    }
    return false
  }
  const shown = items.filter(
    (item) => live(item) && (item.kind === 'folder' || latest.has(item.id))
  )
  for (const item of shown) {
    const node = {
      id: item.id,
      kind: item.kind,
      name: shownName(item.name),
      shownAs: shownName(item.name),
      by: b4a.toString(item.by, 'hex'),
      at: item.created,
      changed: item.at
    }
    if (item.kind === 'folder') Object.assign(node, { folders: [], files: [], count: 0, size: 0 })
    else {
      const list = latest.get(item.id)
      const head = list[0]
      Object.assign(node, {
        size: head.size,
        type: head.type,
        hash: head.hash,
        big: head.size > BIG,
        version: versionId(head),
        versions: list.length
      })
    }
    nodes.set(item.id, node)
  }
  for (const item of shown) {
    const node = nodes.get(item.id)
    const parent = nodes.get(item.parent)
    parent[item.kind === 'folder' ? 'folders' : 'files'].push(node)
  }
  const tidy = (folder) => {
    const all = [...folder.folders, ...folder.files]
    const named = new Map()
    for (const node of all) {
      const key = node.name.toLowerCase()
      if (!named.has(key)) named.set(key, [])
      named.get(key).push(node)
    }
    for (const same of named.values()) {
      same.sort((a, b) => b.changed - a.changed || (a.id < b.id ? 1 : -1))
      same.forEach((node, i) => {
        if (i > 0) node.shownAs = numbered(node.name, i + 1)
      })
    }
    const order = (a, b) => a.shownAs.localeCompare(b.shownAs) || (a.id < b.id ? -1 : 1)
    folder.folders.sort(order)
    folder.files.sort(order)
    for (const child of folder.folders) tidy(child)
    folder.count = folder.files.length + folder.folders.reduce((sum, one) => sum + one.count, 0)
    folder.size =
      folder.files.reduce((sum, one) => sum + one.size, 0) +
      folder.folders.reduce((sum, one) => sum + one.size, 0)
  }
  tidy(root)
  return root
}

function numbered(name, n) {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return `${name} (${n})`
  return `${name.slice(0, dot)} (${n})${name.slice(dot)}`
}

function findNode(tree, id) {
  for (const file of tree.files) if (file.id === id) return file
  for (const folder of tree.folders) {
    if (folder.id === id) return folder
    const found = findNode(folder, id)
    if (found) return found
  }
  return null
}

function filesUnder(folder, prefix = []) {
  const files = folder.files.map((file) => ({ file, path: [...prefix, diskName(file.shownAs)] }))
  for (const child of folder.folders) {
    files.push(...filesUnder(child, [...prefix, diskName(child.shownAs)]))
  }
  return files
}

function versionsOf(versions) {
  return [...versions].sort(newestFirst).map((version) => ({
    version: versionId(version),
    at: version.at,
    by: b4a.toString(version.key, 'hex'),
    size: version.size,
    hash: version.hash,
    type: version.type,
    big: version.size > BIG
  }))
}

module.exports = {
  OPS,
  NAME_MAX,
  MAX_DEPTH,
  MAX_ITEMS,
  MAX_VERSIONS,
  MAX_SIZE,
  OLDER_MAX,
  BIG,
  COUNTER,
  DELETES,
  VERSIONS,
  OVER,
  OVER_ITEM,
  newFileId,
  isFileId,
  isName,
  nameOf,
  diskName,
  isFileRecord,
  changeOf,
  applyFile,
  insideOf,
  goneFiles,
  fileKeyId,
  fileKeyOf,
  sealOf,
  versionId,
  parseVersionId,
  newestFirst,
  treeOf,
  findNode,
  filesUnder,
  versionsOf
}
