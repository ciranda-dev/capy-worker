// A chat message's files coming in: photos, videos, sounds and files of up to 100 MB,
// the ones the blob server hands the view. Before, the view asked the blob server for each photo
// at once, and a photo whose sender was away hung there with no word: Hypercore waits for its
// blocks with no timeout, and each request that waits keeps one of the six connections Chromium
// opens to the blob server, so a few of them held up every other photo too. Now the worker
// downloads the message's blocks itself (a Hypercore range per file, as bigfiles.js Transfer
// does for a big one) and says how far along it is, measured: the blocks of each file this
// device has (core.count, then each 'download'), and the connected peers that have some of what
// is missing (their remote bitfield, which Hypercore updates with no event, so it's looked at
// every TICK). The view loads a photo once it's all here.
//
// parts: [{ core, blob }] (blob: where a file is, files.js isBlob), the cores opened by the room,
// which closes them; onchange(status) at most every `every` ms and when the percent moves by 1 or
// more, and on every change of state. status(): { state, bytes, size, sources, speed, left } where state is
// 'done' (all here), 'downloading' (a peer has some of what is missing), 'waiting' (no connected
// peer has any of it) or 'failed' (a peer had it and nothing came for `stall` ms, or the download
// broke); retry() asks for it again. status() also has speed (bytes a second, over the last 3 s)
// and left (seconds, only at a steady speed), null whenever they aren't known (rate.js)
//
// `manual` is a message this device doesn't fetch without a click: what's here is
// counted and said ('manual' until it's all here) and nothing downloads until start(). `limit`
// (a voice message, a GIF that came by itself) is the most bytes it may take: the blocks'
// own bytes as they come (Hypercore's 'download' says each one's), so one heavier than its record
// says stops at once, 'refused', and the account clears what came
const { Rate } = require('./rate')

const EVERY = 250 // ms between two progress reports, at most
const TICK = 1000 // ms between two looks at who has what
const STALL = 30 * 1000 // ms with a source and no block before it's said to have failed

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
      blocks: 0, // of its range, here
      range: null
    }))
    this.onchange = onchange
    this.every = every
    this.tick = tick
    this.stall = stall
    this.state = 'waiting'
    this.manual = manual
    this.limit = limit // 0: none
    this.got = 0 // bytes downloaded here, this session
    this.closed = false
    this.running = false
    this.lastBlockAt = 0
    this._told = null // the status last said
    this._toldAt = 0
    this._timer = null
    this._ticker = null
    this._listening = new Map() // core -> its 'download' listener
    this.rate = new Rate()
  }

  get size() {
    return this.parts.reduce((sum, part) => sum + part.blob.byteLength, 0)
  }

  // What's here already: counted, and the state from it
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

  // The connected peers that have some of what is still missing here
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

  // Downloads what's missing, and reports as it comes
  start() {
    if (this.closed || this.running || this.done || this.state === 'refused') return
    this.manual = false
    this.running = true
    this.lastBlockAt = Date.now()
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

  // Try again: the ranges go and come again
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
      this.lastBlockAt = Date.now() // asked for before it stopped, still coming (quiet())
      return
    }
    this.got += bytes
    if (this.limit > 0 && this.got > this.limit) {
      this._stop()
      this.state = 'refused'
      this.lastBlockAt = Date.now()
      this._update(true)
      return
    }
    this.lastBlockAt = Date.now()
    this._update()
  }

  // A range resolves once all of it is here: counted again, which is exact
  async _partDone(part, range) {
    if (part.range !== range) return
    part.range = null
    part.blocks = await part.core.count(part.start, part.end)
    if (this.done) this._stop()
    this._update(true)
  }

  // A range that ended without this asking (the core closed under it, a block refused)
  _broke(part, range) {
    if (part.range !== range || this.closed) return
    part.range = null
    this._stop()
    this.state = 'failed'
    this._update(true)
  }

  // Who has what, and whether it has stalled
  _look() {
    if (this.state === 'downloading' && Date.now() - this.lastBlockAt >= this.stall) {
      this._stop()
      this.state = 'failed'
      this._update(true)
      return
    }
    this._update()
  }

  // The state from what's here and who has it; reported (throttled unless `now`)
  // (one refused, past its limit, stays so whatever comes)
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
    // a source showed up: its stall is counted from now
    if (was !== 'downloading' && state === 'downloading') this.lastBlockAt = Date.now()
    return state
  }

  _tell(now) {
    if (this.closed) return
    const status = this.status()
    const told = this._told
    const changed = !told || told.state !== status.state || told.sources !== status.sources
    if (!changed && percent(status) === percent(told)) return
    if (!changed && !now && Date.now() - this._toldAt < this.every) {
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
    this._toldAt = Date.now()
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

  // Resolves once no block of it came for `ms` (one refused: what it asked for before it stopped
  // has all come, so clearing what came leaves none of it)
  async quiet(ms = 1000) {
    while (!this.closed && Date.now() - this.lastBlockAt < ms) {
      await new Promise((resolve) => setTimeout(resolve, ms - (Date.now() - this.lastBlockAt)))
    }
  }

  // The view stopped looking: nothing more is downloaded or said. The blocks that came stay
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

// Whether a peer says it has some block in [start, end)
function hasSome(peer, start, end) {
  if (peer.remoteContiguousLength > start) return true
  const first = peer.remoteBitfield.firstSet(start)
  return first !== -1 && first < end
}

function percent({ bytes, size }) {
  return size === 0 ? 100 : Math.floor((bytes / size) * 100)
}

function noop() {}

// What a watch made, closed: an Incoming, or the status a message with nothing to measure got
async function closeIncoming(known) {
  const incoming = await Promise.resolve(known).catch(noop)
  if (incoming instanceof Incoming) incoming.close()
}

module.exports = { Incoming, hasSome, closeIncoming, EVERY, TICK, STALL }
