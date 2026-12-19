const { readRow } = require('./rows')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const ballots = require('@ciranda/ballots')
const { signable } = require('./identity')
const { signedIn } = require('./lineage')
const { meetingOf, isMeetingId, isCallId, isDate, isTime } = require('./rules')
const { may, roleIn } = require('./roles')
const { MAX_AT } = require('./tasks')
const limits = require('./limits')
const { TEXT, COUNT, BYTES, fits } = limits

const BALLOT = /^(poll|time)\/(\d{15}-[0-9a-f]{8})$/
const VOTER = /^[0-9a-f]{64}$/
const POLL = 'poll/'
const TIME = 'time/'
const SCALE = 3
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
const CUT = ballots.define({ options: 2 }, BOUNDS)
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

// [voter, n]: older Capys refuse an entry with a tie
function isCounted(counted) {
  if (!ballots.isCut(CUT, counted)) return false
  return counted.every((entry) => entry.length === 2 && VOTER.test(entry[0]))
}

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

function pollBox({ question, options }) {
  const lines = options.map((option, i) => `${i + 1}. ${option}`)
  const text = `📊 ${question}\n${lines.join('\n')}\n(A poll: vote in Capy 1.0.21 or later)`
  return { text, poll: { question, options } }
}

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

function isPollMessage(data) {
  const info = data.info
  if (pollInfoOf(info.poll) === null || !data.box) return false
  const others = ['files', 'clip', 'media', 'big', 'sticker', 'mentions', 'thread', 'also']
  return others.every((field) => info[field] === undefined)
}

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

function meetingFor(proposal, slot) {
  const { slots, ...fields } = proposalOf(proposal)
  return meetingOf({ ...fields, ...slots[slot] })
}

function timeBallot(proposal) {
  const options = proposalOf(proposal).slots.length
  return ballots.define({ options, mode: 'scale', levels: SCALE }, TIME_LIMITS)
}

function minutesDigest({ callId, key, model, minutes }) {
  const text = `capy/minutes-digest\n${callId}\n${hex(key)}\n${model}\n${JSON.stringify(minutes)}`
  return crypto.hash(b4a.from(text))
}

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

async function eligibleIn(view, key, admitted = null) {
  const mute = await view.get('@capy/mutes', { target: key })
  if (mute && mute.muted) return false
  const ban = await view.get('@capy/bans', { target: key })
  if (ban && ban.banned) return false
  const gone = await view.get('@capy/departures', { key })
  if (gone && !gone.back) return false
  return (admitted || (await admittedIn(view))).has(hex(key))
}

async function writtenBy(view, from, key, host) {
  const device =
    (await readRow(view, '@capy/claims', { key: from })) ||
    (await view.get('@capy/writers', { key: from }))
  if (device?.identity) return b4a.equals(device.identity, key)
  const owner = await view.findOne('@capy/owners', {})
  return !!owner && b4a.equals(from, host.baseKey) && b4a.equals(owner.key, key)
}

async function landed(view, ballot) {
  const epoch = (await counted(view, EPOCH)) + 1
  for (const [id] of await admittedIn(view)) {
    if ((await counted(view, MEMBER + id)) === 0) await setCount(view, MEMBER + id, epoch)
  }
  await setCount(view, SINCE + ballot, epoch)
  await setCount(view, EPOCH, epoch)
}

async function votesOn(view, ballot, id, admitted = null) {
  const member = await counted(view, MEMBER + id)
  if (member === 0 || member > (await counted(view, SINCE + ballot))) return false
  return await eligibleIn(view, b4a.from(id, 'hex'), admitted)
}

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

async function checked(kind, data, context, host) {
  if (!shape[kind](data)) return false
  const signed = signedText(kind, host.roomKey, data)
  if (signed === null) return false
  if (!(await signedIn(context.view, data.proof, signed, data.key))) return false
  if (await context.view.findOne('@capy/room-settings', {})) return false
  return await writtenBy(context.view, context.from, data.key, host)
}

async function applyVote(data, context, host) {
  if (!(await checked('vote', data, context, host))) return
  const view = context.view
  const found = await ballotIn(view, data.ballot, host)
  if (found === null || !(await votesOn(view, data.ballot, hex(data.key)))) return
  const vote = {
    voter: hex(data.key),
    n: data.n,
    choices: data.choices,
    tie: shortTie(host.roomKey, data)
  }
  if (!ballots.isVote(found.ballot, vote)) return
  const same = await readRow(view, '@capy/votes', { ballot: data.ballot, key: data.key, n: data.n })
  if (same) {
    // a second version at the same n would change the closed result on every device
    if (await readRow(view, '@capy/ballot-closes', { ballot: data.ballot })) return
    const kept = { tie: tieOf(host.roomKey, same), choices: same.choices }
    if (ballots.prefer(kept, { tie: tieOf(host.roomKey, data), choices: data.choices }) === kept) {
      return
    }
  } else if (!(await firstVote(view, data))) {
    return
  }
  await view.insert('@capy/votes', data)
}

async function firstVote(view, data) {
  const own = { ballot: data.ballot, key: data.key }
  if (await view.findOne('@capy/votes', { gte: own, lte: own })) return true
  const voters = await counted(view, VOTERS + data.ballot)
  if (voters >= COUNT.ballotVoters || !(await another(view, 'ballots', data.key))) return false
  await setCount(view, VOTERS + data.ballot, voters + 1)
  return true
}

// a record a modified app wrote must never stop apply
function signedText(kind, roomKey, data) {
  try {
    return signable[kind === 'close' ? 'ballotClose' : kind](roomKey, data)
  } catch {
    return null
  }
}

function tieOf(roomKey, vote) {
  return signable.vote(roomKey, vote) + '\n' + hex(vote.proof)
}

// The view keeps one version per n, so the package never compares these; tieOf is past maxTie
function shortTie(roomKey, vote) {
  return hex(crypto.hash(b4a.from(tieOf(roomKey, vote))))
}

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

async function mayMeet(view, id, key) {
  const proposal = await view.get('@capy/proposals', { id })
  return !proposal || b4a.equals(proposal.key, key)
}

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

async function dropBallot(view, ballot) {
  const range = { gte: { ballot }, lte: { ballot } }
  for (const vote of await view.find('@capy/votes', range).toArray()) {
    await view.delete('@capy/votes', vote)
  }
  await view.delete('@capy/ballot-closes', { ballot })
  await view.delete('@capy/room-polls', { name: ballot })
}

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

function versionsOf(records, roomKey) {
  return records.map((record) => ({
    voter: hex(record.key),
    n: record.n,
    choices: record.choices,
    at: record.at,
    tie: shortTie(roomKey, record)
  }))
}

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
    mayVote: !close && allowed.has(me),
    closed: null
  }
  if (close) {
    const entry = close.counted.find(([voter]) => voter === me)
    view.closed = {
      by: hex(close.key),
      at: close.at,
      counted: close.counted.length,
      yours: mine ? !!entry && entry[1] === mine.n : null
    }
  }
  return view
}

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
  ballotIn,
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
