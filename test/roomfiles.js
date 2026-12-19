const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const Corestore = require('corestore')
const Room = require('../workers/lib/room')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const files = require('../workers/lib/roomfiles')
const { walk } = require('../workers/lib/drives')
const { createSwarms, newIdentity } = require('./helpers')

// A room's Files: the tree's rules (names, records, apply, the tree the view shows).
// The drives' side is in test/drives.js, the account and the pipe in test/account-files.js
// and test/ipc-rooms.js
const id = (n) => String(1760000000000 + n).padStart(15, '0') + '-0a1b2c3d'
const DRIVE = b4a.alloc(32, 4)
const HASH = 'ab'.repeat(32)
const bytesOf = (item, n = 1) => ({
  drive: DRIVE,
  path: '/' + item + '/' + id(1000 + n),
  seq: 2,
  size: 10,
  hash: HASH,
  type: 'text/plain',
  seal: HASH
})

test('should take names that are one place in a folder', (t) => {
  for (const good of ['a', 'Q4 plan.pdf', '.env', 'x'.repeat(files.NAME_MAX), 'مستند']) {
    t.ok(files.isName(good), good)
  }
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', ' a', 'a ', 'a.', 'a\nb', 7, 'x'.repeat(201)]) {
    t.absent(files.isName(bad), JSON.stringify(bad))
  }
  t.is(files.nameOf(' a/b\n. '), 'a-b')
  t.is(files.nameOf('x'.repeat(250) + '.txt').length, files.NAME_MAX)
  t.ok(files.nameOf('x'.repeat(250) + '.txt').endsWith('.txt'), 'the extension stays')
  t.is(files.nameOf('y'.repeat(250)).length, files.NAME_MAX)
  t.exception(() => files.nameOf('..'), /name must be/)
  t.exception(() => files.nameOf(3), /text/)
  t.is(files.diskName('a:b?.txt'), 'a-b-.txt')
  t.is(files.diskName('CON.txt'), '_CON.txt')
  t.ok(files.isFileId(files.newFileId()))
  t.absent(files.isFileId('x'))
})

test('should know a record this app could have written, op by op', (t) => {
  const key = b4a.alloc(32, 1)
  const base = { id: id(1), parent: '', name: '', at: 5, key, proof: b4a.alloc(64) }
  const empty = { drive: b4a.alloc(0), path: '', seq: 0, size: 0, hash: '', type: '', seal: '' }
  const ok = [
    { ...base, op: 'file', name: 'a.txt', ...bytesOf(id(1)) },
    { ...base, op: 'file', name: 'a', ...bytesOf(id(1)), type: '' },
    { ...base, op: 'folder', name: 'Docs', parent: id(2), ...empty },
    { ...base, op: 'rename', name: 'b', ...empty },
    { ...base, op: 'move', parent: id(2), ...empty },
    { ...base, op: 'move', ...empty },
    { ...base, op: 'version', ...bytesOf(id(1)) },
    { ...base, op: 'delete', ...empty }
  ]
  for (const record of ok) t.ok(files.isFileRecord(record), record.op)
  const bad = [
    null,
    { ...ok[0], op: 'copy' },
    { ...ok[0], id: 'x' },
    { ...ok[0], at: -1 },
    { ...ok[0], key: b4a.alloc(3) },
    { ...ok[0], proof: 'x' },
    { ...ok[0], proof: b4a.alloc(5000) },
    { ...ok[0], drive: 'x' },
    { ...ok[0], type: 3 },
    { ...ok[0], parent: 'x' },
    { ...ok[0], parent: id(1) }, // itself
    { ...ok[0], name: '..' },
    { ...ok[0], path: '/' + id(9) + '/' + id(1000) }, // under another item
    { ...ok[0], path: '/../x' },
    { ...ok[0], seq: 0 },
    { ...ok[0], size: files.MAX_SIZE + 1 },
    { ...ok[0], hash: 'x' },
    { ...ok[0], seal: '' }, // bytes with no key
    { ...ok[0], seal: 3 },
    { ...ok[2], seal: HASH }, // a folder has none
    { ...ok[0], type: 'Not A Type' },
    { ...ok[2], size: 1 }, // a folder places no bytes
    { ...ok[3], parent: id(2) }, // a rename moves nothing
    { ...ok[4], name: 'x' }, // a move renames nothing
    { ...ok[6], name: 'x' },
    { ...ok[7], parent: id(2) }
  ]
  for (const record of bad) t.absent(files.isFileRecord(record), JSON.stringify(record?.op))
  // A file of any size a number counts exactly (10 GiB was the most before)
  t.is(files.MAX_SIZE, Number.MAX_SAFE_INTEGER)
  t.is(files.OLDER_MAX, 10 * 1024 * 1024 * 1024, 'what an app before 1.0.15 takes')
  t.ok(files.isFileRecord({ ...ok[0], size: 20e12 }), 'a file of 20 TB')
  t.ok(files.isFileRecord({ ...ok[6], size: files.OLDER_MAX + 1 }), 'a version over 10 GiB')
  t.alike(files.changeOf({ op: 'move', id: id(1), name: 'x', parent: id(2), size: 3, at: 1 }), {
    id: id(1),
    op: 'move',
    parent: id(2),
    name: '',
    drive: b4a.alloc(0),
    path: '',
    seq: 0,
    size: 0,
    hash: '',
    type: '',
    seal: '',
    at: 1
  })
  t.alike(files.parseVersionId('5.' + 'ab'.repeat(32)), { at: 5, key: b4a.alloc(32, 0xab) })
  t.exception(() => files.parseVersionId('x'), /version id/)
  t.exception(() => files.parseVersionId(7), /version id/)
})

