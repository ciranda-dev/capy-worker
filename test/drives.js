// A room's Files, the drives' side: bytes into this device's Hyperdrive, a download from
// another member's over a direct connection only, pause, resume, cancel, a delete everyone
// sweeps, and none of it on a blind peer. The tree's rules are in test/roomfiles.js
const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const { createHash } = require('crypto')
const Mirror = require('../workers/lib/blind')
const { directOnly, gate, walk, isFilesCore, versionKey, typeOf } = require('../workers/lib/drives')
const { newFileId, treeOf, findNode, fileKeyId, sealOf } = require('../workers/lib/roomfiles')
const { KeyStore } = require('../workers/lib/shred')
const { createSwarms, newIdentity } = require('./helpers')
const { openRoom, twoMembers, until, fileOf } = require('./helpers/drives')

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

test('should put files in this device’s drive and download them from a member’s (13.21)', async (t) => {
  const { a, b } = await twoMembers(t)
  const bytes = b4a.alloc(300 * 1024, 7) // five blocks of the blobs core
  const file = await fileOf(t, 'notes.txt', bytes)
  const id = newFileId()
  let read = 0
  const [put] = await a.drives.put([{ path: file, id }], { onProgress: (n) => (read += n) })
  t.is(read, bytes.byteLength, 'progress adds up to the file')
  t.is(put.name, 'notes.txt')
  t.is(put.size, bytes.byteLength)
  t.is(put.hash, sha(bytes))
  t.is(put.type, 'text/plain')
  t.ok(put.path.startsWith('/' + id + '/'), 'under the item’s id')
  await a.files.setFiles([{ op: 'file', id, name: put.name, ...put }])

  const [version] = await until(async () => {
    const versions = await b.files.getFileVersions(id)
    return versions.length ? versions : null
  })
  t.ok(b4a.equals(version.drive, a.drives.mine.key))
  t.absent(await b.drives.has(version), 'nothing downloads by itself')
  t.is(await b.drives.missing(version), bytes.byteLength, '1.0.15: all of it still to come')

  let told = 0
  b.on('file-transfers', () => told++)
  const transfer = b.drives.download(version, { name: 'notes.txt' })
  t.is(b.drives.download(version), transfer, 'one download per version')
  const left = await b.drives.missing(version)
  t.ok(left > 0 && left <= bytes.byteLength, 'and, while it comes, what it hasn’t brought')
  await until(() => transfer.state === 'done')
  t.ok(await b.drives.has(version))
  t.is(await b.drives.missing(version), 0, 'nothing once it is here')
  t.ok(told > 0, 'the view is told')
  const [view] = b.drives.list()
  t.alike(
    { state: view.state, bytes: view.bytes, total: view.total, name: view.name },
    { state: 'done', bytes: bytes.byteLength, total: bytes.byteLength, name: 'notes.txt' }
  )

  const dest = path.join(await t.tmp(), 'out', 'notes.txt')
  await b.drives.save(version, dest)
  t.alike(await fs.promises.readFile(dest), bytes, 'the bytes match')

  // Removed from Files: the record touches nobody's copy; the remover's device drops
  // its own (account.roomFiles.deleteRoomFile), and B, who downloaded it, keeps it
  await a.files.setFiles([{ op: 'delete', id }])
  await until(async () => (await b.files.getFileItem(id)).deleted)
  t.ok(await a.drives.mine.entry(version.path, { wait: false }), 'the record alone clears nothing')
  t.ok(await a.drives.clear(version, { drop: true }), 'the remover clears its own')
  t.absent(await a.drives.mine.entry(version.path, { wait: false }), 'and its drive drops it')
  t.ok(await b.drives.has(version), 'who downloaded it keeps it')
  await b.drives.save(version, dest + '2')
  t.alike(await fs.promises.readFile(dest + '2'), bytes, 'and can still open it')
})

