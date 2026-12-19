// Polls in the room (votes.js): a poll is a sealed message, each vote a signed record
// checked in every device's apply, and a close lists exactly the votes it counts. Peers here may
// run a modified app and append what an honest one never would
const RoomVotes = require('../workers/lib/room-votes')
const test = require('brittle')
const b4a = require('b4a')
const Corestore = require('corestore')
const Room = require('../workers/lib/room')
const Dispatch = require('../spec/dispatch')
const votes = require('../workers/lib/votes')
const limits = require('../workers/lib/limits')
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

// A room and the people in it: the first created it (and owns it), the others joined
async function people(t, count, swarms = null) {
  swarms = swarms || (await createSwarms(t, count))
  const all = []
  for (let i = 0; i < count; i++) all.push(await join(t, swarms[i], all[0]))
  all.swarms = swarms
  return all
}

async function join(t, swarm, owner = null) {
  const identity = await newIdentity()
  const invite = owner ? await owner.room.getInvite() : null
  const room = await openRoom(t, swarm, { invite, identity, name: 'Team' })
  if (!owner) {
    await room.people.setOwner()
    await room.details.addRoomInfo()
  }
  return { room, identity, hex: identity.hex }
}

async function reached(everyone, person) {
  const id = await person.room.messages.addMessage('marker', { at: Date.now() })
  for (const other of everyone) {
    await until(async () => !!(await other.room.getMessage(id)), 'the marker')
  }
}

async function state(person, id) {
  const room = person.room
  const message = await room.base.view.get('@capy/messages', { id })
  const ballot = votes.POLL + id
  return votes.ballotView(votes.pollBallot(message.info.poll), {
    votes: await room.votes.getVotes(ballot),
    close: await room.votes.getClose(ballot),
    eligible: await room.votes.getVoters(ballot),
    me: person.hex,
    roomKey: room.hex
  })
}

// A set-vote signed by `signer`, as a modified app may write one
function voteRecord(room, signer, fields, { roomKey = room.hex } = {}) {
  const data = { at: Date.now(), n: 1, choices: [0], ...fields, key: signer.key }
  data.proof = signer.sign(signable.vote(roomKey, data))
  return Dispatch.encode('@capy/set-vote', data)
}

function closeRecord(room, signer, fields) {
  const data = { at: Date.now(), counted: [], ...fields, key: signer.key }
  data.proof = signer.sign(signable.ballotClose(room.hex, data))
  return Dispatch.encode('@capy/close-ballot', data)
}

async function append(person, blocks) {
  await person.room.base.append(blocks)
  await person.room.base.update()
}

const POLL = { question: 'Lunch?', options: ['Pizza', 'Sushi', 'Tacos'] }

test(
  'should count named votes, the newest of each voter, and close with exactly the votes it lists',
  { timeout: 120000 },
  async (t) => {
    const everyone = await people(t, 3)
    const [ana, bruno, cris] = everyone
    const id = await ana.room.votes.addPoll(POLL)
    const ballot = votes.POLL + id
    for (const person of everyone) {
      await until(async () => !!(await person.room.getMessage(id))?.poll, 'the poll')
      const message = await person.room.getMessage(id)
      t.alike(message.poll, {
        question: 'Lunch?',
        options: POLL.options,
        multiple: false,
        closesAt: 0
      })
      t.ok(message.text.includes('vote in Capy 1.0.21 or later'), 'an older app reads what it is')
    }
    t.alike(await ana.room.votes.getRoomPolls(), [{ ballot, id, closesAt: 0 }])
    t.alike(await ana.room.votes.getRoomPolls('999'), [], 'none from a later id on')
    t.ok(await bruno.room.votes.mayVote(ballot))

    await bruno.room.votes.vote(ballot, [1])
    await cris.room.votes.vote(ballot, [2])
    await bruno.room.votes.vote(ballot, [0]) // he changes his vote: n 2
    for (const person of everyone) {
      await until(async () => (await state(person, id)).counts.join() === '1,0,1', 'the votes')
      const view = await state(person, id)
      t.alike(view.voters, [[bruno.hex], [], [cris.hex]], 'named')
      t.is(view.voted, 2)
      t.is(view.missing, 1, 'ana has not voted')
      t.absent(view.everyone)
      t.is(view.closed, null)
    }
    t.alike((await state(bruno, id)).mine, [0])
    t.is((await state(ana, id)).mine, null)
    await ana.room.votes.vote(ballot, [1])
    await until(async () => (await state(cris, id)).everyone, 'everyone voted')

    // cris takes his vote back: no vote of his counts
    await cris.room.votes.vote(ballot, [])
    await until(async () => (await state(ana, id)).voted === 2, 'taken back')

    // ana closes it with what her device has; nothing after it counts, nothing reopens it
    t.alike(await ana.room.votes.countedNow(ballot), [
      ...[
        [ana.hex, 1],
        [bruno.hex, 2],
        [cris.hex, 2]
      ].sort((a, b) => (a[0] < b[0] ? -1 : 1))
    ])
    await ana.room.votes.closeBallot(ballot)
    for (const person of everyone) {
      await until(async () => (await state(person, id)).closed !== null, 'closed')
      const view = await state(person, id)
      t.alike(view.counts, [1, 1, 0])
      t.is(view.closed.by, ana.hex)
      t.is(view.closed.counted, 3)
      t.is(view.missing, 0, 'closed: nothing missing')
      t.absent(view.everyone)
    }
    t.is((await state(bruno, id)).closed.yours, true, 'his vote is in it')
    t.is((await state(cris, id)).closed.yours, null, 'he took his back')
    await bruno.room.votes.vote(ballot, [2]) // after the close: not taken
    await ana.room.votes.closeBallot(ballot) // a second close changes nothing
    await reached(everyone, cris)
    for (const person of everyone) t.alike((await state(person, id)).counts, [1, 1, 0])
    t.is((await state(bruno, id)).closed.yours, false, 'his vote after the close isn’t counted')
    t.is((await ana.room.votes.getClose(ballot)).counted.length, 3, 'the first close stands')
  }
)

