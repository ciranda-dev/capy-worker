const ReadyResource = require('ready-resource')
const b4a = require('b4a')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const z32 = require('z32')
const BlindPairing = require('blind-pairing')

const MAX_CAPACITY = 16
const OLDER_CAPACITY = 8
const ERASE_AFTER = 24 * 60 * 60 * 1000
const MIN_ERASE_AFTER = 60 * 1000
const MAX_ERASE_AFTER = 7 * 24 * 60 * 60 * 1000
const INVITE_FOR = 60 * 60 * 1000
const REASONS = ['owner', 'ended', 'timer']
const VERSION = 1
const RETRY = [1000, 2000, 5000]
const FORCE_RELAY = new Set([
  'HOLEPUNCH_ABORTED',
  'HOLEPUNCH_DOUBLE_RANDOMIZED_NATS',
  'REMOTE_NOT_HOLEPUNCHABLE',
  'CANNOT_HOLEPUNCH'
])

function settingsOf({ capacity = 2 } = {}) {
  if (!isCapacity(capacity)) throw new Error(`capacity must be 2 to ${MAX_CAPACITY} people`)
  return { capacity, eraseOnEnd: true, eraseAfter: ERASE_AFTER }
}

function isSettings({ capacity, eraseAfter, peer }) {
  return isCapacity(capacity) && isEraseAfter(eraseAfter) && peer.byteLength === 32
}

function isCapacity(capacity) {
  return Number.isInteger(capacity) && capacity >= 2 && capacity <= MAX_CAPACITY
}

function isEraseAfter(ms) {
  return Number.isInteger(ms) && ms >= MIN_ERASE_AFTER && ms <= MAX_ERASE_AFTER
}

function settingsView(record) {
  if (!record) return null
  const { capacity, at } = record
  const eraseAfter = Math.min(record.eraseAfter, ERASE_AFTER)
  return { owner: b4a.toString(record.key, 'hex'), capacity, eraseAfter, at }
}

function isSecureInvite(invite) {
  try {
    return BlindPairing.decodeInvite(z32.decode(invite)).sensitive
  } catch {
    return false
  }
}

function inviteTopic(invite) {
  try {
    const bytes = typeof invite === 'string' ? z32.decode(invite) : invite
    return b4a.toString(BlindPairing.decodeInvite(bytes).discoveryKey, 'hex')
  } catch {
    return null
  }
}

const Join = {
  preencode(state, m) {
    c.uint.preencode(state, VERSION)
    c.fixed32.preencode(state, m.writer)
    c.fixed32.preencode(state, m.key)
    c.fixed32.preencode(state, m.peer)
    c.buffer.preencode(state, m.proof)
    c.uint.preencode(state, m.holds ?? MAX_CAPACITY)
  },
  encode(state, m) {
    c.uint.encode(state, VERSION)
    c.fixed32.encode(state, m.writer)
    c.fixed32.encode(state, m.key)
    c.fixed32.encode(state, m.peer)
    c.buffer.encode(state, m.proof)
    c.uint.encode(state, m.holds ?? MAX_CAPACITY)
  },
  decode(state) {
    if (c.uint.decode(state) !== VERSION) throw new Error('Unknown join version')
    const writer = c.fixed32.decode(state)
    const key = c.fixed32.decode(state)
    const peer = c.fixed32.decode(state)
    const proof = c.buffer.decode(state)
    const holds = state.start < state.end ? c.uint.decode(state) : OLDER_CAPACITY
    return { writer, key, peer, proof, holds }
  }
}

const Welcome = {
  preencode(state, m) {
    c.uint.preencode(state, VERSION)
    c.fixed32.preencode(state, m.room)
    c.fixed32.preencode(state, m.peer)
  },
  encode(state, m) {
    c.uint.encode(state, VERSION)
    c.fixed32.encode(state, m.room)
    c.fixed32.encode(state, m.peer)
  },
  decode(state) {
    if (c.uint.decode(state) !== VERSION) throw new Error('Unknown welcome version')
    return { room: c.fixed32.decode(state), peer: c.fixed32.decode(state) }
  }
}

function encodeJoin(join) {
  return c.encode(Join, join)
}

function joinOf(userData) {
  return decodeOrNull(Join, userData)
}

