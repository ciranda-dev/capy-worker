const IdentityKey = require('keet-identity-key')
const ballots = require('./ballots') // @ciranda/ballots, copied as it is
const crypto = require('hypercore-crypto')
const b4a = require('b4a')

const WORDS = 24
// The BIP-39 English list keet-identity-key generates from, copied here: the docs add only
// keet-identity-key, and it doesn't check words, it turns any of them into an identity
const wordlist = require('./wordlist.json')

// A Keet identity, as in the docs' "Add Keet identity to a chat app": 24 words derive the
// identity key; each run of the worker gets a fresh device key that the identity attests,
// and the device signs what this person writes (messages, profiles, receipts, presence).
// pairingSecret is what this identity's devices find and let each other in with
// (workers/lib/devices.js): only the words give it.
// 1.0.12: a device without the words, linked from the device that keeps them. That one
// attests the linked device's own key with the words (keet-identity-key's documented static
// bootstrap, bootstrapFor below) when the person accepts it, and the linked device keeps its key
// and that proof in a file of its own (devicefile.js) instead of the words: it signs with them on
// every start, as the README's attestDevice/attestData chain allows, and the proof's epoch is its
// lineage, which a removal revokes (lineage.js). words: whether this device keeps the 24 words
class Identity {
  constructor(identityKey, deviceKeyPair, deviceProof, pairingSecret, { words = true } = {}) {
    this.key = identityKey
    this.hex = b4a.toString(identityKey, 'hex')
    this.tag = this.hex.slice(0, 4)
    this.pairingSecret = pairingSecret
    this.words = words
    this._device = deviceKeyPair
    this._proof = deviceProof
  }

  static async from(words) {
    checkWords(words)
    const id = await IdentityKey.from({ mnemonic: words.join(' ') })
    const device = crypto.keyPair()
    const proof = await id.bootstrap(device.publicKey)
    const key = b4a.from(id.identityPublicKey) // a copy: clear() wipes the key chain
    // A symmetric key from the key chain (SLIP-21, as keet-identity-key derives its own),
    // taken before clear()
    const pairingSecret = b4a.from(id.getEncryptionKey(b4a.from(PAIRING)))
    id.clear() // only the device key and the pairing secret stay in memory
    return new Identity(key, device, proof, pairingSecret)
  }

  // A linked device, from what its device file keeps (devicefile.js): its identity, its
  // own key pair, the proof the words device made for that key, and the pairing secret. One whose
  // proof doesn't attest its key for its identity is no identity at all
  static fromDevice({ identity, publicKey, secretKey, proof, pairingSecret }) {
    const info = verifyDevice(proof, identity, publicKey)
    if (!info) throw new Error('This device’s key doesn’t open its account')
    if (!b4a.isBuffer(secretKey) || secretKey.byteLength !== 64) throw new Error('No device key')
    if (!b4a.isBuffer(pairingSecret) || pairingSecret.byteLength !== 32) {
      throw new Error('No pairing secret')
    }
    return new Identity(b4a.from(identity), { publicKey, secretKey }, proof, pairingSecret, {
      words: false
    })
  }

  sign(data) {
    return IdentityKey.attestData(b4a.from(data), this._device, this._proof)
  }

  // The proof of this device's key alone (no data): the lineage a removal of this device names
  get lineage() {
    return this._proof
  }

  // What a linked device keeps in its device file (devicefile.js); a words device keeps the words
  saved() {
    return {
      identity: this.key,
      publicKey: this._device.publicKey,
      secretKey: this._device.secretKey,
      proof: this._proof,
      pairingSecret: this.pairingSecret
    }
  }
}

const PAIRING = 'capy/devices' // the pairing secret's SLIP-21 label

// The identity key 24 words give (hex), without keeping anything of them: a PIN reset checks the
// words against the account this way
async function identityOf(words) {
  checkWords(words)
  const id = await IdentityKey.from({ mnemonic: words.join(' ') })
  const hex = b4a.toString(id.identityPublicKey, 'hex')
  id.clear()
  return hex
}

// A new lineage for a device without the words: the root's attestation of `deviceKey`,
// made from the words with keet-identity-key's static bootstrap. Its epoch is the second it was
// made in, and two proofs of the same second are one lineage (lineage.js): one that would share
// the lineage of any of `avoid` (this words device's run, which a removal never revokes, and the
// devices the account has already: removing one must never take another) waits for the next
// second
async function bootstrapFor(words, deviceKey, avoid = [], { tries = 4 } = {}) {
  checkWords(words)
  const others = [].concat(avoid || []).filter(Boolean)
  for (let i = 0; i < tries; i++) {
    const proof = await IdentityKey.bootstrap({ mnemonic: words.join(' ') }, deviceKey)
    if (!others.some((one) => sameLineage(proof, null, one))) return proof
    await new Promise((resolve) => setTimeout(resolve, 1005 - (Date.now() % 1000)))
  }
  throw new Error('Could not make a key for that device')
}

