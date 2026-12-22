const IdentityKey = require('keet-identity-key')
const ballots = require('@ciranda/ballots')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')

const WORDS = 24
const wordlist = require('./wordlist.json')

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
    const key = b4a.from(id.identityPublicKey)
    const pairingSecret = b4a.from(id.getEncryptionKey(b4a.from(PAIRING)))
    id.clear()
    return new Identity(key, device, proof, pairingSecret)
  }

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

  get lineage() {
    return this._proof
  }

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

const PAIRING = 'capy/devices'

async function identityOf(words) {
  checkWords(words)
  const id = await IdentityKey.from({ mnemonic: words.join(' ') })
  const hex = b4a.toString(id.identityPublicKey, 'hex')
  id.clear()
  return hex
}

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

function verifyDevice(proof, identity, device) {
  if (!b4a.isBuffer(proof) || !isKey(identity) || !isKey(device)) return null
  try {
    return IdentityKey.verify(proof, null, { expectedIdentity: identity, expectedDevice: device })
  } catch {
    return null
  }
}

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

// wrong word order still passes: catching it needs the BIP-39 checksum and another library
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

function verify(proof, data, revoked = null) {
  if (!b4a.isBuffer(proof) || data === null || data === undefined) return null
  let info = null
  try {
    info = IdentityKey.verify(proof, b4a.from(data))
  } catch {
    return null
  }
  if (info === null) return null
  if (revoked && revoked.some((bare) => sameLineage(proof, data, bare))) return null
  return b4a.toString(info.identityPublicKey, 'hex')
}