test('should pause, resume and cancel a download, and wait for a direct connection (13.21)', async (t) => {
  let direct = false // B reaches A only through a relay, as far as the Files go
  const { a, b } = await twoMembers(t, {
    b: { filesLink: (stream) => direct && stream !== null }
  })
  const bytes = b4a.alloc(2 * 1024 * 1024, 3)
  const id = newFileId()
  const [put] = await a.drives.put([{ path: await fileOf(t, 'big.bin', bytes), id }])
  t.is(put.type, 'application/octet-stream')
  await a.files.setFiles([{ op: 'file', id, name: 'big.bin', ...put }])
  const [version] = await until(async () => {
    const versions = await b.files.getFileVersions(id)
    return versions.length ? versions : null
  })

  // Only a relay, or nobody: the download waits, asking nothing
  const transfer = b.drives.download(version)
  await new Promise((resolve) => setTimeout(resolve, 1500))
  t.is(transfer.state, 'waiting', 'waiting for a direct connection')
  t.is(transfer.bytes, 0)
  transfer.resume() // it isn't paused: nothing changes
  t.is(transfer.state, 'waiting')
  const seen = await until(() => {
    const view = transfer.view()
    return view.relayed ? view : null
  })
  t.is(seen.state, 'waiting', 'someone has it, but not directly: the view says so')
  t.alike([seen.speed, seen.left, seen.sources], [null, null, 0], 'and measures nothing')
  transfer.pause()
  t.is(transfer.state, 'paused')
  transfer.pause() // paused already
  await new Promise((resolve) => setTimeout(resolve, 1200)) // the look at who has it goes by
  t.is(transfer.state, 'paused', 'a paused download is not looked at')
  t.is(b.drives.download(version), transfer, 'asking again for a paused one')
  t.is(transfer.state, 'waiting', 'goes on')
  transfer.pause()
  direct = true
  b.drives.resume(versionKey(version))
  await until(() => transfer.state === 'done' || transfer.have > 0)
  if (transfer.state === 'downloading') {
    const going = transfer.view()
    t.ok(going.sources >= 1, 'a downloading view says from how many it comes')
    t.ok(going.speed === null || going.speed > 0, 'and its speed once measured')
  }
  b.drives.pause(versionKey(version))
  b.drives.resume(versionKey(version))
  b.drives.resume('nothing') // no such download
  await until(() => transfer.state === 'done')
  transfer.pause() // done: nothing to pause
  t.is(transfer.state, 'done')

  // Cancelled before it's all here: what came is cleared
  const second = newFileId()
  const [other] = await a.drives.put([{ path: await fileOf(t, 'b.bin', bytes), id: second }])
  await a.files.setFiles([{ op: 'file', id: second, name: 'b.bin', ...other }])
  const [otherVersion] = await until(async () => {
    const versions = await b.files.getFileVersions(second)
    return versions.length ? versions : null
  })
  const cancelled = b.drives.download(otherVersion)
  await until(() => cancelled.have > 0 || cancelled.state === 'done')
  b.drives.cancel(versionKey(otherVersion))
  b.drives.cancel(versionKey(otherVersion)) // gone already
  t.absent(b.drives.transfers.has(versionKey(otherVersion)))
  if (cancelled.state !== 'done') {
    await until(async () => !(await b.drives.has(otherVersion)))
    t.pass('what came is cleared')
  }
  // A version that isn't in its drive fails
  const missing = b.drives.download({ ...version, path: '/' + id + '/' + newFileId(), at: 1 })
  await until(() => missing.state === 'failed')
  t.ok(missing.error)
})

test('should keep a room’s Files off the blind peers, whatever their size (13.21)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const room = await openRoom(t, swarm, { identity: await newIdentity() })
  const id = newFileId()
  const [put] = await room.drives.put([{ path: await fileOf(t, 'a.txt', 'hello'), id }])
  await room.files.setFiles([{ op: 'file', id, name: 'a.txt', ...put }])
  const drive = room.drives.mine
  t.ok(isFilesCore(drive.core) && isFilesCore(drive.blobs.core), 'both cores are known')
  t.absent(isFilesCore(room.base.local))
  t.absent(isFilesCore(null))

  const mirror = new Mirror(swarm.dht, room.store.namespace('blind-test'))
  const added = []
  mirror.peering = {
    addAutobaseBackground: (base) => added.push(...[...base.activeWriters].map((w) => w.core)),
    addCoreBackground: (core) => added.push(core),
    close: async () => {}
  }
  await mirror.addRoom(room)
  mirror.addCore(drive.core, {})
  mirror.addCore(drive.blobs.core, {})
  room.emit('blobs', drive.blobs.core)
  const keys = added.map((core) => b4a.toString(core.discoveryKey, 'hex'))
  t.ok(added.length > 0, 'the room itself goes')
  t.absent(keys.includes(b4a.toString(drive.core.discoveryKey, 'hex')), 'not its drive')
  t.absent(keys.includes(b4a.toString(drive.blobs.core.discoveryKey, 'hex')), 'nor its blobs')
  t.absent([...mirror.cores.keys()].some((core) => isFilesCore(core)))
  await mirror.close()
})

