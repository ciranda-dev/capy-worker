const ReadyResource = require('ready-resource')
const b4a = require('b4a')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const z32 = require('z32')
const BlindPairing = require('blind-pairing')

// Secure rooms, after tombstone's rule: the ciphertext may stay, the key dies.
// - A secure room holds 2 to 16 people (identities; 2 to 8 before 1.0.15), counted in `apply`
//   so every peer agrees, and checked by the owner's device before it hands out the keys. Only
//   the owner lets people in, one device each.
// - Its encryption key is made here. It lasts until the room is erased, restarts included: the
//   key, the room's network key pair and the rest it needs to open again are in one file in its
//   directory (room.json, mode 0600, written whole, sealed with the system's keychain where
//   there is one:), and what Autobase keeps of the key on disk is noise (blindKey). Its
//   message keys are in a file next to it. The directory is marked to be skipped by the
//   system's backup (Time Machine on a Mac).
// - It has its own Corestore, in its own directory, so nothing else shares its storage and
//   nothing of it is anywhere else: erasing it purges every core (Hypercore's purge) and
//   removes the directory, files and all.
// - It never announces a topic. Joining pairs on a throwaway key the invite is for (its
//   blind-pairing topic dies with the invite); then the members connect by key (RoomNet), each
//   with a key pair made for this room, behind a firewall that lets in only the members' keys.
// - It keeps nothing but its chat: no files, recordings, transcripts, minutes or notes.
// It's erased when its call ends; if its call never happens, a day after it was made (at the
// next start, if Capy was closed then); by its owner at any time; and here by a log out.
// A quit or a restart keeps it. What a modified app keeps, or a camera pointed at the screen,
// nothing can take back: see SECURITY.md.

// Up to 16, the call an app before 1.0.15 already held in an open room, which a call
// with only live media carries smoothly now (presence.js, the window's stage pages its tiles); a
// secure room is a sensitive talk among a few, erased with its call, which needs everyone in it.
// An app before 1.0.15 takes 8 at most: its apply skips a settings record of more, which would
// leave it a room with no members, so the owner's device lets into such a room only an app that
// says it holds the room's capacity (`holds`, at the end of its join), and refuses any other
// (REFUSED: "The room refused this invite", which an older app can say), telling its own window
// why ('secure-older'). A room of 8 or fewer is as before, for every app
const MAX_CAPACITY = 16
const OLDER_CAPACITY = 8
// A secure room is erased when its call ends, with no choice; one whose call never
// happens lasts a day from its start, a fixed safety, not a setting
const ERASE_AFTER = 24 * 60 * 60 * 1000
// What `apply` takes of a settings record's eraseAfter, as a 1.0.7 did (it offered from a minute
// to a week), so every peer agrees on which record a room has. This app reads at most a day
const MIN_ERASE_AFTER = 60 * 1000
const MAX_ERASE_AFTER = 7 * 24 * 60 * 60 * 1000
const INVITE_FOR = 60 * 60 * 1000 // ms an invite works, at most
const REASONS = ['owner', 'ended', 'timer']
const VERSION = 1
const RETRY = [1000, 2000, 5000] // ms between attempts to reach a member, then the last again
// A dial that failed with one of these can't hole-punch: the next one goes through a blind relay
// (relays.js), as Hyperswarm retries its own connections
const FORCE_RELAY = new Set([
  'HOLEPUNCH_ABORTED',
  'HOLEPUNCH_DOUBLE_RANDOMIZED_NATS',
  'REMOTE_NOT_HOLEPUNCHABLE',
  'CANNOT_HOLEPUNCH'
])

// A secure room's settings from the view's create dialog: { capacity }, 2 people when not
// said. The signed record keeps the shape a 1.0.7 reads: eraseOnEnd always true, eraseAfter a day
function settingsOf({ capacity = 2 } = {}) {
  if (!isCapacity(capacity)) throw new Error(`capacity must be 2 to ${MAX_CAPACITY} people`)
  return { capacity, eraseOnEnd: true, eraseAfter: ERASE_AFTER }
}