test(
  'should take votes only from who was in the room before the poll, and not muted, kept out or gone',
  { timeout: 120000 },
  async (t) => {
    const swarms = await createSwarms(t, 5)
    const everyone = await people(t, 3, swarms)
    const [ana, bruno, cris] = everyone
    const id = await ana.room.votes.addPoll({ ...POLL, multiple: true })
    const ballot = votes.POLL + id
    await until(async () => !!(await cris.room.getMessage(id)), 'the poll')
    const dani = await join(t, swarms[3], ana) // after the poll
    everyone.push(dani)
    await until(async () => !!(await dani.room.getMessage(id)), 'dani has it')
    t.absent(await dani.room.votes.mayVote(ballot), 'she came in after it was posted')
    await dani.room.votes.vote(ballot, [0])
    t.alike((await ana.room.votes.getVoters(ballot)).sort(), [ana.hex, bruno.hex, cris.hex].sort())

    // a second poll, posted after dani came: she may vote on that one
    const later = await ana.room.votes.addPoll({ question: 'Dessert?', options: ['Yes', 'No'] })
    await until(async () => !!(await dani.room.getMessage(later)), 'the second poll')
    t.ok(await dani.room.votes.mayVote(votes.POLL + later))
    await reached(everyone, ana) // everyone has both polls

    await bruno.room.votes.vote(ballot, [0, 2])
    await cris.room.votes.vote(ballot, [1])
    // a marker from each voter: once every device has it, it has that voter's vote before it
    await reached(everyone, bruno)
    await reached(everyone, cris)
    for (const person of everyone) t.alike((await state(person, id)).counts, [1, 1, 1])

    // cris is muted: his vote no longer counts, and a close that lists it counts for nothing
    const stale = await ana.room.votes.countedNow(ballot)
    await ana.room.people.setMute(cris.identity.key, true)
    await until(async () => (await state(bruno, id)).voted === 1, 'muted: his vote is out')
    t.absent(await cris.room.votes.mayVote(ballot))
    await append(ana, closeRecord(ana.room, ana.identity, { ballot, counted: stale }))
    await reached(everyone, bruno)
    t.is(await ana.room.votes.getClose(ballot), null, 'a close that lists him counts for nothing')
    t.absent(
      (await ana.room.votes.countedNow(ballot)).some(([voter]) => voter === cris.hex),
      'her device leaves him out'
    )
    await append(cris, voteRecord(cris.room, cris.identity, { ballot, n: 2, choices: [2] }))
    await ana.room.votes.closeBallot(ballot)
    await until(async () => (await state(dani, id)).closed !== null, 'closed')
    t.alike((await state(dani, id)).counts, [1, 0, 1])

    // bruno leaves: his votes stop counting on the open poll
    await bruno.room.votes.vote(votes.POLL + later, [0])
    await until(async () => (await state(ana, later)).voted === 1, 'his vote')
    await bruno.room.people.leave()
    await until(async () => (await state(ana, later)).voted === 0, 'gone: out')
    t.absent(await bruno.room.votes.mayVote(votes.POLL + later))
  }
)

