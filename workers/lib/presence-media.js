// Presence's audio and video (presence.js holds it as this.streams)
const b4a = require('b4a')
const Link = require('./quality')
const { VOICES, PREROLL } = require('./presence-limits')
const datagrams = require('./presence-datagrams')
const { MAX_FRAME, MAX_VIDEO, FRAGMENT, NUMBERED_FRAGMENT, MAX_FRAGMENTS } = datagrams
const { KEYFRAME, SCREEN, LAYOUT_NUMBERED, TRACKS, encodeAudio, encodeVideo } = datagrams
const { isIdentityKey } = require('./presence-proofs')

const PARTIAL_FOR = 1000 // ms a frame missing fragments is waited for
const MAX_PARTIAL = 4 // frames being put together per sender at once
const TAKES_ALL = JSON.stringify({ camera: true, screen: true })

module.exports = class PresenceMedia {
  constructor(presence) {
    this.presence = presence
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

  // what this side stops taking is forgotten in the link reading and the frames being put together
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

  // past VOICES others, only the ones talking now, then the ones who talked last, reach the window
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

  // trySend drops it silently on a connection that isn't UDX (a relayed one, say)
  sendAudio(data, { seq, at }) {
    if (!b4a.isBuffer(data) || data.byteLength > MAX_FRAME) {
      throw new Error(`an audio frame is a buffer of up to ${MAX_FRAME} bytes`)
    }
    if (!this.presence.inCall) return 0
    const datagram = encodeAudio(this.presence.topic, seq, at, data)
    let sent = 0
    for (const channel of this.presence.channels) {
      if (!this.presence.callState._media(channel)) continue
      channel.userData.trySend(datagram)
      this.presence.sentBytes += datagram.byteLength
      sent++
    }
    return sent
  }

  // each person gets the newest layout they read, each layout cut once and only when needed
  sendVideo(data, { seq, at, key = false, track = 'camera' }) {
    if (!b4a.isBuffer(data) || data.byteLength === 0 || data.byteLength > MAX_VIDEO) {
      throw new Error(`a video frame is a buffer of 1 to ${MAX_VIDEO} bytes`)
    }
    if (!this.presence.inCall) return 0
    const flags = (key ? KEYFRAME : 0) | (track === 'screen' ? SCREEN : 0)
    const lane = track === 'screen' ? 'screen' : 'camera'
    const first = this.presence._numbered[lane] + 1
    this.presence._numbered[lane] =
      (this.presence._numbered[lane] + Math.ceil(data.byteLength / NUMBERED_FRAGMENT)) >>> 0
    let plain = null
    let numbered = null
    let sent = 0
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
      for (const datagram of datagrams) {
        channel.userData.trySend(datagram)
        this.presence.sentBytes += datagram.byteLength
      }
      sent++
    }
    return sent
  }

  _onaudio(socket, seq, at, data) {
    const channel = this.presence._bySocket.get(socket)
    if (!this.presence.callState._media(channel) || data.byteLength > MAX_FRAME) return
    if (!this.presence.budgets._mediaBudget(channel).audio.take()) return
    this._linkOf(channel).frame(seq, Date.now(), at)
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

  // a frame is emitted once, whole; older ones of its track and ones waiting too long are dropped
  _onvideo(socket, { seq, at, index, count, key, track, fragment, packet = null }) {
    const channel = this.presence._bySocket.get(socket)
    if (!this.presence.callState._media(channel)) return
    if (count === 0 || count > MAX_FRAGMENTS || index >= count) return
    if (fragment.byteLength > (packet === null ? FRAGMENT : NUMBERED_FRAGMENT)) return
    if (!this._takesFrom(this.presence._who.get(channel), track)) return
    const budget = this.presence.budgets._mediaBudget(channel)
    if (!budget.fragments.take()) return
    const link = this._linkOf(channel)
    if (packet !== null) link.packet(track, packet, Date.now(), at)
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
    const now = Date.now()
    let frame = frames.partial.get(seq)
    if (!frame) {
      // nothing is allocated at the size a peer says: the pieces are kept as they come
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
    // the window would decode every frame handed on, so whole frames are budgeted too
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