// The proof of a device's key alone, for `identity` and `device` (buffers): its info, or null
function verifyDevice(proof, identity, device) {
  if (!b4a.isBuffer(proof) || !isKey(identity) || !isKey(device)) return null
  try {
    return IdentityKey.verify(proof, null, { expectedIdentity: identity, expectedDevice: device })
  } catch {
    return null
  }
}

// Whether `proof` (over `data`, null for a device's proof alone) comes from the lineage of the
// device proof `bare`: each one's epoch is no older than the other's, by the receipts
// IdentityKey.verify returns ("Verification will fail if proof is not valid given against a
// previous receipt"), so they are the same root bootstrap's. Nothing but the README's calls
function sameLineage(proof, data, bare) {
  try {
    const root = IdentityKey.verify(bare, null)
    if (!root) return false
    const attested = data === null || data === undefined ? null : b4a.from(data)
    const opts = { receipt: root.receipt, expectedIdentity: root.identityPublicKey }
    const signed = IdentityKey.verify(proof, attested, opts)
    if (!signed) return false
    return IdentityKey.verify(bare, null, { receipt: signed.receipt }) !== null
  } catch {
    return false
  }
}

function isKey(key) {
  return b4a.isBuffer(key) && key.byteLength === 32
}

function generateWords() {
  return IdentityKey.generateMnemonic().split(' ')
}

// Says what is wrong, so the restore screen can tell the person. Words in the wrong order
// still pass: catching that needs the BIP-39 checksum, which needs a library the docs don't use
function checkWords(words) {
  if (!Array.isArray(words) || words.length !== WORDS) {
    throw new Error(`Type all ${WORDS} words`)
  }
  const unknown = []
  words.forEach((word, i) => {
    if (typeof word !== 'string' || !wordlist.includes(word)) unknown.push(i + 1)
  })
  if (unknown.length > 0) throw new Error(`Not a recovery word: #${unknown.join(', #')}`)
}

// The identity key that signed `data`, as hex, or null when the proof doesn't hold. revoked
// the device proofs of the lineages the base revoked for that identity (lineage.js);
// a proof from one of them proves nobody
function verify(proof, data, revoked = null) {
  if (!b4a.isBuffer(proof) || data === null || data === undefined) return null
  let info = null
  try {
    info = IdentityKey.verify(proof, b4a.from(data))
  } catch {
    return null // a proof that doesn't even decode
  }
  if (info === null) return null
  if (revoked && revoked.some((bare) => sameLineage(proof, data, bare))) return null
  return b4a.toString(info.identityPublicKey, 'hex')
}

