const { readRow } = require('./rows')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const ballots = require('./ballots') // @ciranda/ballots, copied as it is (test/ballots.js)
const { signable } = require('./identity')
const { signedIn } = require('./lineage')
const { meetingOf, isMeetingId, isCallId, isDate, isTime } = require('./rules')
const { may, roleIn } = require('./roles')
const { MAX_AT } = require('./tasks')
const limits = require('./limits')
const { TEXT, COUNT, BYTES, fits } = limits

// A room's polls, find a time and approving a call's minutes, as Capy wires them into a
// room's apply. What a ballot is and what its records add up to is ballots.js's (a copy of
// @ciranda/ballots); this says which records carry it, who may vote, close, pick or approve at
// that place in the room's log, and what the window is sent.
//
// Votes are open and named, never secret: everyone in the room, now and later, reads who voted for
// what, and a signed vote proves how its voter voted. One vote per member identity, not per
// person: a member can bring other identities in with the invite, and identities made in advance,
// before a poll, aren't stopped.
//
// No clock decides anything. A record's `at` is its signer's clock, set to anything they like, so
// it is shown and never compared. A voter's newest vote is the one with the highest `n`, their own
// count inside the signature. A close is a record signed by whoever may close, which lists exactly
// the votes it counts (each voter's identity and `n`): every device counts those, whatever order
// the records arrive in, from the moment the close applies, with no wait for the room's indexers.
// A poll's close time is only a reminder to whoever may close it.

const BALLOT = /^(poll|time)\/(\d{15}-[0-9a-f]{8})$/
const VOTER = /^[0-9a-f]{64}$/
const POLL = 'poll/'
const TIME = 'time/'
const SCALE = 3 // a proposal's answers: 0 no, 1 if needed, 2 yes
const ANSWERS = ['no', 'if-needed', 'yes']
const BOUNDS = { maxVersions: COUNT.votesPerBallot, maxVoters: COUNT.ballotVoters }
const POLL_LIMITS = {
  ...BOUNDS,
  minOptions: COUNT.roomPollOptionsMin,
  maxOptions: COUNT.roomPollOptionsMax
}
const TIME_LIMITS = {
  ...BOUNDS,
  minOptions: COUNT.proposalSlotsMin,
  maxOptions: COUNT.proposalSlotsMax,
  maxLevels: SCALE
}
const MAX_CHOICES = Math.max(COUNT.roomPollOptionsMax, COUNT.proposalSlotsMax)
// Counters apply keeps: the moment each member identity was first counted (MEMBER), the moment
// each ballot landed (SINCE: who may vote on it), the moment counter itself (EPOCH), how many people
// voted on each ballot (VOTERS), and the versions of a call's minutes each person approved
const EPOCH = 'ballots/epoch'
const MEMBER = 'ballots/member/'
const SINCE = 'ballots/since/'
const VOTERS = 'ballots/voters/'
const APPROVED = 'approvals/'

function isAt(at) {
  return Number.isSafeInteger(at) && at >= 0 && at <= MAX_AT
}

function isKey(key) {
  return b4a.isBuffer(key) && key.byteLength === 32
}

function isProof(proof) {
  return b4a.isBuffer(proof) && proof.byteLength > 0 && proof.byteLength <= BYTES.proof
}

function isBallotId(ballot) {
  return typeof ballot === 'string' && BALLOT.test(ballot)
}

// A close's list: [[identity as hex, n], ...] by identity, as ballots.isCut reads one
function isCounted(counted) {
  return ballots.isCut(BOUNDS, counted) && counted.every(([voter]) => VOTER.test(voter))
}

// What each record is, as a peer wrote it: its shape and sizes, before its signature
const shape = {
  vote: ({ ballot, choices, n, at, key, proof }) =>
    isBallotId(ballot) &&
    Array.isArray(choices) &&
    choices.length <= MAX_CHOICES &&
    Number.isSafeInteger(n) &&
    n >= 1 &&
    n <= COUNT.votesPerBallot &&
    isAt(at) &&
    isKey(key) &&
    isProof(proof),
  close: ({ ballot, counted, at, key, proof }) =>
    isBallotId(ballot) && isCounted(counted) && isAt(at) && isKey(key) && isProof(proof),
  proposal: ({ id, data, at, key, proof }) =>
    isMeetingId(id) && passes(proposalOf, data) && isAt(at) && isKey(key) && isProof(proof),
  pick: ({ id, slot, counted, at, key, proof }) =>
    isMeetingId(id) &&
    Number.isSafeInteger(slot) &&
    slot >= 0 &&
    slot < COUNT.proposalSlotsMax &&
    isCounted(counted) &&
    isAt(at) &&
    isKey(key) &&
    isProof(proof),
  approval: ({ callId, digest, at, key, proof }) =>
    isCallId(callId) && isKey(digest) && isAt(at) && isKey(key) && isProof(proof)
}