test('should show the tree: folders first, names kept apart, deleted ones out', (t) => {
  const key = b4a.alloc(32, 1)
  const other = b4a.alloc(32, 2)
  const item = (n, kind, parent, name, fields = {}) => ({
    id: id(n),
    kind,
    parent: parent ? id(parent) : '',
    name,
    by: key,
    created: n,
    deleted: false,
    at: n,
    key,
    ...fields
  })
  const version = (n, at, size, by = key) => ({ id: id(n), at, key: by, ...bytesOf(id(n)), size })
  const items = [
    item(1, 'folder', 0, 'Design'),
    item(2, 'file', 1, 'a.txt'),
    item(3, 'file', 1, 'A.txt', { at: 9 }), // the same name on a disk that ignores case
    item(4, 'file', 0, 'zeta'),
    item(5, 'folder', 0, 'Gone', { deleted: true }),
    item(6, 'file', 5, 'inside-gone.txt'),
    item(7, 'file', 0, 'no-version'),
    item(8, 'file', 99, 'orphan'),
    item(9, 'file', 4, 'under-a-file'),
    item(10, 'file', 0, 'plain'),
    item(11, 'file', 0, 'Zeta', { at: 4 }), // the same name as 4, at the same time
    item(12, 'file', 0, 'caf\u00e9'), // two spellings of one name: é, and e with an accent
    item(13, 'file', 0, 'cafe\u0301'),
    item(14, 'file', 0, 'tie.txt'),
    item(15, 'file', 0, 'zeta', { at: 4 }), // and a third
    item(16, 'file', 0, 'cafe\u0301\u00ad'), // and a name that sorts as the others
    item(17, 'file', 0, 'caf\u00e9\u00ad'),
    item(0, 'file', 0, 'ZETA', { at: 4 }), // listed after the others, with an older id
    item(-1, 'file', 0, 'caf\u00e9\u00ad\u00ad')
  ]
  const versions = [
    version(2, 1, 100),
    version(2, 2, 150, other),
    version(3, 1, 50),
    version(4, 1, 7),
    version(6, 1, 1),
    version(8, 1, 1),
    version(9, 1, 1),
    version(10, 1, files.BIG + 1),
    version(11, 1, 3),
    version(12, 1, 3),
    version(13, 1, 3),
    version(15, 1, 3),
    version(16, 1, 3),
    version(17, 1, 3),
    version(0, 1, 3),
    version(-1, 1, 3),
    version(14, 5, 8, key),
    version(14, 5, 9, other) // at the same time from two devices: the bigger key's
  ]
  const tree = files.treeOf(items, versions)
  t.alike(
    tree.folders.map((one) => one.name),
    ['Design']
  )
  t.alike(
    tree.files.map((one) => one.shownAs),
    [
      'caf\u00e9\u00ad\u00ad',
      'caf\u00e9',
      'cafe\u0301',
      'cafe\u0301\u00ad',
      'caf\u00e9\u00ad',
      'plain',
      'tie.txt',
      'zeta',
      'Zeta (2)',
      'zeta (3)',
      'ZETA (4)'
    ],
    'a name with no extension is numbered whole; two spellings of one keep the same order'
  )
  t.alike(
    tree.files.map((one) => one.id),
    [id(-1), id(12), id(13), id(16), id(17), id(10), id(14), id(15), id(11), id(4), id(0)],
    'and the same on every device: at the same time, the bigger id keeps the name'
  )
  t.is(files.findNode(tree, id(14)).size, 9, 'the same time: the bigger signer key’s version')
  const design = tree.folders[0]
  t.alike(
    design.files.map((one) => one.shownAs),
    ['a (2).txt', 'A.txt'],
    'the newest keeps the name'
  )
  const a = files.findNode(tree, id(2))
  t.is(a.versions, 2)
  t.is(a.size, 150, 'the newest version')
  t.is(a.by, b4a.toString(key, 'hex'))
  t.ok(files.findNode(tree, id(10)).big)
  t.is(design.count, 2)
  t.is(design.size, 200)
  t.is(tree.count, 13)
  t.is(files.findNode(tree, id(6)), null, 'inside a deleted folder')
  t.is(files.findNode(tree, id(99)), null)
  t.alike(
    files.filesUnder(tree).map(({ path }) => path.join('/')),
    [
      'caf\u00e9\u00ad\u00ad',
      'caf\u00e9',
      'cafe\u0301',
      'cafe\u0301\u00ad',
      'caf\u00e9\u00ad',
      'plain',
      'tie.txt',
      'zeta',
      'Zeta (2)',
      'zeta (3)',
      'ZETA (4)',
      'Design/a (2).txt',
      'Design/A.txt'
    ]
  )
  t.alike(
    files.versionsOf(versions.filter((one) => one.id === id(2))).map((one) => one.size),
    [150, 100]
  )
  t.is(files.numbered ? 0 : 0, 0)
  t.alike([...files.goneFiles(items)], [id(6)])
  t.alike(
    files.insideOf(items, id(1)).map((one) => one.id),
    [id(2), id(3)]
  )
})