test('should refuse what a modified app writes', { timeout: 120000 }, async (t) => {
  const everyone = await people(t, 3)
  const [ana, bruno, cris] = everyone
  const id = await ana.room.votes.addPoll(POLL)
  const ballot = votes.POLL + id
  const other = await ana.room.votes.addPoll({ question: 'Other?', options: ['A', 'B'] })
  await reached(everyone, ana)
  const outsider = await newIdentity()
  await append(bruno, [
    // forged: signed by another identity than it names
    Dispatch.encode('@capy/set-vote', {
      ballot,
      choices: [0],
      n: 1,
      at: 1,
      key: bruno.identity.key,
      proof: cris.identity.sign(
        signable.vote(bruno.room.hex, { ballot, n: 1, at: 1, choices: [0] })
      )
    }),
    voteRecord(bruno.room, bruno.identity, { ballot, choices: [3] }), // no such option
    voteRecord(bruno.room, bruno.identity, { ballot, choices: [0, 1] }), // two on a one-answer poll
    voteRecord(bruno.room, bruno.identity, { ballot, n: limits.COUNT.votesPerBallot + 1 }),
    voteRecord(bruno.room, bruno.identity, { ballot }, { roomKey: 'ab'.repeat(32) }), // another room's
    voteRecord(bruno.room, bruno.identity, { ballot: 'poll/000000000000001-aaaaaaaa' }), // none
    voteRecord(bruno.room, outsider, { ballot }), // never in the room
    voteRecord(bruno.room, cris.identity, { ballot }), // cris's, carried by bruno's device
    closeRecord(bruno.room, bruno.identity, { ballot }), // not its author, owner or an admin
    Dispatch.encode('@capy/set-vote', {
      ballot: 'poll/x',
      choices: [],
      n: 1,
      at: 1,
      key: bruno.identity.key,
      proof: b4a.alloc(64)
    })
  ])
  await reached(everyone, bruno)
  for (const person of everyone) {
    t.is((await person.room.votes.getVotes(ballot)).length, 0, 'none of it counts')
    t.is(await person.room.votes.getClose(ballot), null)
  }

  // a vote moved to another poll: the signature names its ballot
  const signed = { ballot, choices: [1], n: 1, at: 5, key: bruno.identity.key }
  signed.proof = bruno.identity.sign(signable.vote(bruno.room.hex, signed))
  await append(bruno, [
    Dispatch.encode('@capy/set-vote', signed),
    Dispatch.encode('@capy/set-vote', { ...signed, ballot: votes.POLL + other })
  ])
  await reached(everyone, cris)
  t.is((await cris.room.votes.getVotes(ballot)).length, 1)
  t.is((await cris.room.votes.getVotes(votes.POLL + other)).length, 0, 'not on the other poll')

  // an older vote written again changes nothing: the newest is the highest n
  await bruno.room.votes.vote(ballot, [2]) // n 2
  await append(cris, Dispatch.encode('@capy/set-vote', signed)) // n 1 again, by anyone
  await reached(everyone, ana)
  for (const person of everyone) t.alike((await state(person, id)).counts, [0, 0, 1])

  // a close that lists a vote nobody wrote counts for nothing
  await append(ana, closeRecord(ana.room, ana.identity, { ballot, counted: [[bruno.hex, 9]] }))
  await append(ana, closeRecord(ana.room, ana.identity, { ballot, counted: [[outsider.hex, 1]] }))
  await reached(everyone, ana)
  t.is(await ana.room.votes.getClose(ballot), null)

  // two versions with the same n (two of bruno's devices at once): the smaller signed bytes win,
  // whatever came first, on every device
  const twin = (choices) => {
    const data = { ballot, choices, n: 3, at: 7, key: bruno.identity.key }
    data.proof = bruno.identity.sign(signable.vote(bruno.room.hex, data))
    return data
  }
  const [a, z] = [twin([0]), twin([1])].sort((x, y) =>
    signable.vote(bruno.room.hex, x) < signable.vote(bruno.room.hex, y) ? -1 : 1
  )
  await append(bruno, [Dispatch.encode('@capy/set-vote', z), Dispatch.encode('@capy/set-vote', a)])
  await append(bruno, Dispatch.encode('@capy/set-vote', z))
  await reached(everyone, bruno)
  for (const person of everyone) {
    const kept = (await person.room.votes.getVotes(ballot)).find((vote) => vote.n === 3)
    t.alike(kept.choices, a.choices, 'the smaller one')
  }

  // the author closes; a vote after the close that the close doesn't list doesn't count
  await ana.room.votes.closeBallot(ballot)
  await until(async () => (await state(cris, id)).closed !== null, 'closed')
  await append(bruno, voteRecord(bruno.room, bruno.identity, { ballot, n: 4, choices: [1], at: 1 }))
  await reached(everyone, bruno)
  for (const person of everyone) {
    t.alike((await state(person, id)).counts, a.choices[0] === 0 ? [1, 0, 0] : [0, 1, 0])
  }

  // a poll in a message that isn't sealed is no message at all
  const plain = {
    id: '000000000000009-abcdabcd',
    text: 'Vote!',
    info: { at: 9, poll: { options: 2, multiple: false, closesAt: 0 } },
    proof: null,
    box: null
  }
  await append(bruno, Dispatch.encode('@capy/add-message', plain))
  await reached(everyone, bruno)
  t.is(await ana.room.getMessage(plain.id), null)

  // a poll message that isn't one, or comes in a secure room's shape, is no poll
  t.absent(
    votes.isPollMessage({ info: { poll: { options: 2, multiple: false, closesAt: 0 } }, box: null })
  )
  t.absent(
    votes.isPollMessage({
      info: { poll: { options: 2, multiple: false, closesAt: 0 }, sticker: 'hi' },
      box: b4a.alloc(1)
    })
  )
  t.absent(
    votes.isPollMessage({
      info: { poll: { options: 1, multiple: false, closesAt: 0 } },
      box: b4a.alloc(1)
    })
  )
})

