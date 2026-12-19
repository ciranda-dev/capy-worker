const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const { createHash } = require('crypto')
const Corestore = require('corestore')
const EventEmitter = require('events')
const { Drives, Transfer, walk, versionKey } = require('../workers/lib/drives')
const { newFileId } = require('../workers/lib/roomfiles')
const { createSwarms, newIdentity } = require('./helpers')
const { openRoom, twoMembers, until, fileOf } = require('./helpers/drives')

// A Drives on its own: no room, so the defaults of what a room hands it
async function lone(t, opts = {}) {
  const store = new Corestore(await t.tmp())
  const drives = new Drives(store, {
    encryptionKey: b4a.alloc(32, 5),
    mayCarry: () => true,
    ...opts
  })
  t.teardown(async () => {
    await drives.close()
    await store.close()
  })
  return drives
}

function versionOf(drives, id, put) {
  return {
    id,
    at: 1,
    key: drives.mine.key,
    drive: drives.mine.key,
    path: put.path,
    seq: put.seq,
    size: put.size,
    hash: put.hash
  }
}

// A Drives whose drives are made up, so a download can be stopped at each wait it has
function stubbed(t, { onentry, ongetblobs, stream, secret = b4a.alloc(32, 8) } = {}) {
  const drives = new Drives(null, { mayCarry: () => true, secretOf: () => secret })
  t.teardown(() => drives.close())
  drives._blobsOf = (drive) => drive.getBlobs() // the stub's blobs are its own (malicious.js checks)
  const feed = (key) => {
    const core = new EventEmitter()
    core.discoveryKey = b4a.alloc(32, key)
    core.peers = []
    core.downloads = 0
    core.has = async () => true
    core.download = () => (core.downloads++, { destroy() {} })
    return core
  }
  const core = feed(1)
  const blob = { blockOffset: 0, blockLength: 2, byteLength: 2 }
  const blobs = { core: feed(2), clear: async () => {} }
  const drive = {
    core,
    calls: { checkout: 0, getBlobs: 0, closed: 0 },
    checkout() {
      drive.calls.checkout++
      return {
        entry: async () => {
          await onentry?.()
          return { value: { blob } }
        },
        createReadStream: () => stream(),
        close: async () => drive.calls.closed++
      }
    },
    async getBlobs() {
      drive.calls.getBlobs++
      await ongetblobs?.()
      return blobs
    }
  }
  const version = {
    id: newFileId(),
    at: 1,
    key: b4a.alloc(32, 3),
    drive: b4a.alloc(32, 4),
    path: '/x',
    seq: 1,
    size: 2,
    hash: createHash('sha256').update('xx').digest('hex')
  }
  return { drives, drive, blobs, version, key: versionKey(version) }
}

test('should wait for a file’s key before it counts as downloaded, and hold an empty file (13.21)', async (t) => {
  const drives = await lone(t) // no keys given, nothing to ask for them
  const id = newFileId()
  const [put] = await drives.put([{ path: await fileOf(t, 'a.txt', 'some words'), id }])
  const version = versionOf(drives, id, put)
  t.ok(await drives.has(version))

  const transfer = drives.download(version)
  const waiting = await until(() => (transfer.needsKey ? transfer.view() : null))
  t.is(waiting.state, 'waiting', 'all here, but it can’t be read without its key')
  t.is(waiting.needsKey, true)
  await t.exception(drives.save(version, path.join(await t.tmp(), 'a.txt')), /Download the file/)
  drives.keyCame() // a key that hasn't come yet: asked again, still waiting
  await until(() => transfer.needsKey)
  // what came went missing meanwhile (cleared): it isn't checked again until it is all here
  const have = transfer.have
  transfer.have = 0
  drives.keyCame()
  t.is(transfer.state, 'waiting', 'not checked while blocks are missing')
  transfer.have = have
  drives.secretOf = () => put.secret
  drives.keyCame()
  await until(() => transfer.state === 'done')
  t.is(transfer.view().needsKey, false)
  const dest = path.join(await t.tmp(), 'a.txt')
  await drives.save(version, dest)
  t.is(await fs.promises.readFile(dest, 'utf8'), 'some words')

  // Nothing in it: nothing to fetch, and it is all here
  const emptyId = newFileId()
  const [empty] = await drives.put([{ path: await fileOf(t, 'empty.txt', ''), id: emptyId }])
  drives.secretOf = () => empty.secret
  const emptyVersion = versionOf(drives, emptyId, empty)
  t.is(empty.size, 0)
  t.ok(await drives.has(emptyVersion), 'an empty file is all here')
  const done = drives.download(emptyVersion)
  await until(() => done.state === 'done')
  t.alike({ bytes: done.bytes, total: done.total }, { bytes: 0, total: 0 })
})