// A room on its own store, for apply's checks
async function openRoom(t, identity) {
  const [swarm] = await createSwarms(t, 1)
  const store = new Corestore(await t.tmp())
  const room = new Room(store, swarm, { identity })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  return room
}

test("should apply the room's Files: the first copy, folders, moves, deletes by whom (13.21)", async (t) => {
  const [owner, bea, cai] = [await newIdentity(), await newIdentity(), await newIdentity()]
  const room = await openRoom(t, owner)
  await room.people.setOwner()
  const record = (identity, fields, signer = identity) => {
    const data = { ...files.changeOf(fields), key: identity.key }
    data.proof = signer.sign(signable.roomFile(room.hex, data))
    return Dispatch.encode('@capy/set-room-file', data)
  }
  const apply = async (...records) => {
    await room.base.append(records)
    await room.base.update()
  }
  const item = (n) => room.files.getFileItem(id(n))
  await apply(
    record(bea, { op: 'folder', id: id(1), name: 'Bea', at: 1 }),
    record(bea, { op: 'folder', id: id(1), name: 'Taken', at: 2 }), // the first copy wins
    record(bea, { op: 'file', id: id(2), parent: id(1), name: 'b.txt', ...bytesOf(id(2)), at: 3 }),
    record(cai, { op: 'file', id: id(3), parent: id(1), name: 'c.txt', ...bytesOf(id(3)), at: 3 }),
    record(cai, { op: 'file', id: id(4), parent: id(2), name: 'x', ...bytesOf(id(4)), at: 3 }), // into a file
    record(cai, { op: 'folder', id: id(5), parent: id(9), name: 'x', at: 3 }), // no such folder
    record(cai, { op: 'folder', id: id(6), name: 'Forged', at: 3 }, bea), // signed by someone else
    record(cai, { op: 'rename', id: id(9), name: 'x', at: 4 }) // nothing to rename
  )
  t.is((await item(1)).name, 'Bea')
  t.ok(await item(2))
  t.ok(await item(3))
  t.absent(await item(4))
  t.absent(await item(5))
  t.absent(await item(6))

  // A rename or a move: the newest wins; never into itself or a folder inside it
  await apply(
    record(cai, { op: 'folder', id: id(7), parent: id(1), name: 'Inner', at: 5 }),
    record(cai, { op: 'rename', id: id(1), name: 'Newer', at: 9 }),
    record(bea, { op: 'rename', id: id(1), name: 'Older', at: 6 }),
    record(bea, { op: 'move', id: id(1), parent: id(7), at: 10 }), // into a folder inside it
    record(bea, { op: 'move', id: id(3), parent: id(7), at: 10 }),
    record(bea, { op: 'move', id: id(3), parent: id(9), at: 11 }) // no such folder
  )
  t.is((await item(1)).name, 'Newer')
  t.is((await item(1)).parent, '')
  t.is((await item(3)).parent, id(7))

  // Versions: of a file only, the first copy of a time and signer, from anyone
  await apply(
    record(cai, { op: 'version', id: id(2), ...bytesOf(id(2), 2), at: 12 }),
    record(cai, { op: 'version', id: id(2), ...bytesOf(id(2), 3), at: 12 }),
    record(cai, { op: 'version', id: id(1), ...bytesOf(id(1)), at: 12 })
  )
  t.is((await room.files.getFileVersions(id(2))).length, 2)
  t.is((await room.files.getFileVersions(id(1))).length, 0)

  // Two devices add a version at the same time: the next one is after them both
  const ahead = Date.now() + 3600 * 1000
  await apply(
    record(bea, { op: 'version', id: id(3), ...bytesOf(id(3), 2), at: ahead }),
    record(cai, { op: 'version', id: id(3), ...bytesOf(id(3), 3), at: ahead })
  )
  await room.files.setFiles([{ op: 'version', id: id(3), ...bytesOf(id(3), 4) }])
  const newest = (await room.files.getFileVersions(id(3)))
    .map((version) => version.at)
    .sort((a, b) => b - a)
  t.alike(newest.slice(0, 3), [ahead + 1, ahead, ahead], 'whatever the clock says')

  // Deletes: Cai can't delete Bea's file, nor Bea her folder with Cai's file in it
  await apply(
    record(cai, { op: 'delete', id: id(2), at: 13 }),
    record(bea, { op: 'delete', id: id(1), at: 13 })
  )
  t.absent((await item(2)).deleted)
  t.absent((await item(1)).deleted)
  await apply(record(bea, { op: 'delete', id: id(2), at: 14 }))
  t.ok((await item(2)).deleted, 'whoever added it deletes it')
  await apply(
    record(bea, { op: 'rename', id: id(2), name: 'back', at: 15 }),
    record(bea, { op: 'version', id: id(2), ...bytesOf(id(2), 4), at: 15 })
  )
  t.is((await item(2)).name, 'b.txt', 'a delete is final')
  await apply(record(cai, { op: 'delete', id: id(7), at: 16 }))
  t.ok((await item(7)).deleted, 'Cai deletes his folder with his own file in it')
  await apply(record(owner, { op: 'delete', id: id(1), at: 17 }))
  t.ok((await item(1)).deleted, 'the owner deletes anything')
  const counted = await room.base.view.get('@capy/counters', { name: files.DELETES })
  t.is(counted.count, 3)

  // Someone muted changes nothing
  await apply(
    Dispatch.encode(
      '@capy/set-mute',
      (() => {
        const data = { target: cai.key, muted: true, at: 20, key: owner.key }
        data.proof = owner.sign(signable.mute(room.hex, data))
        return data
      })()
    ),
    record(cai, { op: 'folder', id: id(8), name: 'Muted', at: 21 })
  )
  t.absent(await item(8))
  await apply(
    Dispatch.encode('@capy/set-room-file', {
      ...files.changeOf({ op: 'x', id: 'x', at: 1 }),
      key: cai.key,
      proof: b4a.alloc(1)
    })
  )
  t.pass('a record that is no record changes nothing')
})