test(
  'should drop a deleted poll’s votes from the view, and shred its question and options',
  { timeout: 120000 },
  async (t) => {
    const everyone = await people(t, 2)
    const [ana, bruno] = everyone
    const id = await ana.room.votes.addPoll(POLL)
    const ballot = votes.POLL + id
    await until(async () => !!(await bruno.room.getMessage(id)), 'the poll')
    await bruno.room.votes.vote(ballot, [2])
    await until(async () => (await ana.room.votes.getVotes(ballot)).length === 1, 'his vote')
    await ana.room.edits.deleteMessage(id)
    for (const person of everyone) {
      await until(async () => (await person.room.getMessage(id)).deleted, 'deleted')
      await person.room.messageKeys.settled()
      t.is((await person.room.votes.getVotes(ballot)).length, 0, 'its votes left the view')
      t.alike(await person.room.votes.getRoomPolls(), [])
      t.absent(person.room.keys.has(id), 'its key is gone')
    }
    await bruno.room.votes.vote(ballot, [1]).catch(noop)
    await append(ana, closeRecord(ana.room, ana.identity, { ballot }))
    await reached(everyone, ana)
    t.is(
      (await ana.room.votes.getVotes(ballot)).length,
      0,
      'a vote on a deleted poll counts for nothing'
    )
    t.is(await ana.room.votes.getClose(ballot), null)
  }
)

test(
  'should count what the close lists, wherever a vote it leaves out lands in the log',
  { timeout: 120000 },
  async (t) => {
    const everyone = await people(t, 3)
    const [ana, bruno, cris] = everyone
    const id = await ana.room.votes.addPoll(POLL)
    const ballot = votes.POLL + id
    await reached(everyone, ana)
    await bruno.room.votes.vote(ballot, [0])
    await cris.room.votes.vote(ballot, [2])
    await reached(everyone, cris)
    // bruno changes his vote while ana's device still had only his first one: her close lists that
    const listed = [
      [bruno.hex, 1],
      [cris.hex, 1]
    ].sort((a, b) => (a[0] < b[0] ? -1 : 1))
    await bruno.room.votes.vote(ballot, [1])
    await append(ana, closeRecord(ana.room, ana.identity, { ballot, counted: listed }))
    await reached(everyone, ana)
    for (const person of everyone) {
      await until(async () => (await state(person, id)).closed !== null, 'closed')
      t.alike((await state(person, id)).counts, [1, 0, 1], 'his first vote, as the close lists it')
    }
    t.is((await state(bruno, id)).closed.yours, false, 'his newest vote wasn’t counted')
    t.is((await state(cris, id)).closed.yours, true)
    t.is((await state(ana, id)).closed.yours, null, 'she hadn’t voted')
  }
)

test('should keep polls out of a secure room', async (t) => {
  await t.exception(
    RoomVotes.prototype.addPoll.call({ room: { secure: true } }, POLL),
    /A secure room has no polls/
  )
  t.absent(
    await RoomVotes.prototype.mayVote.call({ room: { identity: null } }, 'poll/x'),
    'nobody without an identity'
  )
  t.is(Object.getOwnPropertyDescriptor(Room.prototype, 'me').get.call({ identity: null }), null)
})