test('should carry Files only over direct connections of the swarm', async (t) => {
  const swarm = { connections: new Set(['direct', 'relayed']) }
  const allowed = directOnly({ swarm, relayed: (stream) => stream === 'relayed' })
  t.ok(allowed('direct'))
  t.absent(allowed('relayed'), 'not through a relay')
  t.absent(allowed('elsewhere'), 'nor a connection outside the swarm (a blind peer’s)')
  t.ok(directOnly({ swarm })('relayed'), 'with no relay check, the swarm’s')

  // The gate closes a channel on a connection it refuses, and offers the core again later
  const closed = []
  const replicated = []
  const listeners = {}
  const core = {
    discoveryKey: b4a.alloc(32, 9),
    peers: [{ stream: 'relayed', channel: { close: () => closed.push('relayed') } }],
    on: (name, fn) => (listeners[name] = fn),
    replicate: (stream) => replicated.push(stream)
  }
  let ok = (stream) => stream === 'direct'
  const offer = gate(
    core,
    (stream) => ok(stream),
    () => ['direct', 'relayed']
  )
  t.alike(closed, ['relayed'], 'a peer there already')
  listeners['peer-add']({ stream: 'relayed', channel: { close: () => closed.push('again') } })
  listeners['peer-add']({ stream: 'direct', channel: { close: () => closed.push('direct') } })
  t.alike(closed, ['relayed', 'again'])
  offer()
  t.alike(replicated, ['direct'])
  ok = () => true
  core.peers = [{ stream: 'direct' }]
  offer()
  t.alike(replicated, ['direct', 'relayed'], 'a link that went direct gets it')
  t.ok(isFilesCore(core))
  t.is(typeOf('x.unknownthing'), 'application/octet-stream')
  t.is(typeOf(''), 'application/octet-stream', 'a name with nothing')
  t.is(typeOf('style.css'), 'text/css', 'a text type keeps no charset, which the check refuses')
  t.is(typeOf('data.json'), 'application/json')

  // With no list of connections to go through, there is nobody to offer it to
  const plain = { ...core, peers: [], on: () => {}, replicate: (stream) => replicated.push(stream) }
  gate(plain, () => true)()
  t.alike(replicated, ['direct', 'relayed'])
})

test('should list a tree with versions from what the room keeps', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const room = await openRoom(t, swarm, { identity: await newIdentity() })
  const folder = newFileId()
  const id = newFileId()
  const file = await fileOf(t, 'x.md', '# hi')
  const [put] = await room.drives.put([{ path: file, id, name: 'Readme.md' }])
  await room.files.setFiles([
    { op: 'folder', id: folder, name: 'Docs' },
    { op: 'file', id, parent: folder, name: put.name, ...put }
  ])
  const [again] = await room.drives.put([{ path: file, id }])
  await room.files.setFiles([{ op: 'version', id, ...again }])
  await room.files.setFiles([{ op: 'rename', id, name: 'README.md' }])
  const tree = treeOf(await room.files.getFileItems(), await room.files.getFileVersions())
  const node = findNode(tree, id)
  t.is(node.name, 'README.md')
  t.is(node.versions, 2)
  t.is(tree.folders[0].count, 1)
  t.alike((await room.files.getFileItem(id)).parent, folder)
  await t.exception(room.drives.put([{ path: path.dirname(file), id }]), /Only files/)
  room.net = {} // a secure room keeps none
  await t.exception(room.files.setFiles([]), /secure room/)
  room.net = null
  await room.files.setFiles([]) // nothing to append
})

