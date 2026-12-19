// What votes.js's apply takes, record by record, on a view kept in memory the way a
// room's HyperDB keeps it: every refusal, every count, and the same records applied in many orders
// counting the same
const RoomVotes = require('../workers/lib/room-votes')
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const votes = require('../workers/lib/votes')
const limits = require('../workers/lib/limits')
const { signable } = require('../workers/lib/identity')
const { newIdentity } = require('./helpers')

const ROOM = 'ab'.repeat(32)
const BASE = crypto.randomBytes(32) // the room's first writer, the owner's device
const POLL_ID = '000000000000001-aaaaaaaa'
const TIME_ID = '000000000000002-bbbbbbbb'
const POLL = 'poll/' + POLL_ID
const TIME = 'time/' + TIME_ID

// The collections apply reads and writes here, by the fields of their keys
const KEYS = {
  '@capy/votes': ['ballot', 'key', 'n'],
  '@capy/ballot-closes': ['ballot'],
  '@capy/proposals': ['id'],
  '@capy/picks': ['id'],
  '@capy/approvals': ['callId', 'key', 'digest'],
  '@capy/room-polls': ['name'],
  '@capy/counters': ['name'],
  '@capy/messages': ['id'],
  '@capy/meetings': ['id'],
  '@capy/owners': ['key'],
  '@capy/claims': ['key'],
  '@capy/writers': ['key'],
  '@capy/mutes': ['target'],
  '@capy/bans': ['target'],
  '@capy/departures': ['key'],
  '@capy/roles': ['target'],
  '@capy/revocations': ['key', 'device'],
  '@capy/room-settings': ['key']
}

function same(a, b) {
  return b4a.isBuffer(a) ? b4a.isBuffer(b) && b4a.equals(a, b) : a === b
}

class View {
  constructor() {
    this.data = new Map()
  }

  _list(name) {
    if (!this.data.has(name)) this.data.set(name, [])
    return this.data.get(name)
  }

  _match(record, query) {
    return Object.entries(query).every(([field, value]) => same(record[field], value))
  }

  get(name, query) {
    return Promise.resolve(this._list(name).find((record) => this._match(record, query)) || null)
  }

  findOne(name, query) {
    const found = this._list(name).find((record) => this._match(record, query.gte || query))
    return Promise.resolve(found || null)
  }

  find(name, query = {}) {
    const records = this._list(name).filter((record) => this._match(record, query.gte || {}))
    return {
      toArray: () => Promise.resolve(records),
      async *[Symbol.asyncIterator]() {
        yield* records
      }
    }
  }

  insert(name, record) {
    this._drop(name, record)
    this._list(name).push(record)
    return Promise.resolve()
  }

  delete(name, record) {
    this._drop(name, record)
    return Promise.resolve()
  }

  _drop(name, record) {
    const key = {}
    for (const field of KEYS[name]) key[field] = record[field]
    this.data.set(
      name,
      this._list(name).filter((one) => !this._match(one, key))
    )
  }
}

const sign = (kind, signer, fields, roomKey = ROOM) => {
  const data = { at: 1, ...fields, key: signer.key }
  data.proof = signer.sign(signable[kind](roomKey, data))
  return data
}

// A room in memory: ana owns it (her device is its first writer), bruno and cris joined, each a
// writer of their own; ana's poll and bruno's proposal are in it
async function room() {
  const [ana, bruno, cris] = [await newIdentity(), await newIdentity(), await newIdentity()]
  const view = new View()
  const devices = new Map([
    [ana.hex, BASE],
    [bruno.hex, crypto.randomBytes(32)],
    [cris.hex, crypto.randomBytes(32)]
  ])
  await view.insert('@capy/owners', { key: ana.key })
  await view.insert('@capy/writers', { key: devices.get(bruno.hex), identity: bruno.key })
  await view.insert('@capy/claims', { key: devices.get(cris.hex), identity: cris.key })
  const message = { id: POLL_ID, info: { poll: { options: 3, multiple: false, closesAt: 0 } } }
  await view.insert('@capy/messages', message)
  await votes.pollLanded(view, message)
  const host = { roomKey: ROOM, baseKey: BASE, authorOf: () => ana.hex }
  const at = (who) => ({ view, from: devices.get(who.hex) })
  const proposal = sign('proposal', bruno, { id: TIME_ID, data: PROPOSAL })
  await votes.applyProposal(proposal, at(bruno), host)
  return { view, host, ana, bruno, cris, at, devices }
}