test('should read what an upload holds off disk', async (t) => {
  const top = path.join(await t.tmp(), 'Up')
  await fs.promises.mkdir(path.join(top, 'In', 'Deeper'), { recursive: true })
  await fs.promises.writeFile(path.join(top, 'a.txt'), 'a')
  await fs.promises.writeFile(path.join(top, 'In', 'b.txt'), 'b')
  await fs.promises.writeFile(path.join(top, 'In', 'bad.'), 'b') // a name the tree can't take as is
  await fs.promises.symlink(path.join(top, 'a.txt'), path.join(top, 'link'))
  const found = await walk([top])
  t.alike(
    found.map((one) => one.kind + ':' + one.names.join('/')),
    [
      'folder:Up',
      'folder:Up/In',
      'folder:Up/In/Deeper',
      'file:Up/In/b.txt',
      'file:Up/In/bad',
      'file:Up/a.txt'
    ]
  )
  let deep = path.join(await t.tmp(), 'deep')
  const root = deep
  for (let i = 0; i < files.MAX_DEPTH + 2; i++) deep = path.join(deep, 'd')
  await fs.promises.mkdir(deep, { recursive: true })
  await t.exception(walk([root]), /deep/)
})

test('should know a file key’s id, and stop at a folder that holds itself', (t) => {
  const version = { id: id(1), path: '/' + id(1) + '/' + id(1000) }
  t.alike(files.fileKeyOf(files.fileKeyId(version)), { id: id(1), path: version.path })
  t.is(files.fileKeyOf('not a key'), null)
  t.is(files.fileKeyOf(7), null, 'nor is anything but text')
  t.is(files.fileKeyOf(null), null)

  // Folders that hold each other (apply never makes it) list each once and end
  const by = b4a.alloc(32, 1)
  const folder = (n, parent) => ({
    id: id(n),
    kind: 'folder',
    parent: id(parent),
    by,
    deleted: false
  })
  const items = [folder(1, 2), folder(2, 1), { ...folder(3, 1), kind: 'file' }]
  t.alike(
    files.insideOf(items, id(1)).map((one) => one.id),
    [id(2), id(3)],
    'each once'
  )
})