// the kind and the room are signed so a signature can't move to another kind or room
const signable = {
  message: (roomKey, id, text, extras = null) =>
    extras === null
      ? `capy/message\n${roomKey}\n${id}\n${text}`
      : `capy/message+\n${roomKey}\n${id}\n${JSON.stringify(extras)}\n${text}`,
  sealed: (roomKey, id, info, box) =>
    `capy/sealed\n${roomKey}\n${id}\n${JSON.stringify(info)}\n${hex(box)}`,
  deletion: (roomKey, { id, at }) => `capy/delete\n${roomKey}\n${id}\n${at}`,
  edit: (roomKey, { id, n, at, wrapped, box }) =>
    `capy/edit\n${roomKey}\n${id}\n${n}\n${at}\n${wrapped}\n${hex(crypto.hash(box))}`,
  hidePreview: (roomKey, { id, at }) => `capy/hide-preview\n${roomKey}\n${id}\n${at}`,
  profile: ({ name, look, status, at, photo = null }) =>
    photo
      ? `capy/profile-photo\n${name}\n${look}\n${status}\n${at}\n${hex(crypto.hash(photo))}`
      : `capy/profile\n${name}\n${look}\n${status}\n${at}`,
  // its own proof, so an app that doesn't know these fields still takes the profile
  profileExtra: ({ at, status, clears }) => `capy/profile-extra\n${at}\n${clears}\n${status}`,
  receipt: (roomKey, { until, at }) => `capy/receipt\n${roomKey}\n${until}\n${at}`,
  delivered: (roomKey, { until }) => `capy/delivered\n${roomKey}\n${until}`,
  status: ({ status, until, at }) => `capy/status\n${status}\n${until}\n${at}`,
  pin: (roomKey, { id, pinned, at }) => `capy/pin\n${roomKey}\n${id}\n${pinned}\n${at}`,
  owner: (roomKey, { at }) => `capy/owner\n${roomKey}\n${at}`,
  segment: (roomKey, { callId, startMs, endMs, lang, text }) =>
    `capy/segment\n${roomKey}\n${callId}\n${startMs}\n${endMs}\n${lang}\n${text}`,
  segmentEdit: (roomKey, e) =>
    `capy/segment-edit\n${roomKey}\n${e.callId}\n${hex(e.speaker)}\n${e.startMs}\n${e.at}\n${e.text}`,
  speakerName: (roomKey, s) =>
    `capy/speaker-name\n${roomKey}\n${s.callId}\n${hex(s.speaker)}\n${s.voice}\n${s.at}\n${s.name}`,
  glossaryTerm: (roomKey, g) => `capy/glossary-term\n${roomKey}\n${g.at}\n${g.deleted}\n${g.term}`,
  segmentVoice: (roomKey, { callId, startMs, voice, name, text }) =>
    `capy/segment-voice\n${roomKey}\n${callId}\n${startMs}\n${voice}\n${name ?? ''}\n${text}`,
  slide: (roomKey, { callId, startMs, page, text, picture }) =>
    `capy/slide\n${roomKey}\n${callId}\n${startMs}\n${page}\n${picture ? hex(crypto.hash(picture)) : ''}\n${text}`,
  talk: (roomKey, { callId, startMs, intervals }) =>
    `capy/talk\n${roomKey}\n${callId}\n${startMs}\n${JSON.stringify(intervals)}`,
  attendance: (roomKey, { callId, joinedMs, leftMs }) =>
    `capy/attendance\n${roomKey}\n${callId}\n${joinedMs}\n${leftMs}`,
  minutes: (roomKey, { callId, at, model, minutes }) =>
    `capy/minutes\n${roomKey}\n${callId}\n${at}\n${model}\n${JSON.stringify(minutes)}`,
  canvas: (roomKey, { boardId, id, at, deleted, data }) =>
    `capy/canvas\n${roomKey}\n${boardId}\n${id}\n${at}\n${deleted}\n${JSON.stringify(data)}`,
  canvasLock: (roomKey, { boardId, locked, at }) =>
    `capy/canvas-lock\n${roomKey}\n${boardId}\n${locked}\n${at}`,
  note: (roomKey, n) =>
    `capy/note\n${roomKey}\n${n.callId}\n${n.id}\n${n.at}\n${n.base}\n${n.deleted}\n${n.kind}\n${n.done}\n${n.owner}\n${n.task}\n${n.pos}\n${n.text}`,
  poll: (roomKey, p) =>
    `capy/poll\n${roomKey}\n${p.callId}\n${p.id}\n${p.kind}\n${p.at}\n${p.momentMs}\n${p.anon}\n${p.starter}\n${p.ref}\n${JSON.stringify([p.options, p.tally, p.votes])}\n${p.question}`,
  meeting: (roomKey, { id, at, data }) =>
    `capy/meeting\n${roomKey}\n${id}\n${at}\n${JSON.stringify(data)}`,
  occurrence: (roomKey, { meetingId, occurrence, at, data }) =>
    `capy/occurrence\n${roomKey}\n${meetingId}\n${occurrence}\n${at}\n${JSON.stringify(data)}`,
  rsvp: (roomKey, { meetingId, occurrence, answer, at }) =>
    `capy/rsvp\n${roomKey}\n${meetingId}\n${occurrence}\n${answer}\n${at}`,
  checkin: (roomKey, { meetingId, occurrence, at, yesterday, today, blockers }) =>
    `capy/checkin\n${roomKey}\n${meetingId}\n${occurrence}\n${at}\n${JSON.stringify([yesterday, today, blockers])}`,
  callMeeting: (roomKey, { callId, meetingId, occurrence, at }) =>
    `capy/call-meeting\n${roomKey}\n${callId}\n${meetingId}\n${occurrence}\n${at}`,
  callAgenda: (roomKey, { callId, at, data }) =>
    `capy/call-agenda\n${roomKey}\n${callId}\n${at}\n${JSON.stringify(data)}`,
  task: (roomKey, t) =>
    `capy/task\n${roomKey}\n${t.id}\n${t.at}\n${t.done}\n${t.deleted}\n${t.title}\n${t.owner}\n${t.due}\n${t.dueAt}\n${t.callId}\n${t.meetingId}` +
    (t.momentMs ? `\n${t.momentMs}` : ''),
  taskAssigned: (roomKey, t) => `capy/task-assigned\n${roomKey}\n${t.id}\n${t.at}\n${t.owner}`,
  decision: (roomKey, d) =>
    `capy/decision\n${roomKey}\n${d.callId}\n${d.id}\n${d.momentMs}\n${d.at}\n${d.deleted}\n${d.text}`,
  decisionReview: (roomKey, r) =>
    `capy/decision-review\n${roomKey}\n${r.callId}\n${r.id}\n${r.due}\n${r.verdict}\n${r.replacedBy}\n${r.at}`,
  dissent: (roomKey, d) => `capy/dissent\n${roomKey}\n${d.callId}\n${d.id}\n${d.at}\n${d.reason}`,
  recap: (roomKey, { callId, at, data }) =>
    `capy/recap\n${roomKey}\n${callId}\n${at}\n${JSON.stringify(data)}`,
  board: (roomKey, b) =>
    `capy/board\n${roomKey}\n${b.id}\n${b.template}\n${b.from}\n${b.count}\n${b.at}\n${b.deleted}\n${b.name}`,
  callComment: (roomKey, c) =>
    `capy/call-comment\n${roomKey}\n${c.callId}\n${c.id}\n${c.momentMs}\n${c.voice}\n${c.deleted}\n${c.text}`,
  callQuestion: (roomKey, q) =>
    `capy/call-question\n${roomKey}\n${q.callId}\n${q.id}\n${q.momentMs}\n${q.anon}\n${q.text}`,
  questionMark: (roomKey, m) =>
    `capy/question-mark\n${roomKey}\n${m.callId}\n${m.id}\n${m.answered}\n${m.answeredMs}\n${m.hidden}\n${m.pinned}\n${m.at}`,
  questionVote: (roomKey, v) =>
    `capy/question-vote\n${roomKey}\n${v.callId}\n${v.id}\n${v.up}\n${v.at}`,
  settings: (roomKey, { capacity, eraseOnEnd, eraseAfter, at, peer }) =>
    `capy/settings\n${roomKey}\n${capacity}\n${eraseOnEnd}\n${eraseAfter}\n${at}\n${hex(peer)}`,
  member: (topic, { writer, peer }) => `capy/member\n${topic}\n${hex(writer)}\n${hex(peer)}`,
  erase: (roomKey, { reason, at }) => `capy/erase\n${roomKey}\n${reason}\n${at}`,
  reaction: (roomKey, { id, emoji, on, at }) =>
    `capy/reaction\n${roomKey}\n${id}\n${emoji}\n${on}\n${at}`,
  join: (topic, { writer }) => `capy/join\n${topic}\n${hex(writer)}`,
  contact: (
    accountKey,
    { key, verified, blocked, name, at, saved, ignored, nickname, note, reach, mutual }
  ) =>
    `capy/contact\n${accountKey}\n${hex(key)}\n${verified}\n${blocked}\n${name}\n${at}` +
    // records from before these fields sign without them
    (saved || ignored || nickname || note || reach || mutual
      ? `\n${!!saved}\n${!!ignored}\n${JSON.stringify([nickname || '', note || ''])}`
      : '') +
    (reach ? `\n${hex(reach)}` : '') +
    (mutual ? '\nmutual' : ''),
  contactOffer: (accountKey, o) =>
    `capy/contact-offer\n${accountKey}\n${o.id}\n${hex(o.key)}\n${o.kind}\n${o.state}\n${o.at}\n${o.invite}\n${JSON.stringify([o.name, o.person, o.text || ''])}\n${o.reach ? hex(o.reach) : ''}`,
  contactAdd: (accountKey, a) =>
    `capy/contact-add\n${accountKey}\n${hex(a.key)}\n${a.room}\n${a.kind}\n${a.state}\n${a.at}\n${a.invite}\n${JSON.stringify(a.text || '')}`,
  contactHello: (handshakeHash, publicKey) =>
    `capy/contact-hello\n${hex(handshakeHash)}\n${hex(publicKey)}`,
  ban: (roomKey, { target, banned, writers, at }) =>
    `capy/ban\n${roomKey}\n${hex(target)}\n${banned}\n${(writers || []).map(hex).join(',')}\n${at}`,
  device: ({ key, name, platform, origin, at }) =>
    `capy/device\n${hex(key)}\n${name}\n${platform}\n${origin}\n${at}`,
  pairing: (inviteId, { key, box, account, name, platform, at }) =>
    `capy/pairing\n${hex(inviteId)}\n${hex(key)}\n${hex(box)}\n${account ? hex(account) : ''}\n${name}\n${platform}\n${at}`,
  claim: (roomKey, { key, device, since }) =>
    `capy/claim\n${roomKey}\n${hex(key)}\n${hex(device)}\n${since}`,
  removal: (baseKey, { device, at }) => `capy/removal\n${baseKey}\n${hex(device)}\n${at}`,
  deviceKey: (accountKey, { writer, lineage, words, by, at }) =>
    `capy/device-key\n${accountKey}\n${hex(writer)}\n${lineage ? hex(lineage) : ''}\n${words}\n${by ? hex(by) : ''}\n${at}`,
  revocation: (baseKey, { device, lineage, at }) =>
    `capy/revoke\n${baseKey}\n${hex(device)}\n${hex(lineage)}\n${at}`,
  pinReset: (accountKey, { device, nonce, at }) =>
    `capy/pin-reset\n${accountKey}\n${hex(device)}\n${hex(nonce)}\n${at}`,
  pinApproval: (accountKey, { device, nonce, at }) =>
    `capy/pin-approve\n${accountKey}\n${hex(device)}\n${hex(nonce)}\n${at}`,
  wordsOffer: (accountKey, { nonce, to, from, hash }) =>
    `capy/words-offer\n${accountKey}\n${hex(nonce)}\n${hex(to)}\n${hex(from)}\n${hex(hash)}`,
  wordsReady: (accountKey, { nonce, writer, hash }) =>
    `capy/words-ready\n${accountKey}\n${hex(nonce)}\n${hex(writer)}\n${hex(hash)}`,
  deviceName: (accountKey, { device, at, name }) =>
    `capy/device-name\n${accountKey}\n${hex(device)}\n${at}\n${name}`,
  prekey: (roomKey, { writer, prekey, core, at }) =>
    `capy/prekey\n${roomKey}\n${hex(writer)}\n${hex(prekey)}\n${hex(core)}\n${at}`,
  role: (roomKey, { target, role, at }) => `capy/role\n${roomKey}\n${hex(target)}\n${role}\n${at}`,
  mute: (roomKey, { target, muted, at }) =>
    `capy/mute\n${roomKey}\n${hex(target)}\n${muted}\n${at}`,
  departure: (roomKey, { at }) => `capy/leave\n${roomKey}\n${at}`,
  purge: (roomKey, { target, upTo, at }) =>
    `capy/purge\n${roomKey}\n${hex(target)}\n${upTo}\n${at}`,
  report: (roomKey, { id, at, box, copies }) =>
    `capy/report\n${roomKey}\n${id}\n${at}\n${hex(crypto.hash(box))}\n${hex(crypto.hash(copies))}`,
  askToJoin: (roomKey, { on, at }) => `capy/ask-to-join\n${roomKey}\n${on}\n${at}`,
  recordingRule: (roomKey, { who, at }) => `capy/recording-rule\n${roomKey}\n${who}\n${at}`,
  rename: (roomKey, { at, name }) => `capy/rename\n${roomKey}\n${at}\n${name}`,
  roomPhoto: (roomKey, { at, photo }) =>
    `capy/room-photo\n${roomKey}\n${at}\n${photo ? hex(crypto.hash(photo)) : ''}`,
  roomFile: (roomKey, f) =>
    `capy/room-file\n${roomKey}\n${f.id}\n${f.op}\n${f.parent}\n${hex(f.drive)}\n${f.path}\n${f.seq}\n${f.size}\n${f.hash}\n${f.type}\n${f.seal}\n${f.at}\n${f.name}`,
  vote: (roomKey, vote) =>
    ballots.signable(
      { ...vote, choices: vote.choices || [] },
      { domain: 'capy/vote', scope: roomKey, extra: [vote.at], voter: false }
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