function encodeWelcome(welcome) {
  return c.encode(Welcome, welcome)
}

function welcomeOf(data) {
  return decodeOrNull(Welcome, data)
}

function decodeOrNull(encoding, buffer) {
  if (!b4a.isBuffer(buffer)) return null
  try {
    const value = c.decode(encoding, buffer)
    return 'proof' in value && !value.proof?.byteLength ? null : value
  } catch {
    return null
  }
}

function blindKey(key) {
  return {
    encrypt: (plain) => Promise.resolve({ type: 1, value: crypto.randomBytes(plain.byteLength) }),
    decrypt: () => Promise.resolve({ value: key, rotated: false })
  }
}

const STATE = 'room.json'
const STATE_VERSION = 1
const HEX_32 = /^[0-9a-f]{64}$/
const HEX_64 = /^[0-9a-f]{128}$/

function stateText({ identity, key, keyPair, lobby, eraseAt, joined, verified }) {
  return JSON.stringify({
    v: STATE_VERSION,
    identity,
    key: hex(key),
    publicKey: hex(keyPair.publicKey),
    secretKey: hex(keyPair.secretKey),
    lobby: lobby ? hex(lobby) : null,
    eraseAt,
    joined,
    verified: [...verified]
  })
}

function stateOf(text) {
  let saved = null
  try {
    saved = JSON.parse(text)
  } catch {
    return null
  }
  if (!saved || saved.v !== STATE_VERSION) return null
  const { identity, key, publicKey, secretKey, lobby, eraseAt, joined, verified } = saved
  if (![identity, key, publicKey].every((value) => isHex(value, HEX_32))) return null
  if (!isHex(secretKey, HEX_64) || !(lobby === null || isHex(lobby, HEX_32))) return null
  if (!Number.isInteger(eraseAt) || !(joined === null || Number.isInteger(joined))) return null
  if (!Array.isArray(verified) || !verified.every((value) => isHex(value, HEX_32))) return null
  return {
    identity,
    key: b4a.from(key, 'hex'),
    keyPair: { publicKey: b4a.from(publicKey, 'hex'), secretKey: b4a.from(secretKey, 'hex') },
    lobby: lobby && b4a.from(lobby, 'hex'),
    eraseAt,
    joined,
    verified: new Set(verified)
  }
}

const SEALED_VERSION = 2
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

async function savedText(state, sealer = null) {
  const plain = stateText(state)
  const sealed = sealer ? await sealer.seal(plain) : null
  if (sealed === null) return plain
  const { identity, eraseAt } = state
  return JSON.stringify({ v: SEALED_VERSION, identity, eraseAt, sealed })
}

async function savedState(text, sealer = null) {
  const plain = stateOf(text)
  if (plain) return { identity: plain.identity, eraseAt: plain.eraseAt, state: plain }
  const sealed = sealedOf(text)
  if (!sealed) return null
  const { identity, eraseAt } = sealed
  const state = stateOf(sealer ? await sealer.open(sealed.sealed) : null)
  const same = state && state.identity === identity
  return { identity, eraseAt, state: same ? state : null }
}

function sealedOf(text) {
  let saved = null
  try {
    saved = JSON.parse(text)
  } catch {
    return null
  }
  if (!saved || saved.v !== SEALED_VERSION) return null
  const { identity, eraseAt, sealed } = saved
  if (!isHex(identity, HEX_32) || !Number.isInteger(eraseAt)) return null
  if (typeof sealed !== 'string' || !BASE64.test(sealed)) return null
  return { identity, eraseAt, sealed }
}

const SAFETY_ROUNDS = 1024
const SAFETY_GROUPS = 6

function safetyCode(a, b) {
  const [lo, hi] = [a, b].sort()
  let hash = crypto.hash(b4a.from(`capy/safety/v2\n${lo}\n${hi}`))
  for (let i = 1; i < SAFETY_ROUNDS; i++) hash = crypto.hash(hash)
  const groups = []
  for (let g = 0; g < SAFETY_GROUPS; g++) {
    let chunk = 0
    for (let i = 0; i < 5; i++) chunk = chunk * 256 + hash[g * 5 + i]
    groups.push(String(chunk % 100000).padStart(5, '0'))
  }
  return groups.join(' ')
}