// apply's rules for the limits of a room's Files, on a view of its own
test('should place nothing past the items a room keeps, nor in a secure room (13.21)', async (t) => {
  const owner = await newIdentity()
  const rows = {}
  const inserted = []
  const view = {
    findOne: async (collection) => rows[collection] || null,
    get: async (collection, key) => rows[collection + ':' + (key.id || key.name)] || null,
    insert: async (collection, row) => inserted.push([collection, row])
  }
  const record = (fields) => {
    const data = { ...files.changeOf(fields), key: owner.key }
    data.proof = owner.sign(signable.roomFile('room', data))
    return data
  }
  const folder = record({ op: 'folder', id: id(1), name: 'Docs', at: 1 })

  rows['@capy/counters:' + files.COUNTER] = { name: files.COUNTER, count: files.MAX_ITEMS }
  await files.applyFile(folder, { view }, 'room')
  t.alike(inserted, [], 'a room with all its items placed takes no more')
  rows['@capy/counters:' + files.COUNTER] = { name: files.COUNTER, count: files.MAX_ITEMS - 1 }
  await files.applyFile(folder, { view }, 'room')
  t.is(inserted.length, 2, 'one less, and it counts and places it')

  // A file over OLDER_MAX counts apart, and goes in only while all of them are under
  // MAX_ITEMS; the others are counted as an app before 1.0.15 counts them, whatever is over it
  const over = record({ op: 'file', id: id(2), name: 'big.iso', ...bytesOf(id(2)), at: 2 })
  over.size = files.OLDER_MAX + 1
  over.proof = owner.sign(signable.roomFile('room', over))
  inserted.length = 0
  rows['@capy/counters:' + files.OVER] = { name: files.OVER, count: 1 }
  await files.applyFile(over, { view }, 'room')
  t.alike(inserted, [], 'with all of them placed, none over it either')
  rows['@capy/counters:' + files.COUNTER] = { name: files.COUNTER, count: files.MAX_ITEMS - 2 }
  await files.applyFile(over, { view }, 'room')
  t.alike(
    inserted.slice(0, 2).map(([collection, row]) => [collection, row.name, row.count]),
    [
      ['@capy/counters', files.OVER, 2],
      ['@capy/counters', files.OVER_ITEM + id(2), 1]
    ],
    'one over it: counted apart, and marked'
  )
  inserted.length = 0
  delete rows['@capy/counters:' + files.OVER]
  rows['@capy/counters:' + files.COUNTER] = { name: files.COUNTER, count: files.MAX_ITEMS - 1 }
  rows['@capy/counters:' + files.OVER] = { name: files.OVER, count: 5 }
  await files.applyFile(folder, { view }, 'room')
  t.is(inserted.length, 2, 'the others as an app before 1.0.15 counts them: the ones over aside')

  inserted.length = 0
  rows['@capy/room-settings'] = { capacity: 3 } // a secure room
  await files.applyFile(folder, { view }, 'room')
  t.alike(inserted, [], 'a secure room has no Files')
})

