// Waking a closed phone, the way Holepunch
// does it: blind-push. After a message, or a call that starts, the device that wrote it asks the
// room's blind peer (blind-peering's sendNotification) to send a push for its newest block; the
// blind peer, which already keeps that block, makes an encrypted Hypercore proof of it
// (blind-push's createNotification) and hands it to the push gateway (blind-push-gateway), which
// sends it to the topic it names through Firebase, and Firebase to Apple. Apple can't read it,
// Firebase can't, the gateway can't: the proof is sealed with the key below, and the phone writes
// the notification's words itself from the topic alone.
//
// The topic is never the room's id nor its swarm topic: blind-push names the topic after the
// discovery key of the key it seals with, and that key is derived here from the room's encryption
// key, which only members hold (the blind peers keep the room without it), and from the identity
// to wake. So a topic is one person's in one room, for one kind ('message' or 'ring'):
// - who to wake is decided here, by the sender, from the room's members as its view says (not
//   who left, nor who is kept out), minus whoever is online in the room now and minus its own
//   identity, so your own phone isn't woken by what you wrote on your computer;
// - the phone subscribes only to its own identity's topics, and only for the rooms it may be
//   woken by (its app leaves muted rooms out), so a mute is a topic that goes away;
// - the blind peer learns the sealing key (it seals with it), which opens nothing else.
// A secure room never pushes (Account checks it before it asks). Each message is one push, and so
// one more on the phone's icon, whatever it is (a text, a photo, a file, a voice or video message, a
// big file: Room#addMessage writes them all and says 'posted' once). A topic is woken at most once
// per GAP of its kind: for a message only a 1 s floor, so two written in the same second, or one
// said twice, don't double up, and a call that starts again at once rings once. No timer: nothing
// is held for later. Pure but for `send`.
//
// A third kind, 'watch' (watchpush.js): a message's push for an Apple Watch with no
// iPhone near, which carries the message's secret sealed to the person's own devices in blind-push's
// `extra`, so the watch can show the text. Its topic is its own, so only a watch subscribes to it
// (the watch app is another bundle, which a gateway of its own sends to), and it is woken as a
// message is: the same people, the same 1 s floor, MAX_WAKE at most, but for the message's own
// block (`index`) and only for whoever has an `extra`. crypto.namespace derives each namespace from
// its place in the list alone, so 'message' and 'ring' keep the keys and topics phones subscribe to
// (test/push.js pins them byte for byte)
const b4a = require('b4a')
const crypto = require('hypercore-crypto')

const KINDS = ['message', 'ring', 'watch']
const NS = Object.fromEntries(
  crypto.namespace('capy/push', KINDS.length).map((ns, i) => [KINDS[i], ns])
)
// At most one push per topic in this long. A message: 1 s, a floor, never a fold (30 s
// made a burst one push, so its last messages, a voice message after a text among them, woke
// nobody and the icon counted fewer than came). A call that starts again at once rings once. A
// watch: a message's floor, so it shows what a phone counts
const GAP = { message: 1000, ring: 10000, watch: 1000 }
const KEEP = Math.max(...Object.values(GAP))
// People woken by one message or call at most (a call seats 64, seats.js)
const MAX_WAKE = 64
const IDENTITY = /^[0-9a-f]{64}$/

// The key a push for `identity` (hex) in a room is sealed with, blind-push's `roomKey`
function pushKey(secret, identity, kind) {
  if (!NS[kind]) throw new Error('kind must be message, ring or watch')
  if (!b4a.isBuffer(secret) || secret.byteLength !== 32) throw new Error('secret must be 32 bytes')
  if (!IDENTITY.test(identity)) throw new Error('identity must be an identity key')
  return crypto.hash([NS[kind], secret, b4a.from(identity, 'hex')])
}

// The topic a push for that key goes to, as blind-push-gateway names it: the hex of its
// discovery key
function topicOf(key) {
  return b4a.toString(crypto.discoveryKey(key), 'hex')
}

// What a phone of `identity` subscribes to in a room, { message, ring }, and a watch, { watch }
function topicsFor(secret, identity) {
  return Object.fromEntries(KINDS.map((kind) => [kind, topicOf(pushKey(secret, identity, kind))]))
}

// The identities to wake (hex): the members (hex) but who is gone (left or kept out), online, or
// the sender, each once, MAX_WAKE at most
function whoToWake({ members, gone = new Set(), online = new Set(), me = null }) {
  const out = []
  for (const key of members) {
    if (out.length === MAX_WAKE) break
    if (key === me || gone.has(key) || online.has(key) || out.includes(key)) continue
    if (IDENTITY.test(key)) out.push(key)
  }
  return out
}

class Pusher {
  // send(core, { roomKey, roomDiscoveryKey, index, target }, kind) asks a blind peer for the push
  // (Mirror#notify), with `extra` too for a watch's; now() the time
  constructor({ send, now = Date.now }) {
    this.send = send
    this.now = now
    this.sent = new Map() // topic (hex) -> when it was last woken
  }

  // Wakes `who` (identity keys, hex) with a push of `kind` for the newest block of `core` (the
  // sender's writer in the room, which the blind peer keeps), sealed with keys from `secret` (the
  // room's encryption key). `target` picks the blind peers as the room's Autobase does. A watch's
  // is for the message's own block, `index`, and goes only to the people `extras` (identity ->
  // the `extra` its push carries, watchpush.js) has one for. Returns how many pushes it asked for
  wake(kind, { secret, core, target = null, who, index = null, extras = null }) {
    if (!NS[kind] || !b4a.isBuffer(secret) || core.length === 0) return 0
    const watch = kind === 'watch'
    if (watch && (extras === null || !isIndex(index, core.length))) return 0
    const block = watch ? index : core.length - 1
    const now = this.now()
    for (const [topic, at] of this.sent) if (now - at >= KEEP) this.sent.delete(topic)
    let asked = 0
    for (const identity of who) {
      const extra = watch ? extras.get(identity) : null
      if (watch && !extra) continue
      const key = pushKey(secret, identity, kind)
      const discoveryKey = crypto.discoveryKey(key)
      const topic = b4a.toString(discoveryKey, 'hex')
      const last = this.sent.get(topic)
      if (last !== undefined && now - last < GAP[kind]) continue
      this.sent.set(topic, now)
      asked++
      const opts = { roomKey: key, roomDiscoveryKey: discoveryKey, index: block, target }
      if (watch) opts.extra = extra
      this.send(core, opts, kind)
    }
    return asked
  }
}

// A block of a core of this length
function isIndex(index, length) {
  return Number.isSafeInteger(index) && index >= 0 && index < length
}

module.exports = { Pusher, pushKey, topicOf, topicsFor, whoToWake, KINDS, GAP, MAX_WAKE }
