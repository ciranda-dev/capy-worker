const { performance } = require('perf_hooks')
const b4a = require('b4a')
const Link = require('./quality')
const { VOICES, PREROLL } = require('./presence-limits')
const datagrams = require('./presence-datagrams')
const { HEADER, MAX_FRAME, MAX_VIDEO, FRAGMENT, NUMBERED_FRAGMENT, MAX_FRAGMENTS } = datagrams
const { KEYFRAME, SCREEN, LAYOUT_NUMBERED, LAYOUT_REDUNDANT, MAX_BACK, TRACKS } = datagrams
const { encodeAudio, encodeRedundant, encodeVideo } = datagrams
const { isIdentityKey } = require('./presence-proofs')

const PARTIAL_FOR = 1000
const MAX_PARTIAL = 4
const TAKES_ALL = JSON.stringify({ camera: true, screen: true })
const FRESH = 100
// video is paced at 2.5 times its own recent rate (WebRTC's pacing factor), so voice slips in between a keyframe's datagrams
const PACE_MIN = 125
const PACE_TIMES = 2.5
const PACE_WINDOW = 2000
const PACE_BURST = 4 * (HEADER + MAX_FRAME)
const MAX_QUEUED = 8 * MAX_VIDEO
const PACE_TICK = 5

module.exports = class PresenceMedia {
  constructor(presence) {
    this.presence = presence
    this._recent = []
    this._queue = []
    this._queued = 0
    this._offered = []
    this._offeredBytes = 0
    this._credit = PACE_BURST
    this._pacedAt = performance.now()
    this._timer = null
  }

  takeVideo({ camera = null, screen = null } = {}) {
    this.presence._takes = { camera: keySetOf(camera), screen: keySetOf(screen) }
    for (const channel of this.presence.channels) this._sayTakes(channel)
  }

  _takesFrom(key, track) {
    const takes = this.presence._takes[track]
    return takes === null || takes.has(key)
  }

  _sayTakes(channel) {
    if (!this.presence.inCall || !this.presence.callState._inCallOn(channel)) return
    if (this._takesFor(channel) !== this.presence._takeSaid.get(channel)) {
      this.presence.callState._sendVoice(channel)
    }
  }

  _takesFor(channel) {
    const key = this.presence._who.get(channel)
    return JSON.stringify({
      camera: this._takesFrom(key, 'camera'),
      screen: this._takesFrom(key, 'screen')
    })
  }

  _saidTakes(channel, text) {
    const before = JSON.parse(this.presence._takeSaid.get(channel) || TAKES_ALL)
    const takes = JSON.parse(text)
    for (const track of TRACKS) {
      if (!before[track] || takes[track]) continue
      this.presence._links.get(channel)?.forget(track)
      this.presence._frames.get(channel)?.delete(track)
    }
    this.presence._takeSaid.set(channel, text)
    return takes
  }

  _pickVoices(call) {
    for (const key of [...this.presence._spokeAt.keys()]) {
      if (!call.has(key)) this.presence._spokeAt.delete(key)
    }
    for (const key of [...this.presence._preroll.keys()]) {
      if (!call.has(key)) this.presence._preroll.delete(key)
    }
    const was = this.presence._voices
    if (call.size <= VOICES) {
      this.presence._voices = null
    } else {
      const spoke = (key) => this.presence._spokeAt.get(key) || 0
      const ranked = [...call.entries()].sort(
        ([a, x], [b, y]) => y.speaking - x.speaking || spoke(b) - spoke(a) || (a < b ? -1 : 1)
      )
      this.presence._voices = new Set(ranked.slice(0, VOICES).map(([key]) => key))
    }
    if (was === null) return
    for (const key of call.keys()) {
      if (was.has(key) || (this.presence._voices !== null && !this.presence._voices.has(key))) {
        continue
      }
      const held = this.presence._preroll.get(key) || []
      this.presence._preroll.delete(key)
      for (const frame of held) this.presence.emit('audio', { from: key, ...frame })
    }
  }

  _hold(from, seq, at, data) {
    let held = this.presence._preroll.get(from)
    if (!held) this.presence._preroll.set(from, (held = []))
    held.push({ seq, at, data: b4a.from(data) })
    if (held.length > PREROLL) held.shift()
  }

  sendAudio(data, { seq, at, track = 'voice' }) {
    if (!b4a.isBuffer(data) || data.byteLength > MAX_FRAME) {
      throw new Error(`an audio frame is a buffer of up to ${MAX_FRAME} bytes`)
    }
    if (!this.presence.inCall) return 0
    const screen = track === 'screen'
    const now = performance.now()
    const older = screen ? [] : this._recent.filter((frame) => now - frame.sent <= FRESH)
    const frame = { seq, at, data: b4a.from(data), sent: now, to: new Set() }
    if (!screen) this._recent = [...older, frame].slice(-MAX_BACK)
    let plain = null
    let redundant = null
    let sent = 0
    for (const channel of this.presence.channels) {
      if (!this.presence.callState._media(channel)) continue
      let datagram = plain || (plain = encodeAudio(this.presence.topic, seq, at, data, screen))
      if (!screen && this.presence._voice.get(channel).media >= LAYOUT_REDUNDANT) {
        // only frames this person was sent already: nothing said before they joined
        const theirs = older.filter((before) => before.to.has(channel))
        datagram =
          theirs.length === older.length
            ? redundant || (redundant = encodeRedundant(this.presence.topic, seq, at, data, older))
            : encodeRedundant(this.presence.topic, seq, at, data, theirs)
      }
      frame.to.add(channel)
      channel.userData.trySend(datagram)
      this.presence.sentBytes += datagram.byteLength
      sent++
    }
    return sent
  }

  sendVideo(data, { seq, at, key = false, track = 'camera' }) {
    if (!b4a.isBuffer(data) || data.byteLength === 0 || data.byteLength > MAX_VIDEO) {
      throw new Error(`a video frame is a buffer of 1 to ${MAX_VIDEO} bytes`)
    }
    if (!this.presence.inCall || this._queued + data.byteLength > MAX_QUEUED) return 0
    const flags = (key ? KEYFRAME : 0) | (track === 'screen' ? SCREEN : 0)
    const lane = track === 'screen' ? 'screen' : 'camera'
    const first = this.presence._numbered[lane] + 1
    this.presence._numbered[lane] =
      (this.presence._numbered[lane] + Math.ceil(data.byteLength / NUMBERED_FRAGMENT)) >>> 0
    let plain = null
    let numbered = null
    const lists = []
    for (const channel of this.presence.channels) {
      if (!this.presence.callState._media(channel)) continue
      if (!this.presence._voice.get(channel).takes[lane]) continue
      let datagrams
      if (this.presence._voice.get(channel).media >= LAYOUT_NUMBERED) {
        datagrams =
          numbered || (numbered = encodeVideo(this.presence.topic, seq, at, flags, data, first))
      } else {
        datagrams = plain || (plain = encodeVideo(this.presence.topic, seq, at, flags, data))
      }
      lists.push({ channel, datagrams })
    }
    const queued = this._queued
    const longest = Math.max(0, ...lists.map(({ datagrams }) => datagrams.length))
    for (let i = 0; i < longest; i++) {
      for (const { channel, datagrams } of lists) {
        if (i >= datagrams.length) continue
        this._queue.push({ channel, lane, datagram: datagrams[i] })
        this._queued += datagrams[i].byteLength
      }
    }
    const bytes = this._queued - queued
    this._offered.push({ at: performance.now(), bytes })
    this._offeredBytes += bytes
    this._drain()
    return lists.length
  }

  _pace(now) {
    while (this._offered.length > 0 && now - this._offered[0].at > PACE_WINDOW) {
      this._offeredBytes -= this._offered.shift().bytes
    }
    return Math.max(PACE_MIN, (PACE_TIMES * this._offeredBytes) / PACE_WINDOW)
  }

  _drain() {
    clearTimeout(this._timer)
    this._timer = null
    const now = performance.now()
    const pace = this._pace(now)
    const most = Math.max(PACE_BURST, pace * 4 * PACE_TICK)
    this._credit = Math.min(most, this._credit + (now - this._pacedAt) * pace)
    this._pacedAt = now
    while (this._queue.length > 0 && this._credit > 0) {
      const { channel, lane, datagram } = this._queue.shift()
      this._queued -= datagram.byteLength
      this._credit -= datagram.byteLength
      if (!this.presence.channels.has(channel) || !this.presence.callState._media(channel)) continue
      if (!this.presence._voice.get(channel).takes[lane]) continue
      channel.userData.trySend(datagram)
      this.presence.sentBytes += datagram.byteLength
    }
    if (this._queue.length > 0) this._timer = setTimeout(() => this._drain(), PACE_TICK)
  }

  close() {
    clearTimeout(this._timer)
    this._queue = []
  }

  _onaudio(socket, seq, at, data, older = []) {
    const channel = this.presence._bySocket.get(socket)
    if (!this.presence.callState._media(channel) || data.byteLength > MAX_FRAME) return
    if (!this.presence.budgets._mediaBudget(channel).audio.take()) return
    const link = this._linkOf(channel)
    const now = performance.now()
    link.datagram(seq, now)
    for (const frame of older) {
      if (link.frame(frame.seq, now) === 'double') continue
      if (!this.presence.budgets._mediaBudget(channel).audio.take()) break
      this._heard(channel, frame.seq, frame.at, frame.data)
    }
    if (link.frame(seq, now, at) !== 'double') this._heard(channel, seq, at, data)
  }

  _heard(channel, seq, at, data) {
    const from = this.presence._who.get(channel)
    if (
      this.presence._voices !== null &&
      !this.presence._voices.has(from) &&
      from !== this.presence.identity?.hex
    ) {
      this._hold(from, seq, at, data)
      return
    }
    this.presence.emit('audio', { from, seq, at, data })
  }

  _onscreenaudio(socket, seq, at, data) {
    const channel = this.presence._bySocket.get(socket)
    if (!this.presence.callState._media(channel) || data.byteLength > MAX_FRAME) return
    if (this.presence._voice.get(channel)?.screen !== true) return
    if (!this.presence.budgets._mediaBudget(channel).screenAudio.take()) return
    const from = this.presence._who.get(channel)
    this.presence.emit('screen-audio', { from, seq, at, data })
  }

  _onvideo(socket, { seq, at, index, count, key, track, fragment, packet = null }) {
    const channel = this.presence._bySocket.get(socket)
    if (!this.presence.callState._media(channel)) return
    if (count === 0 || count > MAX_FRAGMENTS || index >= count) return
    if (fragment.byteLength > (packet === null ? FRAGMENT : NUMBERED_FRAGMENT)) return
    if (!this._takesFrom(this.presence._who.get(channel), track)) return
    const budget = this.presence.budgets._mediaBudget(channel)
    if (!budget.fragments.take()) return
    const link = this._linkOf(channel)
    if (packet !== null) link.packet(track, packet, performance.now(), at)
    let tracks = this.presence._frames.get(channel)
    if (!tracks) {
      tracks = new Map()
      this.presence._frames.set(channel, tracks)
    }
    let frames = tracks.get(track)
    if (!frames) {
      frames = { done: null, partial: new Map() }
      tracks.set(track, frames)
    }
    if (frames.done !== null && ((seq - frames.done) | 0) <= 0) return
    const now = performance.now()
    let frame = frames.partial.get(seq)
    if (!frame) {
      if (!budget.partials.take(0, now)) return
      for (const [old, partial] of frames.partial) {
        if (now - partial.started > PARTIAL_FOR) frames.partial.delete(old)
      }
      if (frames.partial.size >= MAX_PARTIAL) {
        frames.partial.delete(frames.partial.keys().next().value)
      }
      frame = { at, key: false, count, parts: new Map(), got: 0, started: now }
      frames.partial.set(seq, frame)
    }
    if (frame.count !== count || frame.parts.has(index)) return
    frame.parts.set(index, b4a.from(fragment))
    frame.key = frame.key || key
    if (++frame.got < count) return
    frames.done = seq
    for (const old of frames.partial.keys()) {
      if (((old - seq) | 0) <= 0) frames.partial.delete(old)
    }
    link.whole(track, seq, now)
    const parts = []
    let bytes = 0
    for (let i = 0; i < count; i++) {
      parts.push(frame.parts.get(i))
      bytes += parts[i].byteLength
    }
    if (!budget[track].take(bytes, now)) return
    const from = this.presence._who.get(channel)
    const data = b4a.concat(parts)
    this.presence.emit('video', { from, seq, at: frame.at, key: frame.key, track, data })
  }

  _linkOf(channel) {
    let link = this.presence._links.get(channel)
    if (!link) this.presence._links.set(channel, (link = new Link()))
    return link
  }
}

function keySetOf(list) {
  return Array.isArray(list) ? new Set(list.filter(isIdentityKey)) : null
}