function passes(check, value) {
  try {
    check(value)
    return true
  } catch {
    return false
  }
}

// A room's poll ------------------------------------------------------------------------------------

// What a poll's message says in the clear (info.poll, signed with the message): how many options,
// one answer or several, and the close time it reminds whoever may close it of (0: none). The
// question and options are in the message's box, so a delete shreds them as any text. Null for
// anything else
function pollInfoOf(poll) {
  if (poll === null || typeof poll !== 'object' || Array.isArray(poll)) return null
  const { options, multiple, closesAt, ...rest } = poll
  if (Object.keys(rest).length > 0 || typeof multiple !== 'boolean' || !isAt(closesAt)) return null
  return ballots.define({ options }, POLL_LIMITS) ? poll : null
}

function pollBallot(poll) {
  const mode = poll.multiple ? 'multiple' : 'single'
  return ballots.define({ options: poll.options, mode }, POLL_LIMITS)
}

// A poll from the window: { question, options, multiple, closesAt }, as it is sealed and signed.
// Throws a sentence the window shows
function newPollOf({ question, options, multiple = false, closesAt = 0 } = {}, now = Date.now()) {
  if (!fits(question, TEXT.roomPollQuestion)) {
    throw new Error(
      `The question must be one line of up to ${TEXT.roomPollQuestion.max} characters`
    )
  }
  const min = COUNT.roomPollOptionsMin
  const max = COUNT.roomPollOptionsMax
  if (!Array.isArray(options) || options.length < min || options.length > max) {
    throw new Error(`A poll has ${min} to ${max} options`)
  }
  if (!options.every((option) => fits(option, TEXT.roomPollOption))) {
    throw new Error(`Each option must be one line of up to ${TEXT.roomPollOption.max} characters`)
  }
  const trimmed = options.map((option) => option.trim())
  if (new Set(trimmed.map((option) => option.toLowerCase())).size !== trimmed.length) {
    throw new Error('Each option must be different')
  }
  if (typeof multiple !== 'boolean') throw new Error('multiple must be true or false')
  if (closesAt !== 0 && (!isAt(closesAt) || closesAt <= now)) {
    throw new Error('The close time must be in the future')
  }
  return { question: question.trim(), options: trimmed, multiple, closesAt }
}

// What a poll's box holds: its question and options (`poll`), and a text that says what it is for
// an app before 1.0.21, which reads only the text and shows it as a message
function pollBox({ question, options }) {
  const lines = options.map((option, i) => `${i + 1}. ${option}`)
  const text = `📊 ${question}\n${lines.join('\n')}\n(A poll: vote in Capy 1.0.21 or later)`
  return { text, poll: { question, options } }
}

// A poll as this app reads its message: info.poll and the box agree, or null
function pollOf(content, info) {
  const clear = pollInfoOf(info.poll)
  const poll = content.poll
  if (clear === null || poll === null || typeof poll !== 'object') return null
  const { question, options } = poll
  if (!fits(question, TEXT.roomPollQuestion) || !Array.isArray(options)) return null
  if (options.length !== clear.options) return null
  if (!options.every((option) => fits(option, TEXT.roomPollOption))) return null
  return { question, options: [...options], multiple: clear.multiple, closesAt: clear.closesAt }
}

// Whether a message may be a poll's: sealed, with no files, recording, sticker, mentions or thread
// (a poll is a message of its own), and info.poll as pollInfoOf reads it
function isPollMessage(data) {
  const info = data.info
  if (pollInfoOf(info.poll) === null || !data.box) return false
  const others = ['files', 'clip', 'media', 'big', 'sticker', 'mentions', 'thread', 'also']
  return others.every((field) => info[field] === undefined)
}

// Find a time --------------------------------------------------------------------------------------