// The same rules for a record in `apply`, where nothing throws: a broken one is skipped
function isSettings({ capacity, eraseAfter, peer }) {
  return isCapacity(capacity) && isEraseAfter(eraseAfter) && peer.byteLength === 32
}

function isCapacity(capacity) {
  return Number.isInteger(capacity) && capacity >= 2 && capacity <= MAX_CAPACITY
}

function isEraseAfter(ms) {
  return Number.isInteger(ms) && ms >= MIN_ERASE_AFTER && ms <= MAX_ERASE_AFTER
}

// What the account and the view are told of a settings record. Its eraseOnEnd isn't read (the
// room is erased when its call ends, whatever a 1.0.7 wrote there), and its eraseAfter at most a
// day: erasing early only destroys, so a room a modified app gave longer goes sooner here
function settingsView(record) {
  if (!record) return null
  const { capacity, at } = record
  const eraseAfter = Math.min(record.eraseAfter, ERASE_AFTER)
  return { owner: b4a.toString(record.key, 'hex'), capacity, eraseAfter, at }
}

// A secure room's invite says so with blind-pairing's `sensitive` flag
function isSecureInvite(invite) {
  try {
    return BlindPairing.decodeInvite(z32.decode(invite)).sensitive
  } catch {
    return false // not an invite blind-pairing reads: the join fails on its own
  }
}

// What an invite names: the topic it pairs on, blind-pairing's discovery key (hex), the
// same for every copy of it. An open room's is its key's; a secure room's, its lobby's. From
// the z32 a person pastes or the bytes a room keeps; null for what blind-pairing doesn't read
function inviteTopic(invite) {
  try {
    const bytes = typeof invite === 'string' ? z32.decode(invite) : invite
    return b4a.toString(BlindPairing.decodeInvite(bytes).discoveryKey, 'hex')
  } catch {
    return null
  }
}

// What someone joining a secure room sends the owner's device in the pairing's user data:
// their writer, their identity, the key of their side of the room's network, and their
// identity's signature over those and the invite's topic; since 1.0.15, then, the capacity its
// app's apply takes (`holds`), which an app before neither writes nor reads (a join from one
// holds OLDER_CAPACITY). What the owner's device sends
// back with the keys, signed with the invite's key pair (blind-pairing's additional data):
// the room's key, since the invite was for a throwaway one, and the owner's network key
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
    c.uint.encode(state, m.holds ?? MAX_CAPACITY) // an app before reads up to the proof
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

// The join request in a pairing's user data, or null for anything else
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

// What Autobase keeps on disk of a secure room's key (its blindEncryption): noise, so the key
// is in one file only, the room's own (room.json). When the room opens again Autobase asks for
// it back, and gets the key it was given (Autobase 7's boot reads `{ value, rotated }`)
function blindKey(key) {
  return {
    encrypt: (plain) => Promise.resolve({ type: 1, value: crypto.randomBytes(plain.byteLength) }),
    decrypt: () => Promise.resolve({ value: key, rotated: false })
  }
}

// What a secure room needs to open again after a restart, in its own directory: whose it is
// (identity), its key, its network's key pair, the throwaway key the owner's invite is for
// (lobby, or null), when it's erased, when this device joined (or null: it made it) and whose
// safety codes this device checked (hex). Written whole, readable only by this user
// (shred.WholeFile), and gone with the directory when the room is erased
const STATE = 'room.json'
const STATE_VERSION = 1
const HEX_32 = /^[0-9a-f]{64}$/ // 32 bytes as hex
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

// The state a room.json holds, or null for anything else (none, cut short, another version)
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

// Room.json sealed with the system's keychain (seal.js): the state above, sealed whole,
// beside the two things a start needs before it can open it, whose room it is and when it's
// erased, so a room of someone else's or one whose time ran out goes without the keychain. Where
// nothing seals (no keychain, Linux's 'basic_text', main not answering) it's written plain, as
// before. A plain one (a 1.0.7's) still opens, and is sealed on its next write
const SEALED_VERSION = 2
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

