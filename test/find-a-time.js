// Find a time and approving the minutes (votes.js): a proposal's answers are votes on a
// ballot of its own, its organizer's pick makes the meeting and closes it with the answers it
// lists, and an approval names the exact minutes it approves. Peers here may run a modified app
const test = require('brittle')
const b4a = require('b4a')
const Corestore = require('corestore')
const Room = require('../workers/lib/room')
const Dispatch = require('../spec/dispatch')
const votes = require('../workers/lib/votes')
const { meetingOf } = require('../workers/lib/rules')
const { signable } = require('../workers/lib/identity')
const { KeyStore } = require('../workers/lib/shred')
const { createSwarms, newIdentity, linkKeys } = require('./helpers')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const noop = () => {}

async function until(fn, what = 'it') {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > 60000) throw new Error('timed out waiting for ' + what)
    await sleep(20)
  }
}

async function openRoom(t, swarm, { invite, identity, name = null } = {}) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  })
  const room = new Room(store, swarm, { invite, identity, name, keys: new KeyStore(dir + '.json') })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  linkKeys(t, room)
  return room
}

async function people(t, count) {
  const swarms = await createSwarms(t, count)
  const all = []
  for (let i = 0; i < count; i++) {
    const identity = await newIdentity()
    const invite = i === 0 ? null : await all[0].room.getInvite()
    const room = await openRoom(t, swarms[i], { invite, identity, name: 'Team' })
    if (i === 0) {
      await room.people.setOwner()
      await room.details.addRoomInfo()
    }
    all.push({ room, identity, hex: identity.hex })
  }
  return all
}

async function reached(everyone, person) {
  const id = await person.room.messages.addMessage('marker', { at: Date.now() })
  for (const other of everyone) {
    await until(async () => !!(await other.room.getMessage(id)), 'the marker')
  }
}

async function append(person, blocks) {
  await person.room.base.append(blocks)
  await person.room.base.update()
}

function signed(name, kind, room, signer, fields) {
  const data = { at: Date.now(), ...fields, key: signer.key }
  data.proof = signer.sign(signable[kind](room.hex, data))
  return Dispatch.encode(name, data)
}

const PROPOSAL = {
  title: 'Planning',
  description: 'The next quarter',
  tz: 'Europe/Lisbon',
  minutes: 45,
  repeat: { freq: 'none' },
  agenda: [{ id: 'a1', title: 'Goals', minutes: 15, owner: null, notes: '' }],
  slots: [
    { date: '2030-03-04', time: '10:00' },
    { date: '2030-03-05', time: '15:30' },
    { date: '2030-03-06', time: '09:00' }
  ]
}

async function answers(person, id) {
  const room = person.room
  const proposal = await room.votes.getProposal(id)
  const ballot = votes.TIME + id
  return votes.ballotView(votes.timeBallot(proposal.data), {
    votes: await room.votes.getVotes(ballot),
    close: await room.votes.getClose(ballot),
    eligible: await room.votes.getVoters(ballot),
    me: person.hex,
    roomKey: room.hex
  })
}