// A proposal: a meeting's fields (title, description, tz, minutes, repeat, agenda, template) and
// its slots, 2 to 8 [{ date, time }] in its time zone, each one a meeting rules.meetingOf takes
// and none twice. Throws a sentence
function proposalOf(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('a proposal must be an object')
  }
  if (JSON.stringify(data).length > BYTES.meeting) {
    throw new Error(`a proposal must be up to ${BYTES.meeting} characters as JSON`)
  }
  const { slots, date, time, cancelled, ...fields } = data
  if (date !== undefined || time !== undefined || cancelled !== undefined) {
    throw new Error('a proposal has slots, not a date and a time')
  }
  const min = COUNT.proposalSlotsMin
  const max = COUNT.proposalSlotsMax
  if (!Array.isArray(slots) || slots.length < min || slots.length > max) {
    throw new Error(`Propose ${min} to ${max} times`)
  }
  const seen = new Set()
  let meeting = null
  for (const slot of slots) {
    const ok = slot !== null && typeof slot === 'object' && Object.keys(slot).length === 2
    if (!ok || !isDate(slot.date) || !isTime(slot.time)) {
      throw new Error('each time must be a date and a time')
    }
    if (seen.has(slot.date + ' ' + slot.time)) throw new Error('Each time can be proposed once')
    seen.add(slot.date + ' ' + slot.time)
    meeting = meetingOf({ ...fields, date: slot.date, time: slot.time })
  }
  const { date: d, time: t, cancelled: c, ...base } = meeting
  return { ...base, slots: slots.map((slot) => ({ date: slot.date, time: slot.time })) }
}

// The meeting a proposal's slot makes, as rules.meetingOf reads one
function meetingFor(proposal, slot) {
  const { slots, ...fields } = proposalOf(proposal)
  return meetingOf({ ...fields, ...slots[slot] })
}

function timeBallot(proposal) {
  const options = proposalOf(proposal).slots.length
  return ballots.define({ options, mode: 'scale', levels: SCALE }, TIME_LIMITS)
}

// Approving the minutes ----------------------------------------------------------------------------

// The digest of a call's shared minutes record: its call, who wrote it, the model and the text, so
// an approval names those words and no others
function minutesDigest({ callId, key, model, minutes }) {
  const text = `capy/minutes-digest\n${callId}\n${hex(key)}\n${model}\n${JSON.stringify(minutes)}`
  return crypto.hash(b4a.from(text))
}

// Who may take part --------------------------------------------------------------------------------

// The identities (hex -> buffer) the room admitted: its owner, and whoever a writer names (a
// device's claim, or its signed join)
async function admittedIn(view) {
  const keys = new Map()
  const owner = await view.findOne('@capy/owners', {})
  if (owner) keys.set(hex(owner.key), owner.key)
  for await (const claim of view.find('@capy/claims', {})) {
    keys.set(hex(claim.identity), claim.identity)
  }
  for await (const writer of view.find('@capy/writers', {})) {
    if (writer.identity) keys.set(hex(writer.identity), writer.identity)
  }
  return keys
}

// Whether an identity (a buffer) may take part at this place in the log: admitted, and not muted,
// kept out or gone. Muting someone also deletes what they wrote: their votes stop counting.
// admitted: admittedIn's answer, when the caller asks for many
async function eligibleIn(view, key, admitted = null) {
  const mute = await view.get('@capy/mutes', { target: key })
  if (mute && mute.muted) return false
  const ban = await view.get('@capy/bans', { target: key })
  if (ban && ban.banned) return false
  const gone = await view.get('@capy/departures', { key })
  if (gone && !gone.back) return false
  return (admitted || (await admittedIn(view))).has(hex(key))
}

// Whether a record was written by a device of the identity it names (the writer's claim or signed
// join, or the room's first writer for its owner), as a message is its writer's: nobody else's
// device carries your vote. host.baseKey: the room's first writer
async function writtenBy(view, from, key, host) {
  const device =
    (await readRow(view, '@capy/claims', { key: from })) ||
    (await view.get('@capy/writers', { key: from }))
  if (device?.identity) return b4a.equals(device.identity, key)
  const owner = await view.findOne('@capy/owners', {})
  return !!owner && b4a.equals(from, host.baseKey) && b4a.equals(owner.key, key)
}

// A ballot landed (a poll's message, a proposal): the identities the room admitted so far are
// counted as members before it, and it takes the next moment. Only they vote on it: an identity
// that came in after the ballot was posted has a later moment, or none yet
async function landed(view, ballot) {
  const epoch = (await counted(view, EPOCH)) + 1
  for (const [id] of await admittedIn(view)) {
    if ((await counted(view, MEMBER + id)) === 0) await setCount(view, MEMBER + id, epoch)
  }
  await setCount(view, SINCE + ballot, epoch)
  await setCount(view, EPOCH, epoch)
}

