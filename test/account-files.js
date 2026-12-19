const test = require('brittle')
const b4a = require('b4a')
const Corestore = require('corestore')
const fs = require('fs')
const path = require('path')
const Account = require('../workers/lib/account')
const roomfiles = require('../workers/lib/roomfiles')
const drivesModule = require('../workers/lib/drives')
const { SPARE, OVERHEAD, NO_SPACE } = require('../workers/lib/bigfiles')
const { createSwarms, newIdentity, next } = require('./helpers')
const { openAccount, twoPeople } = require('./helpers/account')

test("should keep a room's Files: folders uploaded, downloaded, saved, renamed, moved, deleted (13.21)", async (t) => {
  const { a, b, roomA, roomB } = await twoPeople(t)
  // A writer the room froze here reaches the view through the account
  const paused = next(a, 'writer-flooding')
  const who = 'cd'.repeat(32)
  a.roomOpen._room(roomA).emit('writer-flooding', {
    key: 'ab'.repeat(32),
    reason: 'flooding',
    identity: who
  })
  t.alike(await paused, [roomA, { key: 'ab'.repeat(32), reason: 'flooding', identity: who }])
  const top = path.join(await t.tmp(), 'Design')
  await fs.promises.mkdir(path.join(top, 'Q4'), { recursive: true })
  await fs.promises.writeFile(path.join(top, 'brief.md'), '# Brief')
  await fs.promises.writeFile(path.join(top, 'Q4', 'flow.bin'), b4a.alloc(200 * 1024, 5))
  await fs.promises.symlink(path.join(top, 'brief.md'), path.join(top, 'link.md'))
  const progress = []
  a.on('room-files-progress', (id, p) => progress.push(p))
  const added = await a.roomFiles.addRoomFiles(roomA, { paths: [top], ref: 'up' })
  t.alike(
    added,
    { files: 2, folders: 2, identical: [] },
    'a folder keeps its folders; a link stays out'
  )
  t.is(progress.at(-1).bytes, 200 * 1024 + 7)
  t.is(progress.at(-1).files, 2)

  const seen = await (async () => {
    while (true) {
      const { tree } = await b.roomFiles.getRoomFiles(roomB)
      if (tree.count === 2) return tree
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  })()
  const design = seen.folders[0]
  t.is(design.name, 'Design')
  t.is(design.folders[0].name, 'Q4')
  const brief = design.files[0]
  const flow = design.folders[0].files[0]
  t.is(brief.name, 'brief.md')
  t.is(flow.size, 200 * 1024)

  // The same folder again, unchanged: nothing is stored again
  t.alike(await a.roomFiles.addRoomFiles(roomA, { paths: [top] }), {
    files: 0,
    folders: 0,
    identical: [
      { name: 'flow.bin', id: flow.id }, // Q4 is read first: walk sorts the names
      { name: 'brief.md', id: brief.id }
    ]
  })
  t.is((await a.roomFiles.getFileVersions(roomA, brief.id)).length, 1)
  // and changed: its files become new versions, its folders the same folders
  await fs.promises.writeFile(path.join(top, 'brief.md'), '# Brief, v2')
  await fs.promises.writeFile(path.join(top, 'Q4', 'flow.bin'), b4a.alloc(200 * 1024, 6))
  t.alike(await a.roomFiles.addRoomFiles(roomA, { paths: [top] }), {
    files: 2,
    folders: 0,
    identical: []
  })
  t.is((await a.roomFiles.getFileVersions(roomA, brief.id)).length, 2)
  while ((await b.roomFiles.getFileVersions(roomB, flow.id)).length < 2) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }

  // B downloads one file, then the whole folder, and saves both
  await b.roomFiles.downloadRoomFile(roomB, { id: flow.id })
  const done = async (n) => {
    while (true) {
      const { transfers } = await b.roomFiles.getRoomFiles(roomB)
      if (transfers.filter((one) => one.state === 'done').length >= n) return transfers
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  await done(1)
  const out = await t.tmp()
  const saved = await b.roomFiles.saveRoomFile(roomB, {
    id: flow.id,
    dest: path.join(out, 'flow.bin')
  })
  t.alike(await fs.promises.readFile(saved), b4a.alloc(200 * 1024, 6), 'the bytes match')
  const nodeOf = async (id) => {
    const { tree } = await b.roomFiles.getRoomFiles(roomB)
    const walk = (folder) =>
      folder.files.find((one) => one.id === id) || folder.folders.map(walk).find(Boolean)
    return walk(tree)
  }
  t.ok((await nodeOf(flow.id)).here, 'downloaded: here')
  // Removed from this device: the tree keeps it, its bytes go, and it comes again on Download.
  // What it cleared is said, and the store is asked to give the disk back
  const asked = []
  b.reclaim = { soon: (bytes, opts) => asked.push([bytes, opts]) }
  const removedHere = await b.roomFiles.removeRoomFileHere(roomB, { id: flow.id })
  t.ok(removedHere.cleared >= 1)
  t.is(removedHere.bytes, 200 * 1024, 'the bytes of its blocks that were here')
  t.alike(asked, [[200 * 1024, undefined]], 'the disk gives them back')
  t.alike(
    { here: (await nodeOf(flow.id)).here, removed: (await nodeOf(flow.id)).removed },
    { here: false, removed: true }
  )
  await b.roomFiles.downloadRoomFile(roomB, { id: flow.id })
  t.absent((await nodeOf(flow.id)).removed, 'downloading again takes it off the list')
  while (!(await nodeOf(flow.id)).here) await new Promise((resolve) => setTimeout(resolve, 50))
  await t.exception(
    b.roomFiles.saveRoomFile(roomB, { id: design.id, dest: out }),
    /Download the folder/
  )
  await b.roomFiles.downloadRoomFile(roomB, { id: design.id })
  await done(2)
  b.roomFiles.controlDownload(roomB, { folder: design.id, action: 'pause' })
  const folder = await b.roomFiles.saveRoomFile(roomB, { id: design.id, dest: out })
  t.is(path.basename(folder), 'Design')
  t.is(await fs.promises.readFile(path.join(folder, 'brief.md'), 'utf8'), '# Brief, v2')
  t.ok(await fs.promises.stat(path.join(folder, 'Q4', 'flow.bin')))
  const again = await b.roomFiles.saveRoomFile(roomB, { id: design.id, dest: out })
  t.is(path.basename(again), 'Design (2)', 'a taken name gets a number')

  // Changes by anyone; a delete by whoever added it, the owner or an admin
  const archive = await b.roomFiles.addRoomFolder(roomB, { name: 'Archive' })
  await b.roomFiles.renameRoomFile(roomB, { id: brief.id, name: 'Brief.md' })
  await b.roomFiles.moveRoomFile(roomB, { id: brief.id, parent: archive })
  await t.exception(b.roomFiles.deleteRoomFile(roomB, { id: flow.id }), /Only whoever added it/)
  await t.exception(
    b.roomFiles.moveRoomFile(roomB, { id: archive, parent: archive }),
    /inside itself/
  )
  const docs = await b.roomFiles.addRoomFolder(roomB, { name: 'Docs' })
  await b.roomFiles.moveRoomFile(roomB, { id: docs, parent: archive }) // a folder into another
  await t.exception(b.roomFiles.moveRoomFile(roomB, { id: archive, parent: docs }), /inside itself/)
  await b.roomFiles
    .deleteRoomFile(roomB, { id: archive })
    .catch((err) => t.ok(/Only whoever/.test(err.message)))
  const room = b.roomOpen._room(roomB)
  const flowVersions = await room.files.getFileVersions(flow.id)
  const here = async (one) => (await Promise.all(flowVersions.map((v) => one.has(v)))).some(Boolean)
  t.ok(await here(b.roomOpen._room(roomB).drives), 'B downloaded it')
  const keyIds = flowVersions.map((one) => roomfiles.fileKeyId(one))
  t.ok(
    keyIds.some((one) => a.roomOpen._room(roomA).keys.has(one)),
    'A has the keys of its versions'
  )
  t.ok((await a.roomFiles.deleteRoomFile(roomA, { id: flow.id })).cleared >= 1, 'A’s own copy goes')
  t.absent(await here(a.roomOpen._room(roomA).drives), 'from A’s drive')
  t.absent(
    keyIds.some((one) => a.roomOpen._room(roomA).keys.has(one)),
    '1.0.12: and its keys, from A’s device'
  )
  // removed from Files for everyone: B, who downloaded it, keeps its copy
  while (!(await room.files.getFileItem(flow.id)).deleted) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  await room.files._sweepFiles()
  t.ok(await here(room.drives), 'B keeps its copy')
  t.is(flowVersions.length, 2)
  // and B sees it among what is still on this computer, and frees it there
  const { kept } = await b.roomFiles.getRoomFiles(roomB)
  t.alike(
    kept.map((one) => one.id),
    [flow.id],
    'removed from Files, still here'
  )
  t.ok(
    keyIds.some((one) => room.keys.has(one)),
    'B kept its keys'
  )
  t.ok((await b.roomFiles.removeRoomFileHere(roomB, { id: flow.id })).cleared >= 1, 'freed on B')
  t.alike((await b.roomFiles.getRoomFiles(roomB)).kept, [], 'nothing of it left here')
  t.absent(await here(room.drives))
  t.absent(
    keyIds.some((one) => room.keys.has(one)),
    '1.0.12: removed from Files and freed here: its keys go too'
  )
  // a version that can't be cleared leaves the others to go, and counts for nothing
  const drivesB = b.roomOpen._room(roomB).drives
  const clear = drivesB.clear
  drivesB.clear = () => Promise.reject(new Error('a drive that can’t open'))
  t.alike(await b.roomFiles.removeRoomFileHere(roomB, { id: brief.id }), { cleared: 0, bytes: 0 })
  drivesB.clear = clear
  await t.exception(
    b.roomFiles.removeRoomFileHere(roomB, { id: 'nope' }),
    /file’s or a folder’s id/
  )
  t.alike(
    await b.roomFiles.removeRoomFileHere(roomB, { id: design.id }),
    { cleared: 0, bytes: 0 },
    'a folder: none of it left'
  )
  // A removes a folder it owns with a file in it: the delete frees that file on A's device
  const bin = path.join(top, 'own.bin')
  await fs.promises.writeFile(bin, b4a.alloc(3000, 4))
  const mineFolder = await a.roomFiles.addRoomFolder(roomA, { name: 'Mine' })
  await a.roomFiles.addRoomFiles(roomA, { parent: mineFolder, paths: [bin] })
  t.ok(
    (await a.roomFiles.deleteRoomFile(roomA, { id: mineFolder })).cleared >= 1,
    'a folder delete frees its files here'
  )
  const after = await (async () => {
    while (true) {
      const { tree } = await a.roomFiles.getRoomFiles(roomA)
      const found = tree.folders.find((one) => one.name === 'Archive')
      if (found?.files.length === 1 && tree.count === 1) return tree
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  })()
  t.is(after.folders.find((one) => one.name === 'Archive').files[0].name, 'Brief.md')

  // A version of a file from disk, and a version picked to download
  await a.roomFiles.addFileVersion(roomA, { id: brief.id, path: path.join(top, 'brief.md') })
  const versions = await a.roomFiles.getFileVersions(roomA, brief.id)
  t.is(versions.length, 3)
  await a.roomFiles.downloadRoomFile(roomA, { id: brief.id, version: versions[2].version })
  await a.roomFiles.restoreFileVersion(roomA, { id: brief.id, version: versions[2].version })
  const restored = await a.roomFiles.getFileVersions(roomA, brief.id)
  t.is(restored.length, 4, 'a restore is a new version')
  t.is(restored[0].hash, versions[2].hash, 'of the same bytes')
  b.roomFiles.controlDownload(roomB, { version: 'nothing', action: 'cancel' })

  // An upload into a folder that is there, not at the top
  const notes = path.join(await t.tmp(), 'Notes')
  await fs.promises.mkdir(notes)
  await fs.promises.writeFile(path.join(notes, 'n.txt'), 'n')
  t.alike(await a.roomFiles.addRoomFiles(roomA, { parent: archive, paths: [notes] }), {
    files: 1,
    folders: 1,
    identical: []
  })
  const inArchive = (await a.roomFiles.getRoomFiles(roomA)).tree.folders.find(
    (one) => one.id === archive
  )
  t.alike(
    inArchive.folders.map((one) => one.name).sort(),
    ['Docs', 'Notes'],
    'it went into the folder'
  )

  await t.exception(
    b.roomFiles.controlDownload(roomB, { action: 'stop' }),
    /pause, resume or cancel/
  )
  await t.exception(a.roomFiles.addRoomFiles(roomA, { paths: [] }), /1 to 1000/)
  await t.exception(a.roomFiles.addRoomFiles(roomA, { paths: ['relative'] }), /absolute/)
  await t.exception(a.roomFiles.addFileVersion(roomA, { id: brief.id, path: 'x' }), /absolute/)
  await t.exception(a.roomFiles.getFileVersions(roomA, 'x'), /file’s or a folder’s id/)
  await t.exception(a.roomFiles.getFileVersions(roomA, archive), /isn’t in the room’s files/)
  await t.exception(a.roomFiles.renameRoomFile(roomA, { id: brief.id, name: '..' }), /name must be/)
  await t.exception(a.roomFiles.saveRoomFile(roomA, { id: brief.id, dest: 'x' }), /absolute/)
  await t.exception(
    a.roomFiles.downloadRoomFile(roomA, { id: brief.id, version: '1.' + '0'.repeat(64) }),
    /This version/
  )
  await t.exception(
    a.roomFiles.addRoomFolder(roomA, { parent: brief.id, name: 'x' }),
    /isn’t in the room/
  )
})

test("should keep a room's Files to the disk's room, with no cap of their own (1.0.15)", async (t) => {
  const { a, b, roomA, roomB } = await twoPeople(t)
  // each store's disk, as its reclaim watches it: `free` bytes, and the dirs it was asked about
  const disk = (free) => {
    const one = { free, asked: [], soon() {} }
    one.dir = '/store'
    one.statfs = (dir) => {
      one.asked.push(dir)
      return Promise.resolve({ bavail: one.free, bsize: 1 })
    }
    return one
  }
  a.reclaim = disk(0)
  b.reclaim = disk(0)
  const need = (bytes) => bytes + Math.ceil(bytes / OVERHEAD) + SPARE // in a store
  const file = path.join(await t.tmp(), 'plan.bin')
  await fs.promises.writeFile(file, b4a.alloc(3000, 7))
  // An upload, before anything of it is written: the drive's copy and its tree
  a.reclaim.free = need(3000) - 1
  await t.exception(a.roomFiles.addRoomFiles(roomA, { paths: [file] }), new RegExp(NO_SPACE))
  t.is((await a.roomFiles.getRoomFiles(roomA)).tree.files.length, 0, 'nothing of it placed')
  t.alike(a.reclaim.asked, ['/store'], "the store's disk")
  a.reclaim.free = need(3000)
  await a.roomFiles.addRoomFiles(roomA, { paths: [file] })
  const { tree } = await a.roomFiles.getRoomFiles(roomA)
  const plan = tree.files[0]
  // A new version the same way
  a.reclaim.free = need(3000) - 1
  await t.exception(
    a.roomFiles.addFileVersion(roomA, { id: plan.id, path: file }),
    new RegExp(NO_SPACE)
  )
  // A download, what is still to come
  const shown = async () => {
    while (!(await b.roomFiles.getRoomFiles(roomB)).tree.files.length) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  await shown()
  b.reclaim.free = need(3000) - 1
  await t.exception(b.roomFiles.downloadRoomFile(roomB, { id: plan.id }), new RegExp(NO_SPACE))
  t.alike(b.roomOpen._room(roomB).drives.list(), [], 'nothing downloads')
  b.reclaim.free = need(3000)
  await b.roomFiles.downloadRoomFile(roomB, { id: plan.id })
  const here = async () => {
    const node = (await b.roomFiles.getRoomFiles(roomB)).tree.files[0]
    return node.here
  }
  while (!(await here())) await new Promise((resolve) => setTimeout(resolve, 50))
  // A resume, what is left (all here: nothing but the spare), and one of nothing known
  b.reclaim.free = SPARE - 1
  const [{ version }] = b.roomOpen._room(roomB).drives.list()
  await t.exception(
    b.roomFiles.controlDownload(roomB, { version, action: 'resume' }),
    new RegExp(NO_SPACE)
  )
  b.reclaim.free = SPARE
  await b.roomFiles.controlDownload(roomB, { version, action: 'resume' })
  await b.roomFiles.controlDownload(roomB, { version: 'nothing', action: 'resume' })
  const [record] = await b.roomOpen._room(roomB).files.getFileVersions(plan.id)
  t.is(await b.roomOpen._room(roomB).drives.missing(record), 0, 'all of it here: nothing to come')
  // A save, on the disk it goes to: its bytes alone, there
  const out = await t.tmp()
  b.reclaim.free = 3000 + SPARE - 1
  b.reclaim.asked.length = 0
  const dest = path.join(out, 'plan.bin')
  await t.exception(b.roomFiles.saveRoomFile(roomB, { id: plan.id, dest }), new RegExp(NO_SPACE))
  t.alike(b.reclaim.asked, [out], 'the disk of the folder it goes to')
  b.reclaim.free = 3000 + SPARE
  await b.roomFiles.saveRoomFile(roomB, { id: plan.id, dest })
  t.alike(await fs.promises.readFile(dest), b4a.alloc(3000, 7))
})

test('should ask about a same name, keep both, replace, and store no file twice (16.4, 5a)', async (t) => {
  const { a, b, roomA, roomB } = await twoPeople(t)
  const dir = await t.tmp()
  const write = async (name, bytes, sub = '') => {
    const file = path.join(dir, sub, name)
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    await fs.promises.writeFile(file, bytes)
    return file
  }
  const treeOf = async (account, room) => (await account.roomFiles.getRoomFiles(room)).tree
  const one = b4a.alloc(70 * 1024, 1)
  const first = await write('report.pdf', one)
  t.alike(
    await a.roomFiles.checkRoomFiles(roomA, { paths: [first] }),
    [],
    'nothing of that name yet'
  )
  const added = await a.roomFiles.addRoomFiles(roomA, { paths: [first] })
  t.alike(added, { files: 1, folders: 0, identical: [] })
  const report = (await treeOf(a, roomA)).files[0]

  // the same name: the view asks, and says who may replace it
  const two = await write('report.pdf', b4a.alloc(80 * 1024, 2), 'second')
  const [same] = await a.roomFiles.checkRoomFiles(roomA, { paths: [two] })
  t.alike(same, { id: report.id, name: 'report.pdf', size: one.byteLength, mayReplace: true })
  while ((await treeOf(b, roomB)).count < 1) await new Promise((resolve) => setTimeout(resolve, 50))
  t.is(
    (await b.roomFiles.checkRoomFiles(roomB, { paths: [two] }))[0].mayReplace,
    false,
    'not B, for A’s'
  )
  await t.exception(
    b.roomFiles.addRoomFiles(roomB, { paths: [two], same: 'replace' }),
    /can replace it/
  )
  await t.exception(
    a.roomFiles.addRoomFiles(roomA, { paths: [two], same: 'later' }),
    /same must be/
  )
  await t.exception(a.roomFiles.checkRoomFiles(roomA, { paths: [] }), /1 to 1000/)

  // a new version, as before 1.0.12
  t.is((await a.roomFiles.addRoomFiles(roomA, { paths: [two] })).files, 1)
  t.is((await a.roomFiles.getFileVersions(roomA, report.id)).length, 2)
  // or both kept: a file of its own beside it
  const three = await write('report.pdf', b4a.alloc(90 * 1024, 3), 'third')
  await a.roomFiles.addRoomFiles(roomA, { paths: [three], same: 'both' })
  let tree = await treeOf(a, roomA)
  t.alike(tree.files.map((file) => file.shownAs).sort(), ['report (2).pdf', 'report.pdf'])
  const beside = tree.files.find((file) => file.id !== report.id)

  // or replaced: the new one takes its place, the old one leaves Files and this computer
  const versions = await a.roomOpen._room(roomA).files.getFileVersions(report.id)
  t.ok(await a.roomOpen._room(roomA).drives.has(versions[0]), 'the old one is here')
  const four = await write('report.pdf', b4a.alloc(100 * 1024, 4), 'fourth')
  await a.roomFiles.addRoomFiles(roomA, { paths: [four], same: 'replace' })
  tree = await treeOf(a, roomA)
  t.is(tree.count, 2)
  t.absent(
    tree.files.some((file) => file.id === report.id),
    'the old one left Files'
  )
  const replaced = tree.files.find((file) => file.id !== beside.id)
  t.is(replaced.size, 100 * 1024)
  for (const version of versions) {
    t.absent(await a.roomOpen._room(roomA).drives.has(version), 'its bytes left this computer')
    t.absent(a.roomOpen._room(roomA).keys.has(roomfiles.fileKeyId(version)), 'and its keys')
  }

  // The bytes of a file already here aren't stored again, whatever its name
  const blobs = await a.roomOpen._room(roomA).drives.mine.getBlobs()
  const length = blobs.core.length
  const progress = []
  a.on('room-files-progress', (id, p) => progress.push(p))
  const copy = await write('copy of report.pdf', b4a.alloc(100 * 1024, 4))
  const again = await a.roomFiles.addRoomFiles(roomA, { paths: [copy], ref: 'copy' })
  t.alike(again, {
    files: 0,
    folders: 0,
    identical: [{ name: 'copy of report.pdf', id: replaced.id }]
  })
  t.is(blobs.core.length, length, 'nothing was stored')
  t.ok(
    progress.some((p) => p.items[0]?.checking && p.items[0].bytes === 100 * 1024),
    'its bytes were compared, and the view told'
  )
  // the same size with other bytes, and empty files, go in
  const other = await write('other.pdf', b4a.alloc(100 * 1024, 5))
  const empty = await write('empty.txt', '')
  await a.roomFiles.addRoomFiles(roomA, { paths: [empty] })
  const twoEmpty = await write('empty-2.txt', '')
  t.alike(await a.roomFiles.addRoomFiles(roomA, { paths: [other, twoEmpty] }), {
    files: 2,
    folders: 0,
    identical: []
  })
  // two uploads of one new file at once: the second sees the first
  const fresh = await write('fresh.bin', b4a.alloc(120 * 1024, 6))
  const [x, y] = await Promise.all([
    a.roomFiles.addRoomFiles(roomA, { paths: [fresh] }),
    a.roomFiles.addRoomFiles(roomA, { paths: [fresh] })
  ])
  t.is(x.files, 1)
  t.alike(
    y.identical.map((one) => one.name),
    ['fresh.bin'],
    'one after the other'
  )
  await t.exception(a.roomFiles.addRoomFiles(roomA, { paths: ['relative'] }), /absolute/)

  // the versions kept on this computer: the newest one's bytes, every one in the history
  const name = (await treeOf(a, roomA)).files.find((file) => file.name === 'fresh.bin')
  for (const n of [7, 8]) {
    const version = await write('fresh.bin', b4a.alloc(120 * 1024, n), 'v' + n)
    await a.roomFiles.addFileVersion(roomA, { id: name.id, path: version })
  }
  const all = await a.roomOpen._room(roomA).files.getFileVersions(name.id)
  t.is(all.length, 3)
  a.clearedDir = await t.tmp()
  const kept = await a.roomFiles.setRoomFilesKeep(roomA, 1)
  t.alike({ keep: kept.keep, cleared: kept.cleared }, { keep: 1, cleared: 2 }, 'all but the newest')
  t.is(kept.bytes > 0, true)
  t.is(
    (await a.roomFiles.getFileVersions(roomA, name.id)).length,
    3,
    'every version stays in the history'
  )
  const head = all.sort((p, q) => q.at - p.at)[0]
  t.ok(await a.roomOpen._room(roomA).drives.has(head), 'the newest stays here')
  t.is((await a.roomFiles.getRoomFiles(roomA)).keep, 1)
  a._keeps.clear()
  t.is((await a.roomFiles.getRoomFiles(roomA)).keep, 1, 'kept on disk')
  await t.exception(a.roomFiles.setRoomFilesKeep(roomA, -1), /keep must be/)
  await t.exception(a.roomFiles.setRoomFilesKeep(roomA, 1.5), /keep must be/)

  // B keeps the newest one: an older version downloaded on purpose stays, the newest one coming
  // clears it. A keeps them all again (with one, A's own drive would have only the newest)
  t.alike(await a.roomFiles.setRoomFilesKeep(roomA, 0), { keep: 0, cleared: 0, bytes: 0 })
  await b.roomFiles.setRoomFilesKeep(roomB, 1)
  while ((await b.roomFiles.getFileVersions(roomB, beside.id)).length < 1) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  const besideTwo = await write('report (2).pdf', b4a.alloc(95 * 1024, 9), 'b2')
  await a.roomFiles.addFileVersion(roomA, { id: beside.id, path: besideTwo })
  let list = []
  while ((list = await b.roomOpen._room(roomB).files.getFileVersions(beside.id)).length < 2) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  list.sort((p, q) => q.at - p.at)
  const drivesB = b.roomOpen._room(roomB).drives
  const wait = async (version) => {
    while (!(await drivesB.has(version))) await new Promise((resolve) => setTimeout(resolve, 50))
  }
  await b.roomFiles.downloadRoomFile(roomB, {
    id: beside.id,
    version: roomfiles.versionId(list[1])
  })
  await wait(list[1])
  await new Promise((resolve) => setTimeout(resolve, 100))
  t.ok(await drivesB.has(list[1]), 'the older one asked for stays')
  await b.roomFiles.downloadRoomFile(roomB, { id: beside.id })
  await wait(list[0])
  while (await drivesB.has(list[1])) await new Promise((resolve) => setTimeout(resolve, 50))
  t.pass('the newest came, and the older one left this computer')
  // its download is off the list: once it's asked for again, its end trims again
  while (drivesB.list().some((one) => one.version === drivesModule.versionKey(list[1]))) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  await new Promise((resolve) => setTimeout(resolve, 400)) // the view told of it
})

test("should refuse a secure room's Files and an anonymous account's (13.21)", async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const store = new Corestore(dir)
  const account = new Account(store.namespace('account'), swarm, {
    identity: await newIdentity(),
    secureDir: path.join(dir, 'secure-rooms')
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  const roomId = await account.roomList.addRoom('Private', { at: 1 }, { secure: true, capacity: 2 })
  await t.exception(account.roomFiles.getRoomFiles(roomId), /keeps no files/)
  await t.exception(account.roomFiles.addRoomFolder(roomId, { name: 'x' }), /keeps no files/)
  const [other] = await createSwarms(t, 1)
  const { account: anonymous } = await openAccount(t, other)
  const room = await anonymous.roomList.addRoom('Design', { at: 1 })
  await t.exception(anonymous.roomFiles.getRoomFiles(room), /need an identity/)
})