function eraseAtOf(settings, seen = Date.now()) {
  return Math.min(settings.at, seen) + settings.eraseAfter
}

function obeysErase({ by, reason, owner, eraseAt, now = Date.now(), inCall = false }) {
  if (by === owner) return true
  if (reason === 'timer') return now >= eraseAt
  if (reason === 'ended') return !inCall
  return false
}

async function purgeStore(store) {
  const entries = []
  for await (const discoveryKey of store.list()) entries.push({ discoveryKey })
  const purged = await store.purge(entries, { force: true })
  await store.close()
  return purged.length
}

class RoomNet extends ReadyResource {
  constructor(dht, { relayThrough = null, keyPair = crypto.keyPair() } = {}) {
    super()
    this.dht = dht
    this.relayThrough = relayThrough
    this.keyPair = keyPair
    this.allowed = new Set()
    this.connections = new Set()
    this._sockets = new Map()
    this._dialing = new Map()
    this.server = dht.createServer(
      {
        firewall: (key) => !this.allowed.has(hex(key)),
        relayThrough: relayThrough ? () => relayThrough(false, this) : null
      },
      (socket) => this._add(hex(socket.remotePublicKey), socket)
    )
  }

  get publicKey() {
    return this.keyPair.publicKey
  }

  async _open() {
    await this.server.listen(this.keyPair)
  }

  allow(keys) {
    const mine = hex(this.publicKey)
    for (const buffer of keys) {
      const key = hex(buffer)
      if (key === mine || this.allowed.has(key)) continue
      this.allowed.add(key)
      if (mine < key) this._dial(key)
    }
  }

  _dial(key) {
    if (this.closing || this._sockets.has(key)) return
    const state = this._dialing.get(key) || { attempt: 0, timer: null, socket: null, relay: false }
    this._dialing.set(key, state)
    const relayThrough = this.relayThrough ? this.relayThrough(state.relay, this) : null
    const socket = this.dht.connect(b4a.from(key, 'hex'), { keyPair: this.keyPair, relayThrough })
    state.socket = socket
    socket.on('error', (err) => {
      if (!this.relayThrough || !FORCE_RELAY.has(err?.code)) return
      state.relay = true
      state.attempt = 0
    })
    socket.on('open', () => {
      state.attempt = 0
      this._add(key, socket)
    })
    socket.on('close', () => {
      if (state.socket !== socket || this.closing) return
      const wait = RETRY[Math.min(state.attempt++, RETRY.length - 1)]
      state.timer = setTimeout(() => this._dial(key), wait)
      state.timer.unref()
    })
  }

  _add(key, socket) {
    socket.on('error', noop)
    this._sockets.set(key, socket)
    this.connections.add(socket)
    socket.on('close', () => {
      this.connections.delete(socket)
      if (this._sockets.get(key) === socket) this._sockets.delete(key)
    })
    this.emit('connection', socket)
  }

  async _close() {
    for (const { timer } of this._dialing.values()) clearTimeout(timer)
    for (const { socket } of this._dialing.values()) socket.destroy()
    for (const socket of this.connections) socket.destroy()
    await this.server.close()
  }
}

function mayMirror(room) {
  return !room.secure
}

function maySync(room) {
  return !room.secure
}

function hex(buffer) {
  return b4a.toString(buffer, 'hex')
}

function isHex(value, pattern) {
  return typeof value === 'string' && pattern.test(value)
}

function noop() {}

function mayJoin(join, capacity) {
  return capacity <= OLDER_CAPACITY || join.holds >= capacity
}

module.exports = {
  MAX_CAPACITY,
  OLDER_CAPACITY,
  mayJoin,
  ERASE_AFTER,
  INVITE_FOR,
  REASONS,
  STATE,
  blindKey,
  stateText,
  stateOf,
  savedText,
  savedState,
  settingsOf,
  isSettings,
  settingsView,
  isSecureInvite,
  inviteTopic,
  encodeJoin,
  joinOf,
  encodeWelcome,
  welcomeOf,
  safetyCode,
  eraseAtOf,
  obeysErase,
  purgeStore,
  RoomNet,
  mayMirror,
  maySync
}
