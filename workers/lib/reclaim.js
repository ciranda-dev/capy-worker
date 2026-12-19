const fs = require('fs')
const path = require('path')
const logged = require('./logged')

// Giving the disk back after a delete (5d and "se o cara apertou excluir desse
// computador, tem que excluir desse computador"). A Corestore keeps every core in one RocksDB
// database, and a block cleared (core.clear, Hyperblobs' clear) or a core purged (core.purge,
// store.purge) only gets a tombstone there: its bytes stay in the database's files, readable,
// and the space doesn't come back, after a restart too. Measured on 2026-10-25 with this
// package's corestore 7.15, hypercore 11.39 and hypercore-storage 3.4: a 600 MB file cleared or
// purged left 600 MB and its bytes on the disk, and core.compact() (one core's range) changed
// nothing. A compaction of the whole database is what gives it back, in two passes:
//   1. one that rewrites only the database's small index files and no live blob: the blob files
//      that held nothing but deleted blocks go. It takes milliseconds, and gives back nearly all
//      of a big file written on its own (2 GB between 1 GB of live data: all but 305 MB);
//   2. when that left deleted blocks as garbage in blob files they shared with live ones (a small
//      file always does, and a big one at its ends; counted, below), one that rewrites every
//      live blob into new files, so no file keeps a deleted block (the same 2 GB: everything, its
//      bytes gone, 0.6 s for the 1 GB of live data on an SSD). Its cost is the store's live data,
//      read and written once, whatever the delete's size: SLACK, the bytes a delete may leave on
//      the disk before it runs, is 0, the maintainer's rule; raising it trades bytes left for less
//      rewriting. It needs room on the disk for a copy of the live data, so it runs only when
//      there is that much free; else what's left waits for the next delete or start (kept in
//      `file`, so a quit doesn't forget it).
// A snapshot keeps them too (measured by test/reclaim.js and test/delete-disk.js): a
// database snapshot taken after the blocks were written and before they were deleted still sees
// them, and no compaction drops what a snapshot sees. Every HyperDB view holds one, of the
// database as it was at its last change (its engineSnapshot, a Hypercore snapshot session, which
// hypercore-storage takes as a RocksDB snapshot), until its next change: a room's view after a
// delete's tombstone, so a deleted message's files stay on every device until that room changes
// again; the account's after a room is left. No public call lets anyone else's snapshot go. So
// the first pass also takes the database's last level (bottommostLevelCompaction FORCE: what a
// snapshot no longer sees is dropped there too) and leaves what deleted blocks shared a blob file
// with counted as that file's garbage (rocksdb-native's `rocksdb.live-blob-file-garbage-size`,
// read with getProperty on the store's database); the full pass runs only when there is garbage to
// collect (rewriting every live blob for none takes nothing off the disk). What was deleted and
// didn't come back (as measured, within a tenth: what else the disk wrote meanwhile blurs it) is
// asked again a few times (RETRY, doubled each time, TRIES of them: a view's next change lets its
// snapshot go), and stays in `file` until a start's run, when no view has a snapshot yet and what
// it takes is all of it.
// Deviation from the docs, named: the Hypercore docs say clear reclaims storage "when possible"
// and purge "deletes its storage from disk", and neither mentions a compaction. `store.storage` is
// Corestore's documented backing storage (a hypercore-storage), and its compact(opts) hands
// rocksdb-native's compactRange options through; test/reclaim.js fails if a version of either
// stops giving the disk back.

// rocksdb-native's constants (its `constants` export), as compactRange takes them
const GC_FORCE = 1 // garbageCollectionPolicy.FORCE: rewrite the live blobs of the files it picks
const GC_DISABLE = 2 // garbageCollectionPolicy.DISABLE: rewrite no blob
const BOTTOM_FORCE = 2 // bottommostLevelCompaction.FORCE: the last level too, already compacted
const WAIT = 3000 // ms after the last delete before the database compacts (deletes come in runs)
const SLACK = 0 // bytes the cheap pass may leave of a delete before the full one runs (above)
const MARGIN = 1024 * 1024 * 1024 // free bytes the full pass keeps on the disk, past the copy
const GARBAGE = 'rocksdb.live-blob-file-garbage-size' // what blob files hold that nothing refers to
const NOISE = 0.1 // what of a delete may not show as freed, for what else the disk wrote meanwhile
const RETRY = 10 * 1000 // ms before what didn't come back is asked again, doubled each time
const MAX_RETRY = 10 * 60 * 1000
const TRIES = 12 // asked again at most this often (about an hour and a half), then at the next start

class Reclaim {
  // store: the Corestore (its database is the whole store's, namespaces included); dir: where it
  // is on disk, to measure; file: where what a delete left to free is kept across a quit; slack:
  // the bytes of a delete the cheap pass may leave before the full one runs; onfreed({ freed,
  // complete, size, failed? }) after each compaction: the bytes the store's folder shrank by
  // (measured), whether every deleted byte left the disk, the folder's size now, and failed when
  // it couldn't compact at all
  constructor(
    store,
    {
      dir,
      file = null,
      wait = WAIT,
      slack = SLACK,
      retry = RETRY,
      statfs = statfsOf,
      onfreed = noop,
      log = null
    } = {}
  ) {
    this.store = store
    this.dir = dir
    this.file = file
    this.wait = wait
    this.slack = slack
    this.retry = retry
    this.statfs = statfs
    this.onfreed = onfreed
    this.log = log
    this.owed = 0 // bytes deleted that may still be on the disk
    this.full = false // a delete of unknown size (a room left, an erase): the full pass runs
    this.timer = null
    this.running = Promise.resolve() // the compaction under way, settled
    this.queued = null // the one waiting for it
    this.keeping = Promise.resolve() // the file's last write, settled
    this.closed = false
    this.starting = false // the next run is a start's: no view has an older snapshot yet
    this.tries = 0 // runs asked again for what didn't come back
    this.again = null // the timer that asks again
    this.last = null // what the last run told onfreed
    this.freedAll = 0 // bytes every run so far gave back, as measured (a caller's before and after)
  }