// Whether an identity (hex) may vote on a ballot: a member before it was posted, and still one
async function votesOn(view, ballot, id, admitted = null) {
  const member = await counted(view, MEMBER + id)
  if (member === 0 || member > (await counted(view, SINCE + ballot))) return false
  return await eligibleIn(view, b4a.from(id, 'hex'), admitted)
}

// Apply --------------------------------------------------------------------------------------------

// A ballot as the view has it: { ballot (ballots.define's), owner: who may close it besides the
// room's owner and admins (a poll's author, a proposal's organizer, as hex) }, or null when it isn't
// in the view, is gone (a deleted poll) or isn't a ballot. host.authorOf(message): the identity
// (hex) that signed a message, or null
async function ballotIn(view, ballot, host) {
  const [, kind, id] = BALLOT.exec(ballot)
  if (kind === 'poll') {
    const message = await view.get('@capy/messages', { id })
    if (!message || message.deleted || pollInfoOf(message.info.poll) === null) return null
    return { ballot: pollBallot(message.info.poll), owner: host.authorOf(message) }
  }
  const proposal = await view.get('@capy/proposals', { id })
  if (!proposal) return null
  return { ballot: timeBallot(proposal.data), owner: hex(proposal.key) }
}

// A record's own checks: its shape, the signature of the identity it names for this room, never in
// a secure room, and written by a device of that identity
async function checked(kind, data, context, host) {
  if (!shape[kind](data)) return false
  const signed = signedText(kind, host.roomKey, data)
  if (signed === null) return false
  if (!(await signedIn(context.view, data.proof, signed, data.key))) return false
  if (await context.view.findOne('@capy/room-settings', {})) return false // a secure room
  return await writtenBy(context.view, context.from, data.key, host)
}

// set-vote: by a member who may vote on that ballot (a member before it was posted, not muted, kept
// out or gone), on a ballot the view has, with choices it takes and an `n` of at most
// COUNT.votesPerBallot. Every version is kept by its `n`; of two with the same one (two of the
// voter's devices at once) the one whose signed bytes are smaller, whichever came first. One that
// comes after the close (written at the same moment, on a device that hadn't seen it) is kept too,
// so its voter sees it wasn't counted: only what the close lists counts. A ballot counts
// COUNT.ballotVoters people
async function applyVote(data, context, host) {
  if (!(await checked('vote', data, context, host))) return
  const view = context.view
  const found = await ballotIn(view, data.ballot, host)
  if (found === null || !(await votesOn(view, data.ballot, hex(data.key)))) return
  const vote = { voter: hex(data.key), n: data.n, choices: data.choices }
  if (!ballots.isVote(found.ballot, vote)) return
  const same = await readRow(view, '@capy/votes', { ballot: data.ballot, key: data.key, n: data.n })
  if (same) {
    // once the ballot is closed, no version is ever replaced: the close lists [voter, n], and a
    // second version at that n written afterwards (only a modified app writes one) would
    // otherwise change the closed result on every device
    if (await readRow(view, '@capy/ballot-closes', { ballot: data.ballot })) return
    if (tieOf(host.roomKey, same) <= tieOf(host.roomKey, data)) return
  } else if (!(await firstVote(view, data))) {
    return
  }
  await view.insert('@capy/votes', data)
}

// A voter's first version on a ballot takes one of its COUNT.ballotVoters places, and one of their
// limits.PER_PERSON.ballots
async function firstVote(view, data) {
  const own = { ballot: data.ballot, key: data.key }
  if (await view.findOne('@capy/votes', { gte: own, lte: own })) return true
  const voters = await counted(view, VOTERS + data.ballot)
  if (voters >= COUNT.ballotVoters || !(await another(view, 'ballots', data.key))) return false
  await setCount(view, VOTERS + data.ballot, voters + 1)
  return true
}

// The text a record is signed over, or null for one that has none (a field with a line break):
// ballots.signable throws for it, and a record a modified app wrote must never stop apply
function signedText(kind, roomKey, data) {
  try {
    return signable[kind === 'close' ? 'ballotClose' : kind](roomKey, data)
  } catch {
    return null
  }
}

// What decides between two versions with the same `n`: the bytes they sign, then their proofs
function tieOf(roomKey, vote) {
  return signable.vote(roomKey, vote) + '\n' + hex(vote.proof)
}