test('should keep a file’s versions and a folder’s depth to their limits (13.21)', async (t) => {
  const [owner, bea] = [await newIdentity(), await newIdentity()]
  const room = await openRoom(t, owner)
  await room.people.setOwner()
  let at = 0
  const records = []
  const add = (fields) => {
    const data = { ...files.changeOf({ ...fields, at: ++at }), key: bea.key }
    data.proof = bea.sign(signable.roomFile(room.hex, data))
    records.push(Dispatch.encode('@capy/set-room-file', data))
  }
  const flush = async () => {
    await room.base.append(records.splice(0))
    await room.base.update()
  }

  // A file keeps its first MAX_VERSIONS versions, and no more
  add({ op: 'file', id: id(1), name: 'f.txt', ...bytesOf(id(1)) })
  for (let n = 1; n < files.MAX_VERSIONS + 5; n++) {
    add({ op: 'version', id: id(1), ...bytesOf(id(1), n + 1) })
  }
  await flush()
  const versions = await room.files.getFileVersions(id(1))
  t.is(versions.length, files.MAX_VERSIONS)
  t.is(Math.max(...versions.map((one) => one.at)), files.MAX_VERSIONS, 'the first ones')

  // Folders inside folders go MAX_DEPTH deep, and a folder is refused past it
  let parent = ''
  for (let n = 1; n <= files.MAX_DEPTH + 3; n++) {
    add({ op: 'folder', id: id(100 + n), parent, name: 'd' + n })
    parent = id(100 + n)
  }
  await flush()
  const placed = []
  for (let n = 1; n <= files.MAX_DEPTH + 3; n++) {
    if (await room.files.getFileItem(id(100 + n))) placed.push(n)
  }
  t.is(placed.length, files.MAX_DEPTH + 1, 'as deep as the limit says, and not one more')
  t.is(placed[placed.length - 1], placed.length, 'every folder above it is there')
})