test(
  'should collect answers to proposed times, and make the meeting from the organizer’s pick',
  { timeout: 120000 },
  async (t) => {
    const everyone = await people(t, 3)
    const [ana, bruno, cris] = everyone
    const id = '000000000000001-aaaaaaaa'
    const proposal = votes.proposalOf(PROPOSAL)
    await bruno.room.votes.propose(id, proposal)
    for (const person of everyone) {
      await until(async () => !!(await person.room.votes.getProposal(id)), 'the proposal')
    }
    t.alike(
      (await ana.room.votes.getProposals()).map((one) => one.id),
      [id]
    )
    const ballot = votes.TIME + id
    await ana.room.votes.vote(ballot, [2, 1, 0])
    await cris.room.votes.vote(ballot, [0, 2, 2])
    await bruno.room.votes.vote(ballot, [2, 2, 0])
    await until(async () => (await answers(ana, id)).voted === 3, 'three answers')
    const view = await answers(cris, id)
    t.alike(view.counts, [
      [1, 0, 2],
      [0, 1, 2],
      [2, 0, 1]
    ])
    t.alike(view.voters[1][2].sort(), [bruno.hex, cris.hex].sort())
    t.ok(view.everyone)

    // nobody but the organizer picks, and nobody else's meeting takes the proposal's id
    const meeting = votes.meetingFor(proposal, 1)
    const pick = (signer, room, slot, counted = []) =>
      signed('@capy/pick-time', 'pick', room, signer, { id, slot, counted })
    await append(ana, [
      signed('@capy/set-meeting', 'meeting', ana.room, ana.identity, { id, at: 1, data: meeting }),
      pick(ana.identity, ana.room, 1)
    ])
    await reached(everyone, ana)
    t.is(
      await bruno.room.meetings.getMeeting(id),
      null,
      'the owner’s meeting under that id: refused'
    )
    t.is(await bruno.room.votes.getPick(id), null)
    // the organizer's pick without its meeting, or for a time that isn't the meeting's
    await append(bruno, pick(bruno.identity, bruno.room, 1))
    await append(bruno, [
      signed('@capy/set-meeting', 'meeting', bruno.room, bruno.identity, {
        id,
        at: 1,
        data: votes.meetingFor(proposal, 0)
      }),
      pick(bruno.identity, bruno.room, 1),
      pick(bruno.identity, bruno.room, 7)
    ])
    await reached(everyone, bruno)
    t.is(await ana.room.votes.getPick(id), null, 'none of those picks counts')
    t.ok(await ana.room.meetings.getMeeting(id), 'his meeting is there')

    // the real pick: the meeting at that time, then the pick with the answers his device has
    await bruno.room.votes.pickTime(id, 1, votes.meetingFor(proposal, 1))
    for (const person of everyone) {
      await until(async () => !!(await person.room.votes.getPick(id)), 'picked')
      const made = meetingOf((await person.room.meetings.getMeeting(id)).data)
      t.is(made.date, '2030-03-05')
      t.is(made.time, '15:30')
      t.is(made.title, 'Planning')
      const after = await answers(person, id)
      t.is(after.closed.by, bruno.hex)
      t.is(after.closed.counted, 3)
    }
    await bruno.room.votes.pickTime(id, 0, votes.meetingFor(proposal, 0)) // one pick only
    await cris.room.votes.vote(ballot, [2, 2, 2]) // after the pick: not counted
    await reached(everyone, cris)
    t.is((await ana.room.votes.getPick(id)).slot, 1)
    t.alike((await answers(ana, id)).counts[2], [2, 0, 1])

    // a second proposal, called off by the owner
    const other = '000000000000002-bbbbbbbb'
    await cris.room.votes.propose(other, proposal)
    await until(async () => !!(await ana.room.votes.getProposal(other)), 'the second')
    await append(
      cris,
      signed('@capy/set-proposal', 'proposal', cris.room, cris.identity, {
        id: other,
        data: { ...PROPOSAL, title: 'Changed' }
      })
    )
    await ana.room.votes.closeBallot(votes.TIME + other)
    await until(async () => (await answers(cris, other)).closed !== null, 'called off')
    t.is(
      votes.proposalOf((await bruno.room.votes.getProposal(other)).data).title,
      'Planning',
      'the first copy stays'
    )
    await cris.room.votes.pickTime(other, 0, votes.meetingFor(proposal, 0))
    await reached(everyone, cris)
    t.is(await ana.room.votes.getPick(other), null, 'a called-off proposal takes no pick')
  }
)

