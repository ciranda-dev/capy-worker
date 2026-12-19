const fs = require('fs')
const path = require('path')
const logged = require('./logged')

const GC_FORCE = 1
const GC_DISABLE = 2
const BOTTOM_FORCE = 2
const WAIT = 3000
const SLACK = 0
const MARGIN = 1024 * 1024 * 1024
const GARBAGE = 'rocksdb.live-blob-file-garbage-size'
const NOISE = 0.1
const RETRY = 10 * 1000
const MAX_RETRY = 10 * 60 * 1000
const TRIES = 12

class Reclaim {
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
    this.owed = 0
    this.full = false
    this.timer = null
    this.running = Promise.resolve()
    this.queued = null
    this.keeping = Promise.resolve()
    this.closed = false
    this.starting = false
    this.tries = 0
    this.again = null
    this.last = null
    this.freedAll = 0
  }

  async ready() {
    if (!this.file) return
    let saved = null
    try {
      saved = JSON.parse(await fs.promises.readFile(this.file, 'utf8'))
    } catch {
      return
    }
    const owed = Number(saved?.owed)
    const full = saved?.full === true
    if ((Number.isSafeInteger(owed) && owed > 0) || full) {
      this.starting = true
      this.soon(owed, { full })
    }
  }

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

  run() {
    if (this.queued) return this.queued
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
    const short = !starting && owed - freed > owed * NOISE
    const complete = garbage <= this.slack && !short
    if (complete) {
      this.owed = Math.max(0, this.owed - owed)
      if (full) this.full = false
      this.tries = 0
    } else {
      this.owed = Math.max(0, this.owed - freed)
      this._askAgain()
    }
    await this._keep()
    const result = { freed, complete, size }
    this.last = result
    this.onfreed(result)
    return result
  }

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

  async _garbage() {
    return Number(await this.store.storage.db.getProperty(GARBAGE)) || 0
  }

  _failed(err) {
    logged('reclaim', this.log)(err)
    this.onfreed({ freed: 0, complete: false, size: null, failed: true })
  }

  async _room(size) {
    try {
      const stats = await this.statfs(this.dir)
      return Number(stats.bavail) * Number(stats.bsize) >= size + MARGIN
    } catch {
      return false
    }
  }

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