const PROPOSAL = {
  title: 'Planning',
  tz: 'Europe/Lisbon',
  minutes: 30,
  slots: [
    { date: '2030-01-01', time: '10:00' },
    { date: '2030-01-02', time: '11:00' }
  ]
}

const vote = (who, fields) => sign('vote', who, { ballot: POLL, n: 1, choices: [0], ...fields })
const close = (who, fields) => sign('ballotClose', who, { ballot: POLL, counted: [], ...fields })

async function countOf(view, ballot = POLL) {
  return (await view.find('@capy/votes', { gte: { ballot } }).toArray()).length
}

test('who may vote, close, propose, pick and approve', async (t) => {
  const { view, host, ana, bruno, cris, at, devices } = await room()
  t.ok(await view.get('@capy/proposals', { id: TIME_ID }), 'bruno’s proposal')

  // kept out, gone (and back), muted: the identity counts at that place in the log
  await view.insert('@capy/bans', { target: cris.key, banned: true })
  await votes.applyVote(vote(cris), at(cris), host)
  t.is(await countOf(view), 0, 'kept out')
  await view.insert('@capy/bans', { target: cris.key, banned: false })
  await view.insert('@capy/departures', { key: cris.key, back: false })
  await votes.applyVote(vote(cris), at(cris), host)
  t.is(await countOf(view), 0, 'gone')
  await view.insert('@capy/departures', { key: cris.key, back: true })
  await votes.applyVote(vote(cris), at(cris), host)
  t.is(await countOf(view), 1, 'back with an invite')

  // a vote on a proposal that isn't there, or in a secure room, or from an unknown writer
  await votes.applyVote(vote(bruno, { ballot: 'time/000000000000009-cccccccc' }), at(bruno), host)
  await votes.applyVote(vote(bruno), { view, from: crypto.randomBytes(32) }, host)
  t.is(await countOf(view), 1)

  // the owner's device is the room's first writer; anyone else's first writer isn't hers
  await votes.applyVote(vote(ana), at(ana), host)
  t.is(await countOf(view), 2)
  await votes.applyVote(vote(bruno, { n: 2 }), { view, from: BASE }, host)
  t.is(await countOf(view), 2, 'not ana’s to carry')

  // closes: refused when forged, from someone who may not take part, past the person's count
  await votes.applyClose({ ...close(ana), proof: b4a.alloc(64) }, at(ana), host)
  await view.insert('@capy/mutes', { target: ana.key, muted: true })
  await votes.applyClose(close(ana), at(ana), host)
  await view.insert('@capy/mutes', { target: ana.key, muted: false })
  t.is(await view.get('@capy/ballot-closes', { ballot: POLL }), null)
  const per = limits.PER_PERSON.closes
  limits.PER_PERSON.closes = 0
  await votes.applyClose(close(ana), at(ana), host)
  limits.PER_PERSON.closes = per
  t.is(await view.get('@capy/ballot-closes', { ballot: POLL }), null, 'past her closes')

  // proposals: forged, under a meeting's id, from someone muted, past the person's count
  const other = '000000000000003-dddddddd'
  await votes.applyProposal(
    { ...sign('proposal', cris, { id: other, data: PROPOSAL }), proof: b4a.alloc(64) },
    at(cris),
    host
  )
  await view.insert('@capy/meetings', { id: other })
  await votes.applyProposal(sign('proposal', cris, { id: other, data: PROPOSAL }), at(cris), host)
  await view.delete('@capy/meetings', { id: other })
  await view.insert('@capy/mutes', { target: cris.key, muted: true })
  await votes.applyProposal(sign('proposal', cris, { id: other, data: PROPOSAL }), at(cris), host)
  await view.insert('@capy/mutes', { target: cris.key, muted: false })
  limits.PER_PERSON.proposals = 0
  await votes.applyProposal(sign('proposal', cris, { id: other, data: PROPOSAL }), at(cris), host)
  limits.PER_PERSON.proposals = 2000
  t.is(await view.get('@capy/proposals', { id: other }), null, 'none of those')
  t.ok(await votes.mayMeet(view, other, cris.key), 'a meeting id no proposal has')
  t.absent(await votes.mayMeet(view, TIME_ID, cris.key), 'the proposal’s is bruno’s')

  // picks: forged, from the organizer while muted, with a list that doesn't hold
  const meeting = votes.meetingFor(PROPOSAL, 0)
  await view.insert('@capy/meetings', { id: TIME_ID, organizer: bruno.key, data: meeting })
  const pick = (fields) => sign('pick', bruno, { id: TIME_ID, slot: 0, counted: [], ...fields })
  await votes.applyPick({ ...pick(), proof: b4a.alloc(64) }, at(bruno), host)
  await view.insert('@capy/mutes', { target: bruno.key, muted: true })
  await votes.applyPick(pick(), at(bruno), host)
  await view.insert('@capy/mutes', { target: bruno.key, muted: false })
  await votes.applyPick(pick({ counted: [[cris.hex, 1]] }), at(bruno), host)
  t.is(await view.get('@capy/picks', { id: TIME_ID }), null, 'no pick counts')
  await votes.applyVote(vote(cris, { ballot: TIME, choices: [2, 1] }), at(cris), host)
  await votes.applyPick(pick({ counted: [[cris.hex, 1]] }), at(bruno), host)
  t.is((await view.get('@capy/picks', { id: TIME_ID })).slot, 0, 'this one does')

  // approvals: past the versions of one call's minutes, past the calls of one person's
  const callId = '000000000000004-eeeeeeee'
  const approval = (who, digest = crypto.randomBytes(32), id = callId) =>
    sign('approval', who, { callId: id, digest })
  const versions = limits.COUNT.approvalVersions
  limits.COUNT.approvalVersions = 1
  await votes.applyApproval(approval(bruno), at(bruno), host)
  await votes.applyApproval(approval(bruno), at(bruno), host)
  limits.COUNT.approvalVersions = versions
  t.is((await view.find('@capy/approvals', { gte: { callId } }).toArray()).length, 1)
  limits.PER_PERSON.approvals = 1
  await votes.applyApproval(approval(bruno, undefined, '000000000000005-ffffffff'), at(bruno), host)
  limits.PER_PERSON.approvals = 50000
  t.is((await view.find('@capy/approvals', {}).toArray()).length, 1, 'past his calls')
  await view.insert('@capy/mutes', { target: cris.key, muted: true })
  await votes.applyApproval(approval(cris), at(cris), host)
  t.is((await view.find('@capy/approvals', {}).toArray()).length, 1, 'muted')
  await view.delete('@capy/mutes', { target: cris.key })

  // a secure room takes none of it
  await view.insert('@capy/room-settings', { key: ana.key })
  await votes.applyVote(vote(ana, { n: 2 }), at(ana), host)
  t.is(await view.get('@capy/votes', { ballot: POLL, key: ana.key, n: 2 }), null)
  t.ok(devices.size === 3)
})