test(
  'should keep each approval of a call’s minutes by the words it names',
  { timeout: 120000 },
  async (t) => {
    const everyone = await people(t, 3)
    const [ana, bruno, cris] = everyone
    const callId = '000000000000001-cccccccc'
    const first = await ana.room.calls.setMinutes({
      callId,
      model: 'm',
      minutes: { summary: 'One' }
    })
    await until(async () => !!(await cris.room.calls.getMinutes(callId)), 'the minutes')
    const digestOne = votes.minutesDigest(first)
    t.is(digestOne.byteLength, 32)
    await bruno.room.votes.approveMinutes(callId, digestOne)
    await cris.room.votes.approveMinutes(callId, digestOne)
    await until(
      async () => (await ana.room.votes.getApprovals(callId)).length === 2,
      'two approvals'
    )
    const members = await ana.room.votes.getMembersNow()
    t.alike(members, [ana.hex, bruno.hex, cris.hex].sort())
    let view = votes.approvalsView(
      await ana.room.votes.getApprovals(callId),
      b4a.toString(digestOne, 'hex'),
      members
    )
    t.alike(view.by, [bruno.hex, cris.hex].sort())
    t.alike(view.earlier, [])

    // the minutes change: those approvals are of an earlier version
    const second = await ana.room.calls.setMinutes({
      callId,
      model: 'm',
      minutes: { summary: 'Two' }
    })
    const digestTwo = b4a.toString(votes.minutesDigest(second), 'hex')
    await until(
      async () => (await bruno.room.calls.getMinutes(callId)).minutes.summary === 'Two',
      'v2'
    )
    await bruno.room.votes.approveMinutes(callId, votes.minutesDigest(second))
    await bruno.room.votes.approveMinutes(callId, votes.minutesDigest(second)) // the same once
    await until(async () => (await cris.room.votes.getApprovals(callId)).length === 3, 'his second')
    view = votes.approvalsView(await cris.room.votes.getApprovals(callId), digestTwo, members)
    t.alike(view.by, [bruno.hex])
    t.alike(view.earlier, [cris.hex], 'cris approved an earlier version')

    // an approval before the minutes it names is kept and counts once they are the call's
    const later = '000000000000002-dddddddd'
    const record = {
      callId: later,
      key: ana.identity.key,
      model: 'm',
      minutes: { summary: 'Soon' }
    }
    await cris.room.votes.approveMinutes(later, votes.minutesDigest(record))
    await reached(everyone, cris)
    await ana.room.calls.setMinutes({ callId: later, model: 'm', minutes: { summary: 'Soon' } })
    await until(async () => !!(await bruno.room.calls.getMinutes(later)), 'those minutes')
    const shown = b4a.toString(votes.minutesDigest(await bruno.room.calls.getMinutes(later)), 'hex')
    t.alike(votes.approvalsView(await bruno.room.votes.getApprovals(later), shown, members).by, [
      cris.hex
    ])

    // what doesn't count: a forged approval, another room's, one carried by someone else's device,
    // and anyone muted
    const outsider = await newIdentity()
    const approval = (signer, fields = {}) =>
      signed('@capy/approve-minutes', 'approval', bruno.room, signer, {
        callId,
        digest: votes.minutesDigest(second),
        ...fields
      })
    await append(bruno, [
      approval(outsider),
      approval(cris.identity), // carried by bruno's device
      Dispatch.encode('@capy/approve-minutes', {
        callId,
        digest: votes.minutesDigest(second),
        at: 1,
        key: bruno.identity.key,
        proof: b4a.alloc(64)
      }),
      Dispatch.encode('@capy/approve-minutes', {
        callId: 'x',
        digest: b4a.alloc(3),
        at: 1,
        key: bruno.identity.key,
        proof: b4a.alloc(64)
      })
    ])
    await ana.room.people.setMute(cris.identity.key, true)
    await append(cris, approval(cris.identity))
    await reached(everyone, ana)
    t.is((await ana.room.votes.getApprovals(callId)).length, 3, 'none of it counts')
    const now = await ana.room.votes.getMembersNow()
    t.alike(now, [ana.hex, bruno.hex].sort(), 'cris is muted')
    t.alike(
      votes.approvalsView(await ana.room.votes.getApprovals(callId), digestTwo, now).earlier,
      [],
      'nor shown'
    )
  }
)
