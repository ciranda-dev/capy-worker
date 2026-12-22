const b4a = require('b4a')
const { LAYOUT } = require('./probe')

const MAGIC_C = 0x43
const MAGIC_A = 0x41
const VERSION = 1
const AUDIO = 1
const HEADER = 20
const MAX_FRAME = 1000

const VIDEO = 2
const VIDEO_HEADER = HEADER + 5
const FRAGMENT = HEADER + MAX_FRAME - VIDEO_HEADER
const MAX_VIDEO = 1024 * 1024
const KEYFRAME = 1
const SCREEN = 2
const NUMBERED = 3
const NUMBERED_HEADER = VIDEO_HEADER + 4
const NUMBERED_FRAGMENT = HEADER + MAX_FRAME - NUMBERED_HEADER
const MAX_FRAGMENTS = Math.ceil(MAX_VIDEO / NUMBERED_FRAGMENT)
const LAYOUT_NUMBERED = 2
const MEDIA = LAYOUT_NUMBERED
const TRACKS = ['camera', 'screen']

const PROBE = 4
const ECHO = 5
const SCREEN_AUDIO = 6
const AUDIO_KINDS = { [AUDIO]: 'audio', [SCREEN_AUDIO]: 'screen-audio' }
const PROBE_BODY = LAYOUT.body

const routers = new WeakMap()

function header(kind, topic, seq, at, size) {
  const datagram = b4a.allocUnsafe(size)
  datagram[0] = MAGIC_C
  datagram[1] = MAGIC_A
  datagram[2] = VERSION
  datagram[3] = kind
  datagram.set(topic.subarray(0, 8), 4)
  const view = new DataView(datagram.buffer, datagram.byteOffset, datagram.byteLength)
  view.setUint32(12, seq >>> 0)
  view.setUint32(16, at >>> 0)
  return { datagram, view }
}

function encodeAudio(topic, seq, at, data, screen = false) {
  const kind = screen ? SCREEN_AUDIO : AUDIO
  const { datagram } = header(kind, topic, seq, at, HEADER + data.byteLength)
  datagram.set(data, HEADER)
  return datagram
}

function encodeVideo(topic, seq, at, flags, data, first = null) {
  const kind = first === null ? VIDEO : NUMBERED
  const head = first === null ? VIDEO_HEADER : NUMBERED_HEADER
  const size = first === null ? FRAGMENT : NUMBERED_FRAGMENT
  const count = Math.ceil(data.byteLength / size)
  const datagrams = []
  for (let index = 0; index < count; index++) {
    const fragment = data.subarray(index * size, (index + 1) * size)
    const { datagram, view } = header(kind, topic, seq, at, head + fragment.byteLength)
    view.setUint16(HEADER, index)
    view.setUint16(HEADER + 2, count)
    datagram[HEADER + 4] = flags
    if (first !== null) view.setUint32(VIDEO_HEADER, (first + index) >>> 0)
    datagram.set(fragment, head)
    datagrams.push(datagram)
  }
  return datagrams
}

function encodeProbe(topic, id, { stream, seq, size, tag }, at) {
  const { datagram, view } = header(PROBE, topic, seq, at, size)
  view.setUint32(HEADER, id)
  datagram[HEADER + 4] = stream
  view.setUint32(HEADER + 5, 0)
  datagram.set(tag, HEADER + 9)
  datagram.fill(0, HEADER + PROBE_BODY)
  return datagram
}

function echoOf(datagram, at) {
  const echo = b4a.from(datagram)
  echo[3] = ECHO
  new DataView(echo.buffer, echo.byteOffset, echo.byteLength).setUint32(HEADER + 5, at >>> 0)
  return echo
}

function decode(datagram) {
  const kind = datagram[3]
  const probe = kind === PROBE || kind === ECHO
  const head = kind === NUMBERED ? NUMBERED_HEADER : kind === VIDEO ? VIDEO_HEADER : HEADER
  if (datagram.byteLength <= head || (probe && datagram.byteLength < HEADER + PROBE_BODY)) {
    return null
  }
  if (datagram[0] !== MAGIC_C || datagram[1] !== MAGIC_A) return null
  if (datagram[2] !== VERSION) return null
  const audio = kind === AUDIO || kind === SCREEN_AUDIO
  if (!audio && !probe && head === HEADER) return null
  const view = new DataView(datagram.buffer, datagram.byteOffset, datagram.byteLength)
  const out = {
    tag: b4a.toString(datagram, 'hex', 4, 12),
    kind: audio ? AUDIO_KINDS[kind] : probe ? (kind === PROBE ? 'probe' : 'echo') : 'video',
    seq: view.getUint32(12),
    at: view.getUint32(16)
  }
  if (audio) {
    out.data = datagram.subarray(HEADER)
    return out
  }
  if (probe) {
    out.id = view.getUint32(HEADER)
    out.stream = datagram[HEADER + 4]
    out.clock = view.getUint32(HEADER + 5)
    out.check = datagram.subarray(HEADER + 9, HEADER + PROBE_BODY)
    out.size = datagram.byteLength
    return out
  }
  out.index = view.getUint16(HEADER)
  out.count = view.getUint16(HEADER + 2)
  out.key = (datagram[HEADER + 4] & KEYFRAME) !== 0
  out.track = datagram[HEADER + 4] & SCREEN ? 'screen' : 'camera'
  out.packet = kind === NUMBERED ? view.getUint32(VIDEO_HEADER) : null
  out.fragment = datagram.subarray(head)
  return out
}

function route(socket, presence) {
  let rooms = routers.get(socket)
  if (!rooms) {
    rooms = new Map()
    routers.set(socket, rooms)
    socket.on('message', (datagram) => dispatch(socket, datagram))
  }
  rooms.set(tagOf(presence.topic), presence)
}

function unroute(socket, presence) {
  routers.get(socket).delete(tagOf(presence.topic))
}

function dispatch(socket, datagram) {
  const read = decode(datagram)
  if (!read) return
  const presence = routers.get(socket).get(read.tag)
  if (!presence) return
  if (read.kind === 'audio') presence.streams._onaudio(socket, read.seq, read.at, read.data)
  else if (read.kind === 'screen-audio') {
    presence.streams._onscreenaudio(socket, read.seq, read.at, read.data)
  } else if (read.kind === 'probe') presence.prober._onprobedatagram(socket, read, datagram)
  else if (read.kind === 'echo') presence.prober._onecho(socket, read)
  else presence.streams._onvideo(socket, read)
}

function tagOf(topic) {
  return b4a.toString(topic, 'hex', 0, 8)
}

module.exports = {
  MAX_FRAME,
  FRAGMENT,
  MAX_VIDEO,
  KEYFRAME,
  SCREEN,
  NUMBERED_FRAGMENT,
  NUMBERED_HEADER,
  MAX_FRAGMENTS,
  LAYOUT_NUMBERED,
  MEDIA,
  HEADER,
  PROBE_BODY,
  TRACKS,
  encodeAudio,
  encodeVideo,
  encodeProbe,
  echoOf,
  decode,
  route,
  unroute
}