test('should check what came, queue downloads, refuse bad names and purge on leave (13.21)', async (t) => {
  const { a, b } = await twoMembers(t)
  const id = newFileId()
  const bytes = b4a.alloc(70 * 1024, 1)
  const [put] = await a.drives.put([{ path: await fileOf(t, 'x.bin', bytes), id }])
  await a.files.setFiles([{ op: 'file', id, name: 'x.bin', ...put }])
  const [version] = await until(async () => {
    const versions = await b.files.getFileVersions(id)
    return versions.length ? versions : null
  })
  // Bytes that aren't the ones the record names fail, and what came is cleared
  const forged = b.drives.download({ ...version, hash: 'cd'.repeat(32) })
  await until(() => forged.state === 'failed')
  t.ok(/other bytes/.test(forged.error))
  await until(async () => !(await b.drives.has(version)))
  b.drives.cancel(versionKey(version)) // the failed one goes from the list

  // Past the downloads that run at once, the rest wait their turn; one paused before its
  // turn goes back to the queue
  const queued = []
  for (let i = 0; i < 5; i++) {
    queued.push(b.drives.download({ ...version, at: version.at + 1 + i }))
  }
  t.is(queued[4].state, 'queued')
  queued[4].pause()
  t.is(queued[4].state, 'paused')
  queued[4].resume()
  t.is(queued[4].state, 'queued')

  // A save that can't be written leaves no part file
  const done = b.drives.download(version)
  await until(() => done.state === 'done')
  const dir = await t.tmp()
  await fs.promises.writeFile(path.join(dir, 'taken'), 'a file, not a folder')
  await t.exception(b.drives.save(version, path.join(dir, 'taken', 'x.bin')))
  await fs.promises.mkdir(path.join(dir, 'full', 'inside'), { recursive: true })
  await t.exception(b.drives.save(version, path.join(dir, 'full'))) // a folder with things in it
  t.absent(fs.existsSync(path.join(dir, 'full.capy-part')), 'no part file left')

  // A name a file on disk can't be in the tree under is left out of an upload
  const odd = path.join(await t.tmp(), 'Odd')
  await fs.promises.mkdir(odd)
  await fs.promises.writeFile(path.join(odd, '...'), 'x')
  t.alike((await walk([odd])).length, 1, 'only the folder')

  // Leaving: the Files' cores are named for the purge
  const cores = await b.space.forget()
  const hex = (key) => b4a.toString(key, 'hex')
  const drive = await a.drives.open(version.drive)
  t.ok(cores.map(hex).includes(hex(drive.core.discoveryKey)), "a's drive, opened here, goes")
})

test(
  'should seal each version with a key of its own, which Remove from Files leaves where it is (13.21, 1.0.10)',
  { timeout: 90000 },
  async (t) => {
    const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
    const [idA, idB, idC] = [await newIdentity(), await newIdentity(), await newIdentity()]
    const keysFile = path.join(await t.tmp(), 'keys.json')
    const a = await openRoom(t, swarmA, { identity: idA })
    const b = await openRoom(t, swarmB, {
      invite: await a.getInvite(),
      identity: idB,
      keys: new KeyStore(keysFile)
    })
    const plain = b4a.alloc(100 * 1024, 9)
    const id = newFileId()
    const file = await fileOf(t, 'secret.bin', plain)
    const [one] = await a.drives.put([{ path: file, id }])
    await a.files.setFiles([{ op: 'file', id, name: 'secret.bin', ...one }])
    const [two] = await a.drives.put([{ path: file, id }])
    await a.files.setFiles([{ op: 'version', id, ...two }])
    t.not(one.seal, two.seal, 'each version has a key of its own')
    t.is(one.seal, sealOf(one.secret), 'the record commits to it')
    t.ok(a.keys.has(fileKeyId({ id, path: one.path })), 'kept with the room’s keys, not in the log')

    // What the drive holds is noise without the key
    const raw = await a.drives.mine.get(one.path)
    t.is(raw.byteLength, plain.byteLength)
    t.absent(raw.equals(plain), 'the bytes in the drive are sealed')

    const versions = await until(async () => {
      const list = await b.files.getFileVersions(id)
      return list.length === 2 ? list : null
    })
    const latest = versions.find((v) => v.path === two.path)
    const transfer = b.drives.download(latest)
    await until(() => transfer.state === 'done')
    const keyId = fileKeyId(latest)
    t.ok(b.keys.has(keyId), 'the key came from a member, checked against the record')
    // A key that isn't the one the record commits to is refused
    const other = fileKeyId(versions.find((v) => v.path === one.path))
    t.alike(await b.messageKeys.addKeys([{ id: other, secret: b4a.alloc(32, 1) }]), [])
    t.absent(b.keys.has(other))

    // Removed from Files: it leaves the tree, and no device drops a key or a copy because
    // of someone else's record: what is on someone's computer stays theirs
    await a.files.setFiles([{ op: 'delete', id }])
    await until(async () => (await b.files.getFileItem(id)).deleted)
    await b.messageKeys.settled()
    t.ok(b.keys.has(keyId), 'the member keeps the key')
    t.absent(b.keys.isShredded(keyId))
    t.ok(a.keys.has(keyId), 'and so does the remover’s device')
    await b.drives.save(latest, path.join(await t.tmp(), 'x'))

    // After a restart, still there
    const reread = new KeyStore(keysFile)
    await reread.load()
    t.ok(reread.has(keyId))

    // Someone who joins later sees it removed: it isn't in the tree
    const c = await openRoom(t, swarmC, { invite: await a.getInvite(), identity: idC })
    await until(async () => (await c.files.getFileItem(id))?.deleted)
    t.pass('removed for everyone who comes later')
  }
)