// A file of any size goes in (10 GiB was the most before): the account checks the disk's
// room first (test/account-files.js), and its download's progress stays exact past 2^53
test('should leave pipes out of an upload, and count a download of any size (13.21)', async (t) => {
  const drives = await lone(t)
  const huge = new Transfer(drives, { id: newFileId(), at: 1, key: b4a.alloc(32), size: 20e12 })
  huge.blocks = Math.ceil(20e12 / 65536)
  huge.have = Math.floor(huge.blocks / 3)
  const exact = (BigInt(20e12) * BigInt(huge.have)) / BigInt(huge.blocks)
  t.is(huge.bytes, Number(exact), 'a third of 20 TB, to the byte')

  if (fs.existsSync('/dev/null')) {
    // Something that is no file, no folder and no link (a device, a pipe) is left out
    t.alike(await walk(['/dev/null']), [], 'a device is not a file, and is not read')
    const tree = path.join(await t.tmp(), 'Top')
    await fs.promises.mkdir(tree)
    await fs.promises.writeFile(path.join(tree, 'a.txt'), 'a')
    await fs.promises.symlink('/dev/null', path.join(tree, 'null'))
    t.alike(
      (await walk([tree])).map((item) => [item.kind, item.names.join('/')]),
      [
        ['folder', 'Top'],
        ['file', 'Top/a.txt']
      ]
    )
  }

  const many = path.join(await t.tmp(), 'Many')
  await fs.promises.mkdir(many)
  await Promise.all(
    Array.from({ length: 5001 }, (_, i) => fs.promises.writeFile(path.join(many, 'f' + i), ''))
  )
  await t.exception(walk([many]), /at most 5000 files/)
})

test('should count the blocks of a file that came in part, and not mistake another file’s (13.21)', async (t) => {
  const { a, b } = await twoMembers(t)
  const [first, second] = [newFileId(), newFileId()]
  const bytes = b4a.alloc(1024 * 1024, 4)
  const [one, two] = await a.drives.put([
    { path: await fileOf(t, 'one.bin', bytes), id: first },
    { path: await fileOf(t, 'two.bin', bytes), id: second }
  ])
  await a.files.setFiles([
    { op: 'file', id: first, name: 'one.bin', ...one },
    { op: 'file', id: second, name: 'two.bin', ...two }
  ])
  const [v1] = await until(async () => {
    const versions = await b.files.getFileVersions(first)
    return versions.length ? versions : null
  })
  const [v2] = await until(async () => {
    const versions = await b.files.getFileVersions(second)
    return versions.length ? versions : null
  })

  // Some blocks of the first came before (an earlier try, before a restart)
  const drive = await b.drives.open(v1.drive)
  const blobs = await drive.getBlobs()
  const entry = await drive.entry(v1.path)
  const { blockOffset, blockLength } = entry.value.blob
  t.ok(blockLength > 3)
  await blobs.core.download({ start: blockOffset, length: 3 }).done()
  t.absent(await b.drives.has(v1), 'only a part is here')

  // Both come at once: a block of one is no block of the other
  const t1 = b.drives.download(v1)
  const t2 = b.drives.download(v2)
  t.ok(t1.bytes >= 0)
  await until(() => t1.state === 'done' && t2.state === 'done')
  t.is(t1.bytes, t1.total)
  t.is(t2.bytes, t2.total)
  t.ok((await b.drives.has(v1)) && (await b.drives.has(v2)))
})

test('should let a cancelled download go at each wait it has (13.21)', async (t) => {
  // while its drive opens
  let opened
  const first = stubbed(t)
  first.drives.open = () => new Promise((resolve) => (opened = () => resolve(first.drive)))
  first.drives.download(first.version)
  first.drives.cancel(first.key)
  opened()
  await new Promise((resolve) => setTimeout(resolve, 20))
  t.is(first.drive.calls.checkout, 0, 'a cancelled download asks for nothing')

  // while its entry is read
  let cancelled
  const second = stubbed(t, { onentry: () => cancelled() })
  second.drives.open = async () => second.drive
  cancelled = () => second.drives.cancel(second.key)
  second.drives.download(second.version)
  await until(() => second.drive.calls.closed > 0)
  await new Promise((resolve) => setTimeout(resolve, 20))
  t.is(second.drive.calls.getBlobs, 0, 'the blobs are not opened for it')

  // while the blobs core opens
  let stop
  const third = stubbed(t, { ongetblobs: () => stop() })
  third.drives.open = async () => third.drive
  stop = () => third.drives.close() // the room goes
  third.drives.download(third.version)
  await until(() => third.drive.calls.getBlobs > 0)
  await new Promise((resolve) => setTimeout(resolve, 20))
  t.is(third.blobs.core.listenerCount('download'), 0, 'nothing listens for its blocks')
  t.is(third.blobs.core.downloads, 0, 'and none is asked for')

  // an entry that cannot be read after it was cancelled is no failure
  let abort
  const fourth = stubbed(t, {
    onentry: async () => {
      abort()
      throw new Error('closed')
    }
  })
  fourth.drives.open = async () => fourth.drive
  abort = () => fourth.drives.cancel(fourth.key)
  const transfer = fourth.drives.download(fourth.version)
  await until(() => fourth.drive.calls.closed > 0)
  await new Promise((resolve) => setTimeout(resolve, 20))
  t.not(transfer.state, 'failed')
  t.is(transfer.error, null)
})

