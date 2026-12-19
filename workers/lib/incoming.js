const { performance } = require('perf_hooks')
const { Rate } = require('./rate')

const EVERY = 250
const TICK = 1000
const STALL = 30 * 1000

class Incoming {
  constructor(
    parts,
    { onchange = noop, every = EVERY, tick = TICK, stall = STALL, manual = false, limit = 0 } = {}
  ) {
    this.parts = parts.map(({ core, blob }) => ({
      core,
      blob,
      start: blob.blockOffset,
      end: blob.blockOffset + blob.blockLength,
      blocks: 0,
      range: null
    }))
    this.onchange = onchange
    this.every = every
    this.tick = tick
    this.stall = stall
    this.state = 'waiting'
    this.manual = manual
    this.limit = limit
    this.got = 0
    this.closed = false
    this.running = false
    this.lastBlockAt = -Infinity
    this._told = null
    this._toldAt = -Infinity
    this._timer = null
    this._ticker = null
    this._listening = new Map()
    this.rate = new Rate()
  }

  get size() {
    return this.parts.reduce((sum, part) => sum + part.blob.byteLength, 0)
  }

  async ready() {
    for (const part of this.parts) {
      await part.core.ready()
      part.blocks = await part.core.count(part.start, part.end)
    }
    this._update()
  }

  status() {
    let bytes = 0
    for (const { blob, blocks } of this.parts) {
      bytes +=
        blocks >= blob.blockLength
          ? blob.byteLength
          : Math.floor((blob.byteLength * blocks) / blob.blockLength)
    }
    const size = this.size
    const status = {
      state: this.state,
      bytes,
      size,
      sources: this.sources(),
      speed: null,
      left: null
    }
    if (this.state === 'downloading') Object.assign(status, this.rate.read(bytes, size))
    return status
  }

  get done() {
    return this.parts.every((part) => part.blocks >= part.blob.blockLength)
  }

  sources() {
    const peers = new Set()
    for (const part of this.parts) {
      if (part.blocks >= part.blob.blockLength) continue
      for (const peer of part.core.peers) {
        if (hasSome(peer, part.start, part.end)) peers.add(peer)
      }
    }
    return peers.size
  }

  start() {
    if (this.closed || this.running || this.done || this.state === 'refused') return
    this.manual = false
    this.running = true
    this.lastBlockAt = performance.now()
    this.rate.reset()
    if (this.state === 'failed') this.state = 'waiting'
    for (const part of this.parts) {
      if (!this._listening.has(part.core)) {
        const ondownload = (index, bytes) => this._ondownload(part.core, index, bytes)
        this._listening.set(part.core, ondownload)
        part.core.on('download', ondownload)
      }
      if (part.blocks >= part.blob.blockLength) continue
      const range = part.core.download({ start: part.start, end: part.end })
      part.range = range
      range.done().then(
        () => this._partDone(part, range),
        () => this._broke(part, range)
      )
    }
    this._ticker = setInterval(() => this._look(), this.tick)
    this._ticker.unref()
    this._update(true)
  }

  retry() {
    if (this.closed) return
    this._stop()
    this.start()
  }

  _ondownload(core, index, bytes) {
    let counted = false
    for (const part of this.parts) {
      if (part.core !== core || index < part.start || index >= part.end) continue
      if (part.blocks < part.blob.blockLength) part.blocks++
      counted = true
    }
    if (!counted) return
    if (this.state === 'refused') {
      this.lastBlockAt = performance.now()
      return
    }
    this.got += bytes
    if (this.limit > 0 && this.got > this.limit) {
      this._stop()
      this.state = 'refused'
      this.lastBlockAt = performance.now()
      this._update(true)
      return
    }
    this.lastBlockAt = performance.now()
    this._update()
  }

  async _partDone(part, range) {
    if (part.range !== range) return
    part.range = null
    part.blocks = await part.core.count(part.start, part.end)
    if (this.done) this._stop()
    this._update(true)
  }

  _broke(part, range) {
    if (part.range !== range || this.closed) return
    part.range = null
    this._stop()
    this.state = 'failed'
    this._update(true)
  }

  _look() {
    if (this.state === 'downloading' && performance.now() - this.lastBlockAt >= this.stall) {
      this._stop()
      this.state = 'failed'
      this._update(true)
      return
    }
    this._update()
  }

  _update(now = false) {
    if (this.state !== 'refused') this.state = this._stateNow()
    this._tell(now)
  }

  _stateNow() {
    if (this.done) return 'done'
    if (this.manual) return 'manual'
    if (this.state === 'failed') return 'failed'
    const was = this.state
    const state = this.sources() > 0 ? 'downloading' : 'waiting'
    if (was !== 'downloading' && state === 'downloading') this.lastBlockAt = performance.now()
    return state
  }

  _tell(now) {
    if (this.closed) return
    const status = this.status()
    const told = this._told
    const changed = !told || told.state !== status.state || told.sources !== status.sources
    if (!changed && percent(status) === percent(told)) return
    if (!changed && !now && performance.now() - this._toldAt < this.every) {
      if (this._timer !== null) return
      this._timer = setTimeout(() => {
        this._timer = null
        this._tell(true)
      }, this.every)
      return
    }
    clearTimeout(this._timer)
    this._timer = null
    this._told = status
    this._toldAt = performance.now()
    this.onchange(status)
  }

  _stop() {
    this.running = false
    clearInterval(this._ticker)
    this._ticker = null
    for (const part of this.parts) {
      const range = part.range
      part.range = null
      if (range) range.destroy()
    }
  }

  async quiet(ms = 1000) {
    while (!this.closed && performance.now() - this.lastBlockAt < ms) {
      await new Promise((resolve) =>
        setTimeout(resolve, ms - (performance.now() - this.lastBlockAt))
      )
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this._stop()
    clearTimeout(this._timer)
    this._timer = null
    for (const [core, ondownload] of this._listening) core.off('download', ondownload)
    this._listening.clear()
  }
}

function hasSome(peer, start, end) {
  if (peer.remoteContiguousLength > start) return true
  const first = peer.remoteBitfield.firstSet(start)
  return first !== -1 && first < end
}

function percent({ bytes, size }) {
  return size === 0 ? 100 : Math.floor((bytes / size) * 100)
}

function noop() {}

async function closeIncoming(known) {
  const incoming = await Promise.resolve(known).catch(noop)
  if (incoming instanceof Incoming) incoming.close()
}

module.exports = { Incoming, hasSome, closeIncoming, EVERY, TICK, STALL }