// The file's text: sealed when sealer can (sealer.seal(text) → base64 or null), plain otherwise
async function savedText(state, sealer = null) {
  const plain = stateText(state)
  const sealed = sealer ? await sealer.seal(plain) : null
  if (sealed === null) return plain
  const { identity, eraseAt } = state
  return JSON.stringify({ v: SEALED_VERSION, identity, eraseAt, sealed })
}

// What a room.json says, plain or sealed (sealer.open(base64) → text or null): { identity,
// eraseAt, state }, with state null when it's sealed and can't be opened here (the keychain was
// reset, it's another user's, there's none now), or null for anything else. A sealed one opens
// only to a whole state of the same room's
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

// A code two people compare before they trust each other: the same on both sides,
// from both identity keys, and different for any other pair. The Pear docs have no such
// pattern; it follows Signal's safety numbers. 30 digits in six groups of five, each from 5
// bytes of the hash (about 100 bits), and the hash is iterated, so making an identity whose
// code matches someone else's is out of reach even for an attacker with a lot of computers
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

// When a secure room is erased by its timer: its start (the owner's clock, or when this device
// first saw it, whichever is earlier) and the time it was given
function eraseAtOf(settings, seen = Date.now()) {
  return Math.min(settings.at, seen) + settings.eraseAfter
}

// Whether an erase someone in the room asked for is obeyed here: the owner's always; a
// member's only when it can be checked on this side — the time is up on this device's
// clock, or the call ended and this device isn't in one. Erasing early can only destroy,
// never reveal, so the rules lean towards it
function obeysErase({ by, reason, owner, eraseAt, now = Date.now(), inCall = false }) {
  if (by === owner) return true
  if (reason === 'timer') return now >= eraseAt
  if (reason === 'ended') return !inCall
  return false
}

// Purges every core of a store (Hypercore's purge, through Corestore's: their open sessions
// closed first), then closes it. Resolves with how many it purged
async function purgeStore(store) {
  const entries = []
  for await (const discoveryKey of store.list()) entries.push({ discoveryKey })
  const purged = await store.purge(entries, { force: true })
  await store.close()
  return purged.length
}

// A secure room's own network, by key and never by topic: a HyperDHT server under a key pair
// made for this room alone, whose firewall lets in only the keys allowed (the members'), and
// a connection to each of them, the side with the smaller key dialling. It looks like a
// swarm to the room's presence and replication: `connections` and 'connection' (socket).
// One more DHT server for each secure room, on the app's DHT node: a deviation from the docs'
// one Hyperswarm per app, so the room's peers are unlinkable to the app's other rooms and no
// topic lookup finds them. relayThrough is the app swarm's (force, swarm) => relay key | null:
// members that can't hole-punch to each other meet through a blind relay, which reads nothing.
// keyPair: the one the room had before a restart (its state), so its members reach it by the
// same key; a new room's is made here
class RoomNet extends ReadyResource {
  constructor(dht, { relayThrough = null, keyPair = crypto.keyPair() } = {}) {
    super()
    this.dht = dht
    this.relayThrough = relayThrough
    this.keyPair = keyPair
    this.allowed = new Set() // keys (hex) let in
    this.connections = new Set()
    this._sockets = new Map() // key (hex) -> its open socket
    this._dialing = new Map() // key (hex) -> { attempt, timer, socket }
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

  // Lets these keys in (buffers), and reaches the ones this side dials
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
      state.relay = true // from now on through a relay, right away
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

// Blind peers keep a copy of a room for when its members are offline: never a secure
// room's, which would then sit on a third machine
function mayMirror(room) {
  return !room.secure
}

// Your other devices get your rooms through the account (multi-device): never a secure one,
// which is never on the account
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

// Whether a join may come into a room of this capacity: any into a room of 8 or fewer,
// and into a bigger one only from an app whose apply takes that many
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