test('should check a file once, and drop the check of one cancelled meanwhile (13.21)', async (t) => {
  const reading = { release: null }
  const stubs = stubbed(t, {
    stream: () =>
      (async function* () {
        await new Promise((resolve) => (reading.release = resolve))
        yield b4a.from('xx')
      })()
  })
  const { drives, drive, blobs, version, key } = stubs
  drives.open = async () => drive
  const transfer = drives.download(version)
  await until(() => transfer.state === 'checking')
  await new Promise((resolve) => setTimeout(resolve, 1200)) // the look at who has it goes by
  t.is(transfer.state, 'checking', 'a file being checked is not looked at')
  blobs.core.emit('download', 0) // a block that comes late
  t.is(transfer.state, 'checking', 'and starts no second check')
  drives.cancel(key)
  reading.release()
  await new Promise((resolve) => setTimeout(resolve, 50))
  t.not(transfer.state, 'done', 'a cancelled file is not marked as downloaded')
  t.is(drives.list().length, 0)
})

test('should clear nothing on a delete in the log, its own included (13.21, 1.0.10)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const room = await openRoom(t, swarm, { identity: await newIdentity() })
  const [first, second] = [newFileId(), newFileId()]
  const [one, two] = await room.drives.put([
    { path: await fileOf(t, 'one.txt', 'one'), id: first },
    { path: await fileOf(t, 'two.txt', 'two'), id: second }
  ])
  await room.files.setFiles([
    { op: 'file', id: first, name: 'one.txt', ...one },
    { op: 'file', id: second, name: 'two.txt', ...two }
  ])

  const cleared = []
  const clear = room.drives.clear.bind(room.drives)
  room.drives.clear = (version, opts) => {
    cleared.push(version.id)
    return clear(version, opts)
  }
  await room.files.setFiles([
    { op: 'delete', id: first },
    { op: 'delete', id: second }
  ])
  await room.files._sweepFiles()
  t.is(cleared.length, 0, 'a record in the log makes this device clear nothing')
  t.ok(await room.drives.has({ ...one, id: first, at: 1, key: room.identity.key }))
  await room.close()
  await room.files._sweepFiles() // and a closing room looks at nothing
})

test('should not throw when a download is cancelled while its blobs core opens', async (t) => {
  const drives = new Drives(null, { mayCarry: () => true })
  const core = { discoveryKey: b4a.alloc(32, 1), peers: [], on() {} }
  const version = {
    id: 'x',
    at: 1,
    key: b4a.alloc(32, 3),
    drive: b4a.alloc(32, 4),
    path: '/x',
    seq: 1,
    size: 2
  }
  let cancelled = false
  drives._blobsOf = (drive) => drive.getBlobs()
  drives.open = async () => ({
    core,
    checkout: () => ({
      entry: async () => ({ value: { blob: { blockOffset: 0, blockLength: 2, byteLength: 2 } } }),
      close: async () => {}
    }),
    getBlobs: async () => {
      // the cancel lands after the entry was read and before the blobs core is here
      t.execution(() => drives.cancel(versionKey(version)), 'cancel does not throw')
      cancelled = true
      return {}
    }
  })
  drives.download(version)
  await until(() => cancelled)
  await new Promise((resolve) => setTimeout(resolve, 20))
})

test('should download nothing of an entry whose bytes aren’t the record’s size (1.0.10)', async (t) => {
  const { drives, drive, blobs, version } = stubbed(t)
  drives.open = async () => drive
  const transfer = drives.download({ ...version, size: 3 }) // the entry says 2 bytes
  await until(() => transfer.state === 'failed')
  t.is(transfer.error, 'This file came with other bytes than it was added with')
  t.is(blobs.core.downloads, 0, 'none is asked for')
})