test('the counts of a ballot', async (t) => {
  const { view, host, ana, bruno, cris, at } = await room()
  const voters = limits.COUNT.ballotVoters
  limits.COUNT.ballotVoters = 1
  await votes.applyVote(vote(ana), at(ana), host)
  await votes.applyVote(vote(bruno), at(bruno), host)
  limits.COUNT.ballotVoters = voters
  t.is(await countOf(view), 1, 'one voter is all this ballot counts')
  await votes.applyVote(vote(ana, { n: 2 }), at(ana), host)
  t.is(await countOf(view), 2, 'a second version of a voter takes no new place')
  limits.PER_PERSON.ballots = 0
  await votes.applyVote(vote(cris), at(cris), host)
  limits.PER_PERSON.ballots = 200000
  t.is(await countOf(view), 2, 'past his ballots')

  // a poll whose message's info isn't one, or that a delete took
  const message = await view.get('@capy/messages', { id: POLL_ID })
  await view.insert('@capy/messages', { ...message, info: { poll: { options: 1 } } })
  await votes.applyVote(vote(cris), at(cris), host)
  await view.insert('@capy/messages', { ...message, deleted: { by: ana.hex } })
  await votes.applyVote(vote(cris), at(cris), host)
  t.is(await countOf(view), 2)
  await votes.dropBallot(view, POLL)
  t.is(await countOf(view), 0)
  t.is(await view.get('@capy/room-polls', { name: POLL }), null)
})