// Whether a close's list holds: every vote it lists is a version the view has, of someone who may
// still vote on the ballot here. A close that counts someone muted, kept out or gone since, or a
// vote nobody wrote, counts for nothing
async function listsHold(view, ballot, list) {
  const admitted = await admittedIn(view)
  for (const [voter, n] of list) {
    if (!(await readRow(view, '@capy/votes', { ballot, key: b4a.from(voter, 'hex'), n }))) {
      return false
    }
    if (!(await votesOn(view, ballot, voter, admitted))) return false
  }
  return true
}

// close-ballot: by the poll's author or the proposal's organizer, the room's owner or an admin, a
// member at this place in the log, for a ballot the view has that isn't closed, whose list holds.
// The first close that counts is the end, and nothing reopens it
async function applyClose(data, context, host) {
  if (!(await checked('close', data, context, host))) return
  const view = context.view
  const found = await ballotIn(view, data.ballot, host)
  if (!found || (await readRow(view, '@capy/ballot-closes', { ballot: data.ballot }))) return
  if (!(await eligibleIn(view, data.key))) return
  if (found.owner !== hex(data.key) && !may.run(await roleIn(view, data.key))) return
  if (!(await listsHold(view, data.ballot, data.counted))) return
  if (!(await another(view, 'closes', data.key))) return
  await view.insert('@capy/ballot-closes', data)
}

// set-proposal: by a member at this place in the log, the first copy of an id that no meeting has
// yet, limits.PER_PERSON.proposals of one person's; never changed after
async function applyProposal(data, context, host) {
  if (!(await checked('proposal', data, context, host))) return
  const view = context.view
  if (await view.get('@capy/proposals', { id: data.id })) return
  if (await view.get('@capy/meetings', { id: data.id })) return
  if (!(await eligibleIn(view, data.key))) return
  if (!(await another(view, 'proposals', data.key))) return
  await view.insert('@capy/proposals', data)
  await landed(view, TIME + data.id)
}

// pick-time: by the organizer alone, a member at this place in the log, for a proposal still open,
// a slot it has, right after the meeting that slot makes (set-meeting under the proposal's id, by
// the organizer), and with a list that holds: it closes the proposal with those answers
async function applyPick(data, context, host) {
  if (!(await checked('pick', data, context, host))) return
  const view = context.view
  const proposal = await view.get('@capy/proposals', { id: data.id })
  if (!proposal || !b4a.equals(proposal.key, data.key)) return
  const ballot = TIME + data.id
  if (await readRow(view, '@capy/ballot-closes', { ballot })) return
  if (!(await eligibleIn(view, data.key))) return
  const { slots, tz } = proposalOf(proposal.data)
  if (data.slot >= slots.length) return
  const meeting = await view.get('@capy/meetings', { id: data.id })
  if (!meeting || !b4a.equals(meeting.organizer, data.key)) return
  const made = meetingOf(meeting.data)
  const slot = slots[data.slot]
  if (made.date !== slot.date || made.time !== slot.time || made.tz !== tz) return
  if (!(await listsHold(view, ballot, data.counted))) return
  await view.insert('@capy/picks', data)
  const { counted: list, at, key, proof } = data
  await view.insert('@capy/ballot-closes', { ballot, counted: list, at, key, proof })
}

// Whether a new meeting may take this id (set-meeting): a proposal's id is its organizer's alone
async function mayMeet(view, id, key) {
  const proposal = await view.get('@capy/proposals', { id })
  return !proposal || b4a.equals(proposal.key, key)
}

// approve-minutes: by a member at this place in the log, of the words a digest names. Each (call,
// approver, digest) is kept once, whatever minutes the call has then, so the order never matters;
// one counts while its digest is the call's minutes' (approvalsView). A person approves
// COUNT.approvalVersions versions of one call's minutes, limits.PER_PERSON.approvals calls
async function applyApproval(data, context, host) {
  if (!(await checked('approval', data, context, host))) return
  const view = context.view
  const at = { callId: data.callId, key: data.key, digest: data.digest }
  if (await view.get('@capy/approvals', at)) return
  if (!(await eligibleIn(view, data.key))) return
  const versions = APPROVED + data.callId + '/' + hex(data.key)
  const count = await counted(view, versions)
  if (count >= COUNT.approvalVersions) return
  if (count === 0 && !(await another(view, 'approvals', data.key))) return
  await setCount(view, versions, count + 1)
  await view.insert('@capy/approvals', data)
}