// What gets signed for each kind of record: the kind is part of it, so a signature can't be
// moved to another kind, and every record but a profile names its room, so it can't be
// copied into another. A profile is the same in every room, so it names none
const signable = {
  // A message that replies, mentions or is a sticker signs those too, under a kind of its
  // own, as JSON on one line (JSON has no line breaks of its own) before the text
  message: (roomKey, id, text, extras = null) =>
    extras === null
      ? `capy/message\n${roomKey}\n${id}\n${text}`
      : `capy/message+\n${roomKey}\n${id}\n${JSON.stringify(extras)}\n${text}`,
  // A sealed message signs its box and everything it says in the clear, its info as
  // written (a reply, mentions or a sticker of 9.1 included), as JSON on one line before the box
  sealed: (roomKey, id, info, box) =>
    `capy/sealed\n${roomKey}\n${id}\n${JSON.stringify(info)}\n${hex(box)}`,
  deletion: (roomKey, { id, at }) => `capy/delete\n${roomKey}\n${id}\n${at}`,
  // A message edited by its author: its number, when, where its secret's copies are (
  // -1 for none) and the hash of what it says now, sealed, so none of it can be swapped
  edit: (roomKey, { id, n, at, wrapped, box }) =>
    `capy/edit\n${roomKey}\n${id}\n${n}\n${at}\n${wrapped}\n${hex(crypto.hash(box))}`,
  // A message's link preview removed for everyone, by whoever may delete the message
  hidePreview: (roomKey, { id, at }) => `capy/hide-preview\n${roomKey}\n${id}\n${at}`,
  // A profile with a photo signs the photo's hash, under its own kind: without one it
  // signs what it always did, so profiles from before still check out
  profile: ({ name, look, status, at, photo = null }) =>
    photo
      ? `capy/profile-photo\n${name}\n${look}\n${status}\n${at}\n${hex(crypto.hash(photo))}`
      : `capy/profile\n${name}\n${look}\n${status}\n${at}`,
  receipt: (roomKey, { until, at }) => `capy/receipt\n${roomKey}\n${until}\n${at}`,
  // "this device has your messages up to here", forward only. It signs the room and the
  // message and nothing else: no time, so a record can't say when
  delivered: (roomKey, { until }) => `capy/delivered\n${roomKey}\n${until}`,
  // The status this identity picked. It lives in the account, not in a room, so it
  // names no room
  status: ({ status, until, at }) => `capy/status\n${status}\n${until}\n${at}`,
  pin: (roomKey, { id, pinned, at }) => `capy/pin\n${roomKey}\n${id}\n${pinned}\n${at}`,
  owner: (roomKey, { at }) => `capy/owner\n${roomKey}\n${at}`,
  segment: (roomKey, { callId, startMs, endMs, lang, text }) =>
    `capy/segment\n${roomKey}\n${callId}\n${startMs}\n${endMs}\n${lang}\n${text}`,
  // The intervals as JSON on one line (numbers only), last, so nothing can be cut off them
  talk: (roomKey, { callId, startMs, intervals }) =>
    `capy/talk\n${roomKey}\n${callId}\n${startMs}\n${JSON.stringify(intervals)}`,
  attendance: (roomKey, { callId, joinedMs, leftMs }) =>
    `capy/attendance\n${roomKey}\n${callId}\n${joinedMs}\n${leftMs}`,
  minutes: (roomKey, { callId, at, model, minutes }) =>
    `capy/minutes\n${roomKey}\n${callId}\n${at}\n${model}\n${JSON.stringify(minutes)}`,
  canvas: (roomKey, { boardId, id, at, deleted, data }) =>
    `capy/canvas\n${roomKey}\n${boardId}\n${id}\n${at}\n${deleted}\n${JSON.stringify(data)}`,
  // A board locked or unlocked
  canvasLock: (roomKey, { boardId, locked, at }) =>
    `capy/canvas-lock\n${roomKey}\n${boardId}\n${locked}\n${at}`,
  // A block of a call's shared notes; its text goes last, and is one line anyway
  // (rules.noteBlockOf), so nothing can be cut off the fields before it
  note: (roomKey, n) =>
    `capy/note\n${roomKey}\n${n.callId}\n${n.id}\n${n.at}\n${n.base}\n${n.deleted}\n${n.kind}\n${n.done}\n${n.owner}\n${n.task}\n${n.pos}\n${n.text}`,
  // A poll's result. The question goes last (one line); the options, tally and votes are
  // JSON on one line, so nothing can be cut off the fields before them
  poll: (roomKey, p) =>
    `capy/poll\n${roomKey}\n${p.callId}\n${p.id}\n${p.kind}\n${p.at}\n${p.momentMs}\n${p.anon}\n${p.starter}\n${p.ref}\n${JSON.stringify([p.options, p.tally, p.votes])}\n${p.question}`,
  // Scheduled meetings
  meeting: (roomKey, { id, at, data }) =>
    `capy/meeting\n${roomKey}\n${id}\n${at}\n${JSON.stringify(data)}`,
  occurrence: (roomKey, { meetingId, occurrence, at, data }) =>
    `capy/occurrence\n${roomKey}\n${meetingId}\n${occurrence}\n${at}\n${JSON.stringify(data)}`,
  rsvp: (roomKey, { meetingId, occurrence, answer, at }) =>
    `capy/rsvp\n${roomKey}\n${meetingId}\n${occurrence}\n${answer}\n${at}`,
  // The three answers as JSON on one line, last: they hold line breaks
  checkin: (roomKey, { meetingId, occurrence, at, yesterday, today, blockers }) =>
    `capy/checkin\n${roomKey}\n${meetingId}\n${occurrence}\n${at}\n${JSON.stringify([yesterday, today, blockers])}`,
  callMeeting: (roomKey, { callId, meetingId, occurrence, at }) =>
    `capy/call-meeting\n${roomKey}\n${callId}\n${meetingId}\n${occurrence}\n${at}`,
  callAgenda: (roomKey, { callId, at, data }) =>
    `capy/call-agenda\n${roomKey}\n${callId}\n${at}\n${JSON.stringify(data)}`,
  // A task marked in a call adds its moment last (a number, 1 or more: a record without
  // one reads 0 or nothing, whichever the decoder gives), so tasks from before sign as they did
  task: (roomKey, t) =>
    `capy/task\n${roomKey}\n${t.id}\n${t.at}\n${t.done}\n${t.deleted}\n${t.title}\n${t.owner}\n${t.due}\n${t.dueAt}\n${t.callId}\n${t.meetingId}` +
    (t.momentMs ? `\n${t.momentMs}` : ''),
  // The text goes last, so nothing can be cut off it
  decision: (roomKey, d) =>
    `capy/decision\n${roomKey}\n${d.callId}\n${d.id}\n${d.momentMs}\n${d.at}\n${d.deleted}\n${d.text}`,
  // The facts of a call's end as JSON on one line, last
  recap: (roomKey, { callId, at, data }) =>
    `capy/recap\n${roomKey}\n${callId}\n${at}\n${JSON.stringify(data)}`,
  // A board in the room's library; its name goes last
  board: (roomKey, b) =>
    `capy/board\n${roomKey}\n${b.id}\n${b.template}\n${b.from}\n${b.count}\n${b.at}\n${b.deleted}\n${b.name}`,
  // Secure rooms. A joiner signs before it knows the room's key, so a member record
  // names the room by its invite's topic (keys as hex)
  settings: (roomKey, { capacity, eraseOnEnd, eraseAfter, at, peer }) =>
    `capy/settings\n${roomKey}\n${capacity}\n${eraseOnEnd}\n${eraseAfter}\n${at}\n${hex(peer)}`,
  member: (topic, { writer, peer }) => `capy/member\n${topic}\n${hex(writer)}\n${hex(peer)}`,
  erase: (roomKey, { reason, at }) => `capy/erase\n${roomKey}\n${reason}\n${at}`,
  // A reaction to a message; an emoji has no line breaks (actions.isEmoji)
  reaction: (roomKey, { id, emoji, on, at }) =>
    `capy/reaction\n${roomKey}\n${id}\n${emoji}\n${on}\n${at}`,
  // Identity and trust. A join names the invite's topic, like a secure room's member; a
  // contact names the account it's kept in; a ban names its room, and every writer it removes
  join: (topic, { writer }) => `capy/join\n${topic}\n${hex(writer)}`,
  contact: (accountKey, { key, verified, blocked, name, at }) =>
    `capy/contact\n${accountKey}\n${hex(key)}\n${verified}\n${blocked}\n${name}\n${at}`,
  ban: (roomKey, { target, banned, writers, at }) =>
    `capy/ban\n${roomKey}\n${hex(target)}\n${banned}\n${(writers || []).map(hex).join(',')}\n${at}`,
  // A device of the account (it isn't tied to one account: it's the same person's in any),
  // a device asking to come in, over the invite it answers and the key the answer is sealed to,
  // which writer of a room is which device, and a device removed from a base
  device: ({ key, name, platform, origin, at }) =>
    `capy/device\n${hex(key)}\n${name}\n${platform}\n${origin}\n${at}`,
  pairing: (inviteId, { key, box, account, name, platform, at }) =>
    `capy/pairing\n${hex(inviteId)}\n${hex(key)}\n${hex(box)}\n${account ? hex(account) : ''}\n${name}\n${platform}\n${at}`,
  claim: (roomKey, { key, device, since }) =>
    `capy/claim\n${roomKey}\n${hex(key)}\n${hex(device)}\n${since}`,
  removal: (baseKey, { device, at }) => `capy/removal\n${baseKey}\n${hex(device)}\n${at}`,
  // What a device of the account is (the lineage the words device made for it, or
  // that it keeps the words), a device's lineage revoked in a base as it's removed, and a PIN
  // reset one device asks for and another approves
  deviceKey: (accountKey, { writer, lineage, words, by, at }) =>
    `capy/device-key\n${accountKey}\n${hex(writer)}\n${lineage ? hex(lineage) : ''}\n${words}\n${by ? hex(by) : ''}\n${at}`,
  revocation: (baseKey, { device, lineage, at }) =>
    `capy/revoke\n${baseKey}\n${hex(device)}\n${hex(lineage)}\n${at}`,
  pinReset: (accountKey, { device, nonce, at }) =>
    `capy/pin-reset\n${accountKey}\n${hex(device)}\n${hex(nonce)}\n${at}`,
  pinApproval: (accountKey, { device, nonce, at }) =>
    `capy/pin-approve\n${accountKey}\n${hex(device)}\n${hex(nonce)}\n${at}`,
  // The name the person gave a device of the account; it goes last, and is one line anyway
  // (checks.record.deviceName)
  deviceName: (accountKey, { device, at, name }) =>
    `capy/device-name\n${accountKey}\n${hex(device)}\n${at}\n${name}`,
  // A device's prekey in a room, with the writer that publishes it and its keys core
  prekey: (roomKey, { writer, prekey, core, at }) =>
    `capy/prekey\n${roomKey}\n${hex(writer)}\n${hex(prekey)}\n${hex(core)}\n${at}`,
  // A role in a room, for an identity; a role is one word, so nothing in it can be re-cut
  role: (roomKey, { target, role, at }) => `capy/role\n${roomKey}\n${hex(target)}\n${role}\n${at}`,
  // A mute in a room, for an identity, and someone leaving a room
  mute: (roomKey, { target, muted, at }) =>
    `capy/mute\n${roomKey}\n${hex(target)}\n${muted}\n${at}`,
  departure: (roomKey, { at }) => `capy/leave\n${roomKey}\n${at}`,
  // Every message of someone muted in a room deleted, up to the mute's `at`
  purge: (roomKey, { target, upTo, at }) =>
    `capy/purge\n${roomKey}\n${hex(target)}\n${upTo}\n${at}`,
  // A report to the room's owner and admins, by the hashes of what it says
  // (sealed) and of the copies of its secret, so neither can be swapped under the signature
  report: (roomKey, { id, at, box, copies }) =>
    `capy/report\n${roomKey}\n${id}\n${at}\n${hex(crypto.hash(box))}\n${hex(crypto.hash(copies))}`,
  // Ask to join turned on or off for the room's calls
  askToJoin: (roomKey, { on, at }) => `capy/ask-to-join\n${roomKey}\n${on}\n${at}`,
  // Who may record the room's calls
  recordingRule: (roomKey, { who, at }) => `capy/recording-rule\n${roomKey}\n${who}\n${at}`,
  // A room renamed; its name goes last, and is one line anyway (checks.record.rename)
  rename: (roomKey, { at, name }) => `capy/rename\n${roomKey}\n${at}\n${name}`,
  // A room's picture, by its hash as a profile's photo; taken off, it signs none
  roomPhoto: (roomKey, { at, photo }) =>
    `capy/room-photo\n${roomKey}\n${at}\n${photo ? hex(crypto.hash(photo)) : ''}`,
  // A change to the room's Files; the name goes last, and is one line anyway
  // (roomfiles.isName), as is every field before it
  roomFile: (roomKey, f) =>
    `capy/room-file\n${roomKey}\n${f.id}\n${f.op}\n${f.parent}\n${hex(f.drive)}\n${f.path}\n${f.seq}\n${f.size}\n${f.hash}\n${f.type}\n${f.seal}\n${f.at}\n${f.name}`,
  // (votes.js): a vote names its room and its ballot (a poll's message, a proposal), so it
  // can't be moved to another; its choices are numbers, last. A ballot closed and a proposal's
  // pick (the votes they count as JSON on one line, last), a proposal (its data likewise), and a
  // call's minutes approved by their digest
  // (ballots.signable: the same lines, the package's, so what is signed is what it says)
  vote: (roomKey, vote) =>
    ballots.signable(
      { ...vote, choices: vote.choices || [] },
      { domain: 'capy/vote', scope: roomKey, extra: [vote.at] }
    ),
  ballotClose: (roomKey, close) =>
    ballots.signableClose(close, {
      domain: 'capy/ballot-close',
      scope: roomKey,
      extra: [close.at]
    }),
  proposal: (roomKey, { id, at, data }) =>
    `capy/proposal\n${roomKey}\n${id}\n${at}\n${JSON.stringify(data)}`,
  pick: (roomKey, { id, slot, at, counted }) =>
    `capy/pick\n${roomKey}\n${id}\n${slot}\n${at}\n${JSON.stringify(counted)}`,
  approval: (roomKey, { callId, digest, at }) =>
    `capy/approve-minutes\n${roomKey}\n${callId}\n${hex(digest)}\n${at}`
}

function hex(buffer) {
  return b4a.toString(buffer, 'hex')
}

module.exports = {
  Identity,
  WORDS,
  wordlist,
  generateWords,
  checkWords,
  identityOf,
  bootstrapFor,
  verifyDevice,
  sameLineage,
  verify,
  signable
}