// An app before 1.0.15 skips a record of a file or a version over OLDER_MAX. Everything
// else, it takes or skips as 1.0.15 does: the same records applied with and without the ones
// over it give the same room's Files, but for what those apps never saw
test('should decide every record an app before 1.0.15 takes as it does (1.0.15)', async (t) => {
  const [owner, bea, cai] = [await newIdentity(), await newIdentity(), await newIdentity()]
  const OVER = files.OLDER_MAX + 1
  const steps = [] // [identity, fields]
  const add = (identity, fields) => steps.push([identity, fields])
  const big = (item, n) => ({ ...bytesOf(item, n), size: OVER })
  let at = 0
  // Bea's folder, Cai's file over it in it, Bea's own file
  add(bea, { op: 'folder', id: id(1), name: 'Bea', at: ++at })
  add(cai, { op: 'file', id: id(2), parent: id(1), name: 'x.iso', ...big(id(2)), at: ++at })
  add(bea, { op: 'file', id: id(3), parent: id(1), name: 'y.txt', ...bytesOf(id(3)), at: ++at })
  // Versions of Bea's file: some over it first, then more than a file keeps of the others
  for (let n = 2; n < 7; n++) add(bea, { op: 'version', id: id(3), ...big(id(3), n), at: ++at })
  for (let n = 7; n < files.MAX_VERSIONS + 9; n++) {
    add(bea, { op: 'version', id: id(3), ...bytesOf(id(3), n), at: ++at })
  }
  // Changes of the file over it: renamed, moved, a version, all after a record those apps skip
  add(cai, { op: 'rename', id: id(2), name: 'z.iso', at: ++at })
  add(cai, { op: 'folder', id: id(4), name: 'Cai', at: ++at })
  add(cai, { op: 'move', id: id(2), parent: id(4), at: ++at })
  add(cai, { op: 'version', id: id(2), ...bytesOf(id(2), 2), at: ++at })
  add(cai, { op: 'move', id: id(2), parent: id(1), at: ++at })
  // Bea's other folder, with Cai's file under it: she can't delete it, anywhere
  add(bea, { op: 'folder', id: id(5), name: 'Shared', at: ++at })
  add(cai, { op: 'file', id: id(6), parent: id(5), name: 'c.txt', ...bytesOf(id(6)), at: ++at })
  add(bea, { op: 'delete', id: id(5), at: ++at })
  // A version over it and one under it at the same time, by the same signer: the one under it
  const same = ++at
  add(bea, { op: 'file', id: id(7), name: 'w.txt', ...bytesOf(id(7)), at: ++at })
  add(bea, { op: 'version', id: id(7), ...big(id(7), 2), at: same + 2 })
  add(bea, { op: 'version', id: id(7), ...bytesOf(id(7), 3), at: same + 2 })
  add(bea, { op: 'version', id: id(7), ...big(id(7), 4), at: same + 2 }) // and none takes it back
  at += 2
  // Bea deletes her folder: Cai's file over it in it is one those apps never had there
  add(bea, { op: 'delete', id: id(1), at: ++at })

  // The same records in a room of today and, without the ones over OLDER_MAX, in another
  const viewOf = async (skipOver) => {
    const room = await openRoom(t, owner)
    await room.people.setOwner()
    const skipped = new Set() // ids an app before 1.0.15 never had: their records go with them
    const records = []
    for (const [identity, fields] of steps) {
      const over = fields.size > files.OLDER_MAX
      if (skipOver && (over || skipped.has(fields.id))) {
        if (over && fields.op === 'file') skipped.add(fields.id)
        continue
      }
      const data = { ...files.changeOf(fields), key: identity.key }
      data.proof = identity.sign(signable.roomFile(room.hex, data))
      records.push(Dispatch.encode('@capy/set-room-file', data))
    }
    await room.base.append(records)
    await room.base.update()
    const items = (await room.files.getFileItems()).map(({ id, kind, parent, name, deleted }) => ({
      id,
      kind,
      parent,
      name,
      deleted
    }))
    const versions = (await room.files.getFileVersions()).map(({ id, at, size, path }) => ({
      id,
      at,
      size,
      path
    }))
    const counted = await room.base.view.get('@capy/counters', { name: files.COUNTER })
    return { room, items, versions, count: counted.count }
  }
  const today = await viewOf(false)
  const before = await viewOf(true)

  const seen = (item) => item.id !== id(2)
  t.alike(today.items.filter(seen), before.items, 'every item those apps have, alike')
  t.alike(
    today.versions.filter((one) => one.size <= files.OLDER_MAX && one.id !== id(2)),
    before.versions,
    'and every version'
  )
  t.is(today.count, before.count, 'counted alike, the ones over it aside')
  const ofY = (view) => view.versions.filter((one) => one.id === id(3))
  t.is(ofY(before).length, files.MAX_VERSIONS, 'a file keeps its versions to the limit there')
  t.is(ofY(today).length, files.MAX_VERSIONS + 5, 'and here, with the ones over it besides')
  // What only today's room has: the file over it, moved and renamed, and its version
  const x = today.items.find((one) => one.id === id(2))
  t.alike(
    { name: x.name, parent: x.parent, deleted: x.deleted },
    {
      name: 'z.iso',
      parent: id(1),
      deleted: false // itself: it's inside Bea's folder, which is
    }
  )
  t.is(today.versions.filter((one) => one.id === id(2)).length, 2)
  t.ok(await today.room.base.view.get('@capy/counters', { name: files.OVER_ITEM + id(2) }))
  t.ok(today.items.find((one) => one.id === id(1)).deleted, 'Bea’s folder goes, there as here')
  t.absent(today.items.find((one) => one.id === id(5)).deleted, 'not one with Cai’s file in it')
  const ofW = today.versions.filter((one) => one.id === id(7)).map((one) => one.size)
  t.alike(ofW, [10, 10], 'the one under it took the place of the one over it')
})