// A poll's message was deleted: its votes and its close leave the view. The vote records stay
// in the room's log, as everything written there does: signed option numbers with no question or
// option left to read (those were in the box, shredded with its key)
async function dropBallot(view, ballot) {
  const range = { gte: { ballot }, lte: { ballot } }
  for (const vote of await view.find('@capy/votes', range).toArray()) {
    await view.delete('@capy/votes', vote)
  }
  await view.delete('@capy/ballot-closes', { ballot })
  await view.delete('@capy/room-polls', { name: ballot })
}

// A poll landed (add-message): kept by ballot with its close time, so a device finds the polls its
// window holds without reading every message, and its members are counted
async function pollLanded(view, message) {
  const ballot = POLL + message.id
  await view.insert('@capy/room-polls', { name: ballot, count: message.info.poll.closesAt })
  await landed(view, ballot)
}

async function counted(view, name) {
  const counter = await view.get('@capy/counters', { name })
  return counter ? counter.count : 0
}

async function setCount(view, name, count) {
  await view.insert('@capy/counters', { name, count })
}

// One more of `kind` for the person `key`, as room-view.js's `another` counts them
async function another(view, kind, key) {
  const name = 'person/' + kind + '/' + hex(key)
  const count = await counted(view, name)
  if (count >= limits.PER_PERSON[kind]) return false
  await setCount(view, name, count + 1)
  return true
}

function hex(key) {
  return b4a.toString(key, 'hex')
}

// What the window is sent -------------------------------------------------------------------------

// Every version of a ballot's votes, as ballots.js reads them
function versionsOf(records, roomKey) {
  return records.map((record) => ({
    voter: hex(record.key),
    n: record.n,
    choices: record.choices,
    at: record.at,
    tie: tieOf(roomKey, record)
  }))
}

// A ballot's state for the window: the counts and who voted for what (votes are named), your own
// vote, how many who may vote haven't (or their votes haven't reached this device), whether every
// one of them voted, and the close: who closed it, when their clock said, how many it counts and
// whether your vote is in it. Open, it counts each voter's newest version that reached this device,
// of someone who may still vote (`eligible`, hex); closed, exactly the votes the close lists, the
// same on every device from the moment it applies
function ballotView(ballot, { votes, close, eligible, me, roomKey }) {
  const allowed = new Set(eligible)
  const versions = versionsOf(votes, roomKey)
  const open = versions.filter((vote) => allowed.has(vote.voter))
  const {
    counts,
    voters,
    voted,
    votes: cast
  } = close ? ballots.tally(ballot, versions, close) : ballots.tally(ballot, open)
  const missing = ballots.missing(eligible, cast)
  const newest = ballots.counted(ballot, versions).find((vote) => vote.voter === me)
  const mine = newest && newest.choices.length > 0 ? newest : null
  const view = {
    counts,
    voters,
    voted,
    missing: close ? 0 : missing.length,
    everyone: !close && eligible.length > 0 && missing.length === 0,
    mine: mine ? mine.choices : null,
    // whether you may vote on it now: open, and you were in the room when it was posted and still are
    mayVote: !close && allowed.has(me),
    closed: null
  }
  if (close) {
    const entry = close.counted.find(([voter]) => voter === me)
    view.closed = {
      by: hex(close.key),
      at: close.at,
      counted: close.counted.length,
      // whether your newest vote is the one the close counts; null when you hadn't voted
      yours: mine ? !!entry && entry[1] === mine.n : null
    }
  }
  return view
}

// A call's approvals for the window: who approved the minutes shown (by their digest, hex) and who
// approved other words of them (an earlier version), of the members who may still take part
function approvalsView(records, digest, eligible) {
  const allowed = new Set(eligible)
  const by = new Set()
  const earlier = new Set()
  for (const record of records) {
    const id = hex(record.key)
    if (!allowed.has(id)) continue
    if (hex(record.digest) === digest) by.add(id)
    else earlier.add(id)
  }
  for (const id of by) earlier.delete(id)
  return { digest, by: [...by].sort(), earlier: [...earlier].sort() }
}

module.exports = {
  POLL,
  TIME,
  SCALE,
  ANSWERS,
  shape,
  isBallotId,
  pollInfoOf,
  pollBallot,
  newPollOf,
  pollBox,
  pollOf,
  isPollMessage,
  proposalOf,
  meetingFor,
  timeBallot,
  minutesDigest,
  admittedIn,
  eligibleIn,
  votesOn,
  applyVote,
  applyClose,
  applyProposal,
  applyPick,
  applyApproval,
  mayMeet,
  dropBallot,
  pollLanded,
  versionsOf,
  ballotView,
  approvalsView
}