test('should clear nothing of a version this device has no entry of, and wait for the rest (1.0.10)', async (t) => {
  const drives = await lone(t)
  const [put] = await drives.put([{ path: await fileOf(t, 'a.txt', 'abc'), id: newFileId() }])
  const version = versionOf(drives, newFileId(), { ...put, path: '/' + newFileId() + '/x' })
  t.is(await drives.clear(version), false, 'no entry here: nothing cleared')

  // a check before all of a file's blocks are here does nothing
  const { drives: stub, drive, version: v } = stubbed(t)
  stub.open = async () => drive
  const transfer = stub.download(v)
  transfer.blocks = 2
  transfer.have = 1
  transfer.state = 'downloading'
  await transfer._check()
  t.is(transfer.state, 'downloading', 'not checked while a block is missing')
  stub.cancel(versionKey(v))
})

test('should leave nothing on the disk of an upload that stopped, and say what was cleared (1.0.12, 5e)', async (t) => {
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close(), { order: 1 })
  const freed = []
  const open = () =>
    new Drives(store, {
      encryptionKey: b4a.alloc(32, 5),
      mayCarry: () => true,
      onfreed: (bytes) => freed.push(bytes)
    })
  let drives = open()
  const bytes = b4a.alloc(200 * 1024, 3) // four blocks
  const keptId = newFileId()
  const [kept] = await drives.put([{ path: await fileOf(t, 'kept.bin', bytes), id: keptId }])
  const version = versionOf(drives, keptId, kept)
  // the drive opens again: every block is a file's, and none goes
  await drives.close()
  drives = open()
  await drives.own()
  const blobs = await drives.mine.getBlobs()
  t.alike(freed, [], 'nothing was cleared yet')

  // a file read to its end, then one that can't be: no record will name either, so both go
  await blobs.put(b4a.alloc(130 * 1024, 9)) // and what a quit left halfway: no entry names it
  const length = blobs.core.length
  const good = newFileId()
  await t.exception(
    drives.put([
      { path: await fileOf(t, 'good.bin', bytes), id: good },
      { path: await t.tmp(), id: newFileId() } // a folder: it stops there
    ]),
    /Only files/
  )
  t.ok(blobs.core.length > length, 'the good one went in first')
  const left = []
  for await (const entry of drives.mine.list('/' + good)) left.push(entry.key)
  t.alike(left, [], 'its entry left the drive')
  // the kept file's four blocks are the first; nothing after them is on the disk
  t.is(await blobs.core.count(4, blobs.core.length), 0, 'and every block of theirs')
  t.ok(await drives.has(version), 'the file a record names stays')
  t.ok(freed.length >= 2, 'what went is said')

  // what a quit leaves is swept as the drive opens again
  await blobs.put(b4a.alloc(70 * 1024, 8))
  const end = blobs.core.length
  t.ok((await blobs.core.count(end - 2, end)) > 0)
  await drives.close()
  freed.length = 0
  drives = open()
  t.teardown(() => drives.close())
  await drives.own()
  const again = await drives.mine.getBlobs()
  t.is(await again.core.count(end - 2, end), 0, 'the blocks of an upload cut short go')
  t.ok(freed[0] > 0, 'and are said')
  t.ok(await drives.has(version), 'the kept one stays')

  // an entry gone without its blocks (a drop a quit cut short): its blocks between two files go
  // as the drive opens, and what was cleared already isn't cleared again
  const [middle] = await drives.put([
    { path: await fileOf(t, 'middle.bin', bytes), id: newFileId() }
  ])
  const lastId = newFileId()
  const [last] = await drives.put([{ path: await fileOf(t, 'last.bin', bytes), id: lastId }])
  const middleBlob = (await drives.mine.entry(middle.path)).value.blob
  await drives.mine.del(middle.path)
  await drives.close()
  freed.length = 0
  drives = open()
  await drives.own()
  const third = await drives.mine.getBlobs()
  const { blockOffset, blockLength } = middleBlob
  t.is(await third.core.count(blockOffset, blockOffset + blockLength), 0, 'its blocks go')
  t.alike(freed, [blockLength * 64 * 1024], 'only those')
  t.ok(await drives.has(versionOf(drives, lastId, last)), 'the one after it stays')
  await drives.close()
  freed.length = 0
  drives = open()
  await drives.own()
  t.alike(freed, [], 'opened again: nothing is left to clear')

  // a clear says how many bytes of its blocks were here, once
  const here = { bytes: 0 }
  t.ok(await drives.clear(version, { freed: here }))
  t.is(here.bytes, bytes.byteLength)
  const twice = { bytes: -1 }
  t.ok(await drives.clear(version, { freed: twice }), 'its entry is still here')
  t.is(twice.bytes, 0, 'but none of its bytes')
})