  // What a quit left to free comes first
  async ready() {
    if (!this.file) return
    let saved = null
    try {
      saved = JSON.parse(await fs.promises.readFile(this.file, 'utf8'))
    } catch {
      return // nothing left, or a file that can't be read
    }
    const owed = Number(saved?.owed)
    const full = saved?.full === true
    if ((Number.isSafeInteger(owed) && owed > 0) || full) {
      this.starting = true
      this.soon(owed, { full })
    }
  }

  // A delete is done: `bytes` of it may be on the disk (full: how much isn't known, so every live
  // blob is rewritten). The database compacts once deletes stop coming for a moment
  soon(bytes = 0, { full = false } = {}) {
    if (this.closed) return
    if (Number.isSafeInteger(bytes) && bytes > 0) this.owed += bytes
    if (full) this.full = true
    this._keep()
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.run().catch((err) => this._failed(err))
    }, this.wait)
    this.timer.unref()
  }

  // The compaction now (after the one running, if any). Resolves with what onfreed is told
  run() {
    if (this.queued) return this.queued // one waiting reads what's owed when it starts
    const next = this.running.then(() => {
      this.queued = null
      return this._run()
    })
    this.queued = next
    this.running = next.catch(noop)
    return next
  }

  async _run() {
    clearTimeout(this.again)
    this.again = null
    if (this.closed) return null
    const owed = this.owed
    const full = this.full
    const starting = this.starting
    this.starting = false
    const before = await sizeOf(this.dir)
    await this.store.storage.compact({
      blobGarbageCollectionPolicy: GC_DISABLE,
      bottommostLevelCompaction: BOTTOM_FORCE
    })
    let size = await sizeOf(this.dir)
    let garbage = await this._garbage()
    if (garbage > this.slack && !this.closed && (await this._room(size))) {
      await this.store.storage.compact({
        blobGarbageCollectionPolicy: GC_FORCE,
        blobGarbageCollectionAgeCutoff: 1,
        bottommostLevelCompaction: BOTTOM_FORCE
      })
      size = await sizeOf(this.dir)
      garbage = await this._garbage()
    }
    const freed = Math.max(0, before - size)
    this.freedAll += freed
    // what a snapshot still sees (above): only a delete of a known size can tell, and not at a start
    const short = !starting && owed - freed > owed * NOISE
    const complete = garbage <= this.slack && !short
    if (complete) {
      this.owed = Math.max(0, this.owed - owed) // what was deleted since it started stays
      if (full) this.full = false
      this.tries = 0
    } else {
      this.owed = Math.max(0, this.owed - freed) // what came back isn't owed any more
      this._askAgain()
    }
    await this._keep()
    const result = { freed, complete, size }
    this.last = result
    this.onfreed(result)
    return result
  }

  // What didn't come back is asked again later, a few times; then it waits for the next start
  _askAgain() {
    if (this.closed || this.tries >= TRIES) return
    const wait = Math.min(this.retry * 2 ** this.tries, MAX_RETRY)
    this.tries++
    this.again = setTimeout(() => {
      this.again = null
      this.run().catch((err) => this._failed(err))
    }, wait)
    this.again.unref()
  }

  // The bytes the database's blob files hold that nothing refers to any more (0 when it can't say)
  async _garbage() {
    return Number(await this.store.storage.db.getProperty(GARBAGE)) || 0
  }

  // A compaction that failed: said, and what was owed stays for the next start (the file)
  _failed(err) {
    logged('reclaim', this.log)(err)
    this.onfreed({ freed: 0, complete: false, size: null, failed: true })
  }

  // Whether the disk has room for a copy of the store's live data (at most `size`) and MARGIN
  async _room(size) {
    try {
      const stats = await this.statfs(this.dir)
      return Number(stats.bavail) * Number(stats.bsize) >= size + MARGIN
    } catch {
      return false // it can't tell: the copy could fill the disk
    }
  }

  // The file says what is left to free, one write after the other
  _keep() {
    const write = async () => {
      if (!this.file) return
      if (this.owed === 0 && !this.full) return await fs.promises.rm(this.file, { force: true })
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true })
      const data = JSON.stringify({ v: 1, owed: this.owed, full: this.full })
      await fs.promises.writeFile(this.file, data)
    }
    this.keeping = this.keeping.then(write).catch(logged('reclaim keep', this.log))
    return this.keeping
  }

  // What's left to free stays in the file for the next start
  async close() {
    this.closed = true
    clearTimeout(this.timer)
    this.timer = null
    clearTimeout(this.again)
    this.again = null
    await this.running
    await this.keeping
  }
}

// The bytes of every file under a folder (0 for one that isn't there)
async function sizeOf(dir) {
  let names = null
  try {
    names = await fs.promises.readdir(dir)
  } catch {
    return 0
  }
  let size = 0
  for (const name of names) {
    const file = path.join(dir, name)
    // null: gone while it was read (a compaction drops files)
    const stat = await fs.promises.lstat(file).catch(() => null)
    if (stat?.isDirectory()) size += await sizeOf(file)
    else if (stat?.isFile()) size += stat.size
  }
  return size
}

function statfsOf(dir) {
  return fs.promises.statfs(dir)
}

function noop() {}

module.exports = { Reclaim, sizeOf, SLACK, MARGIN, TRIES }