test('the same records in many orders count the same', async (t) => {
  const people = [
    await newIdentity(),
    await newIdentity(),
    await newIdentity(),
    await newIdentity()
  ]
  const [ana] = people
  const devices = people.map(() => crypto.randomBytes(32))
  devices[0] = BASE
  const host = { roomKey: ROOM, baseKey: BASE, authorOf: () => ana.hex }
  const records = []
  people.forEach((who, i) => {
    for (let n = 1; n <= 3; n++) {
      records.push({ who: i, data: vote(who, { n, choices: [(n + i) % 3] }) })
    }
  })
  // two of one person's devices at once: the same n, other choices
  records.push({ who: 1, data: vote(people[1], { n: 3, choices: [0], at: 9 }) })
  const cut = [
    [people[1].hex, 3],
    [people[2].hex, 2],
    [people[3].hex, 1]
  ].sort((a, b) => (a[0] < b[0] ? -1 : 1))
  const theClose = { who: 0, data: close(ana, { counted: cut }), close: true }

  async function play(order) {
    const view = new View()
    await view.insert('@capy/owners', { key: ana.key })
    for (let i = 1; i < people.length; i++) {
      await view.insert('@capy/writers', { key: devices[i], identity: people[i].key })
    }
    const message = { id: POLL_ID, info: { poll: { options: 3, multiple: false, closesAt: 0 } } }
    await view.insert('@capy/messages', message)
    await votes.pollLanded(view, message)
    for (const { who, data, close: shut } of order) {
      const context = { view, from: devices[who] }
      if (shut) await votes.applyClose(data, context, host)
      else await votes.applyVote(data, context, host)
    }
    const shut = await view.get('@capy/ballot-closes', { ballot: POLL })
    const view_ = votes.ballotView(votes.pollBallot(message.info.poll), {
      votes: await view.find('@capy/votes', { gte: { ballot: POLL } }).toArray(),
      close: shut,
      eligible: people.map((who) => who.hex).sort(),
      me: ana.hex,
      roomKey: ROOM
    })
    return { closed: shut !== null, counts: view_.counts, voters: view_.voters }
  }

  // every order where each vote the close lists comes before it (Autobase orders a record after
  // what its writer had seen: the closer had them all), the close anywhere after those
  let seed = 11
  const results = []
  for (let round = 0; round < 40; round++) {
    const order = [...records]
    for (let i = order.length - 1; i > 0; i--) {
      seed = (seed * 1103515245 + 12345) % 2147483648
      const j = seed % (i + 1)
      ;[order[i], order[j]] = [order[j], order[i]]
    }
    const listed = (r) => cut.some(([v, n]) => v === people[r.who].hex && n === r.data.n)
    const last = Math.max(...order.map((r, i) => (listed(r) ? i : -1)))
    const place = last + 1 + (seed % (order.length - last))
    order.splice(place, 0, theClose)
    results.push(await play(order))
  }
  for (const result of results) {
    t.ok(result.closed)
    t.alike(result, results[0])
  }
  t.is(
    results[0].counts.reduce((a, b) => a + b, 0),
    3,
    'the three votes the close lists'
  )
})

test('a room’s own checks for a poll message', async (t) => {
  const view = new View()
  const fake = { messages: { verifyMessage: () => null } }
  const data = { info: { poll: { options: 2, multiple: false, closesAt: 0 } }, box: b4a.alloc(1) }
  t.absent(await RoomVotes.prototype._pollTakes.call({ room: fake }, view, data), 'no signer')
  await view.insert('@capy/room-settings', { key: b4a.alloc(32) })
  t.absent(await RoomVotes.prototype._pollTakes.call({ room: fake }, view, data), 'a secure room')
})

test('a vote with no text to sign is refused, and apply goes on', async (t) => {
  const { view, host, bruno, at } = await room()
  // a modified app's: choices that aren't whole numbers, which the shape lets through
  await votes.applyVote({ ...vote(bruno), choices: [1.5] }, at(bruno), host)
  await votes.applyVote({ ...vote(bruno), choices: ['0'] }, at(bruno), host)
  t.is(await countOf(view), 0)
  await votes.applyVote(vote(bruno), at(bruno), host)
  t.is(await countOf(view), 1, 'and an honest one after it counts')
})

test('a closed ballot’s votes are never replaced, so the close fixes the result', async (t) => {
  const { view, host, ana, bruno, at } = await room()
  await votes.applyVote(vote(ana, { choices: [2] }), at(ana), host)
  await votes.applyVote(vote(bruno, { choices: [1] }), at(bruno), host)
  const closer = close(ana, {
    counted: [
      [ana.hex, 1],
      [bruno.hex, 1]
    ].sort()
  })
  await votes.applyClose(closer, at(ana), host)
  t.ok(await view.get('@capy/ballot-closes', { ballot: POLL }), 'closed')
  const before = await view.get('@capy/votes', { ballot: POLL, key: bruno.key, n: 1 })
  // a modified app signs another version at the same n after the close, whatever its bytes
  for (const choices of [[0], [2]]) {
    await votes.applyVote(vote(bruno, { choices, at: 0 }), at(bruno), host)
  }
  const after = await view.get('@capy/votes', { ballot: POLL, key: bruno.key, n: 1 })
  t.alike(after.choices, before.choices, 'the counted version stays')
  t.alike(after.proof, before.proof)
})
