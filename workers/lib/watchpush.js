const c = require('compact-encoding')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { wrap, unwrap } = require('./keybox')

// What a watch's push carries (stage C1: an Apple Watch on its own Wi-Fi or LTE, no
// iPhone near). A phone is woken by a push whose words it writes itself from its topic (push.js); a
// watch can't run the worker, so to show a message's text it opens the message from the push: the
// blind peer's proof of the message's block (blind-push puts the block in it when it fits), and in
// blind-push's `extra`, which the blind peer embeds in the payload it seals, the message's secret
// (shred.js) sealed to the watch. The wire format is in WATCH-PUSH.md at this package's root.
//
//   extra = uint version (1) | uint index | uint count (SLOTS) | count × box (80 bytes)
//   box   = keybox.wrap(secret, prekey): crypto_box_seal, an ephemeral X25519 key and 48 bytes
//
// Decisions, and why:
// - Sealed to the woken identity's own devices, not to one device: a room says which writer is
//   whose (its claims) but never what a device is (a platform is only in the person's own account,
//   which no other member reads), so no sender can tell a watch's prekey from a Mac's, and nothing
//   could say it but a new record every member would read. The copies go to the newest prekeys
//   (keybox.targets: still a writer, not removed or revoked, made within LIFETIME) of that identity's
//   devices in the room, the ones its key box gives the secret to anyway, SLOTS at most, the
//   newest first; the watch opens the one sealed to its own.
// - The same box a keys core holds (keybox.wrap: hypercore-crypto's `encrypt`, crypto_box_seal), so
//   the watch opens a push and, later, a keys core block with one code path. Without the prekey a
//   copy in a keys core names: the watch tries its own prekeys of the room on each box, which costs
//   it nothing (three boxes), and the blind peer never sees a prekey (it keeps the room's view and
//   the keys cores encrypted with the room's key, so today it knows none).
// - Always SLOTS boxes, the missing ones decoys (a real sealed box of random bytes to a key pair
//   made for it and dropped), in a random order: the blind peer, which builds the payload and so
//   reads `extra` as it is, learns neither how many devices the person has in the room nor which
//   box is whose, and the gateway, Firebase and Apple see a payload of the same size whoever it's
//   for. Someone with no prekey in the room (no device of theirs could open one) gets no push.
// - `index` is the message's block in the sender's writer, which the proof names by its discovery
//   key: when the block doesn't fit, blind-push leaves it out and proves the core's length alone,
//   and the index is how the watch finds the block later. Nothing else rides along: the record in
//   the block has the message's id, its signature and its box.
// - SLOTS is 3 (a computer, a phone and a watch): 243 bytes for an index under 253, 245 under
//   65,536. What fits beside the block was measured on real rooms (WATCH-PUSH.md, test/watch-push.js):
//   blind-push's budget is 1,466 sealed bytes, and the proof grows with the number of roots of the
//   writer's tree, so a 20-character message keeps its block for some lengths of the core and not
//   others. A person with more devices than SLOTS in a room may not have the watch's among the
//   newest.
// What it costs: one more push for each person woken, through blind-peering's notification limiter
// (10 at once, then one a second), which the phones' pushes share. So none goes until the app names
// the blind peers that forward a watch's pushes (blind.js setWatchPushKeys, a gateway of the watch's
// own, as the watch app is another bundle), and a phone's push is always asked first.
// Never for a secure room, the sender's own devices or someone online in the room (account.roomList._wake),
// and a muted room has no watch topic (account.roomList.getPushTopics). Pure but for the randomness.

const VERSION = 1
const SLOTS = 3 // boxes in every watch's push
const BOX = 32 + 48 // a secret in a sealed box (keybox.js SEALED)
const SECRET = 32
const MAX_BOXES = 16 // what a reader takes at most, so a later version with more still reads

const box = c.fixed(BOX)
const boxes = c.array(box)
const encoding = {
  preencode(state, m) {
    c.uint.preencode(state, VERSION)
    c.uint.preencode(state, m.index)
    boxes.preencode(state, m.boxes)
  },
  encode(state, m) {
    c.uint.encode(state, VERSION)
    c.uint.encode(state, m.index)
    boxes.encode(state, m.boxes)
  },
  decode(state) {
    if (c.uint.decode(state) !== VERSION) throw new Error('Not a watch push')
    return { index: c.uint.decode(state), boxes: boxes.decode(state) }
  }
}

// The extra for one person: `secret` sealed to the first SLOTS of `prekeys` (their X25519 public
// keys, the newest first) that take a box, with decoys up to SLOTS, shuffled. Null when none does
function extraOf(secret, prekeys, index) {
  if (!b4a.isBuffer(secret) || secret.byteLength !== SECRET) return null
  if (!Number.isSafeInteger(index) || index < 0) return null
  const real = []
  for (const prekey of prekeys) {
    if (real.length === SLOTS) break
    const sealed = wrap(secret, prekey) // null for a key no box can be sealed to (a modified app)
    if (sealed) real.push(sealed)
  }
  if (real.length === 0) return null
  const all = [...real]
  while (all.length < SLOTS) all.push(decoy())
  return c.encode(encoding, { index, boxes: shuffled(all) })
}

// The extras of a message's watch pushes, identity (hex) -> extra, from the prekeys it goes to
// (keybox.targets, which lists the newest first): each identity's own, SLOTS at most
function extrasFor({ secret, targets, index }) {
  const byIdentity = new Map()
  for (const target of targets) {
    const identity = b4a.toString(target.key, 'hex')
    if (!byIdentity.has(identity)) byIdentity.set(identity, [])
    byIdentity.get(identity).push(target.prekey)
  }
  const extras = new Map()
  for (const [identity, prekeys] of byIdentity) {
    const extra = extraOf(secret, prekeys, index)
    if (extra) extras.set(identity, extra)
  }
  return extras
}

// What a watch reads of an extra: { index, boxes }, or null for anything that isn't one
function openExtra(buffer) {
  if (!b4a.isBuffer(buffer)) return null
  let extra = null
  try {
    extra = c.decode(encoding, buffer)
  } catch {
    return null
  }
  return extra.boxes.length > MAX_BOXES ? null : extra
}

// The secret one of `pairs` (a device's prekeys in the room, { publicKey, secretKey }) opens, or
// null: what the watch does with each push
function secretIn(extra, pairs) {
  for (const sealed of extra.boxes) {
    for (const pair of pairs) {
      const secret = unwrap(sealed, pair) // 32 bytes from an 80-byte box, or null
      if (secret) return secret
    }
  }
  return null
}

// A box like any other, sealed to a key pair made for it alone and dropped: it opens for nobody
function decoy() {
  return crypto.encrypt(crypto.randomBytes(SECRET), crypto.encryptionKeyPair().publicKey)
}

// The list in a random order (Fisher-Yates)
function shuffled(list) {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) {
    const j = below(i + 1)
    const swap = out[i]
    out[i] = out[j]
    out[j] = swap
  }
  return out
}

// A random integer under n (n small: the bias of 32 random bits over n is under 2^-29)
function below(n) {
  const bytes = crypto.randomBytes(4)
  return ((bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) >>> 0) % n
}

module.exports = { extraOf, extrasFor, openExtra, secretIn, VERSION, SLOTS, BOX }
