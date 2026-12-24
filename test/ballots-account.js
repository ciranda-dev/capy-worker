const { performance } = require('perf_hooks')
const test = require('brittle')
const b4a = require('b4a')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const createIPCHandler = require('../workers/lib/ipc')
const votes = require('../workers/lib/votes')
const limits = require('../workers/lib/limits')
const fs = require('fs')
const path = require('path')
const { Calendars } = require('../workers/lib/calendars')
const { createSwarms, newIdentity, storage } = require('./helpers')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const noop = () => {}

async function until(fn, what = 'it') {
  const start = performance.now()
  while (!(await fn())) {
    if (performance.now() - start > 60000) throw new Error('timed out waiting for ' + what)
    await sleep(20)
  }
}

function replicate(swarm, store) {
  const onconnection = (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  }
  for (const connection of swarm.connections) onconnection(connection)
  swarm.on('connection', onconnection)
}

async function openAccount(t, swarm, { identity, secureDir = null } = {}) {
  const dir = await storage(t)
  const store = new Corestore(dir)
  replicate(swarm, store)
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    secureDir,
    keysDir: dir + '-keys',
    clearedDir: dir + '-cleared'
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return account
}

async function threeAccounts(t, { secureDir = null } = {}) {
  const swarms = await createSwarms(t, 4)
  const ids = []
  for (let i = 0; i < 3; i++) ids.push(await newIdentity())
  const accounts = []
  for (let i = 0; i < 3; i++) {
    accounts.push(await openAccount(t, swarms[i], { identity: ids[i], secureDir }))
  }
  const names = ['ana', 'bruno', 'cris']
  for (let i = 0; i < 3; i++) {
    await accounts[i].roomList.setProfile({ name: names[i], look: i, status: '' })
  }
  const roomA = await accounts[0].roomList.addRoom('Team', { at: 1 })
  const invite = (await accounts[0].roomList.getRooms())[0].invite
  const rooms = [roomA]
  for (let i = 1; i < 3; i++) rooms.push(await accounts[i].roomList.joinRoom(invite))
  for (let i = 0; i < 3; i++) {
    await until(
      async () => (await accounts[i].members.getMembers(rooms[i])).length === 3,
      'members'
    )
    await until(() => accounts[i]._live.get(rooms[i]).owner === ids[0].hex, 'the owner')
  }
  return { accounts, rooms, ids, swarms }
}

function pipe(account) {
  const sent = []
  const handler = createIPCHandler({
    session: { requireAccount: () => account },
    write: (data) => sent.push(JSON.parse(data))
  })
  const send = async (message) => {
    sent.length = 0
    await handler(JSON.stringify(message))
    return sent[0] || null
  }
  return send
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

test(
  'should run a poll in the room from the pipe, and say what changed',
  { timeout: 120000 },
  async (t) => {
    const { accounts, rooms, ids, swarms } = await threeAccounts(t)
    const [ana, bruno, cris] = accounts
    const [roomA, roomB, roomC] = rooms
    const [idA, idB, idC] = ids
    const fromAna = pipe(ana)
    const fromBruno = pipe(bruno)
    const fromCris = pipe(cris)

    const pushed = []
    bruno.on('room-polls', (roomId, polls) => pushed.push(polls))
    const added = await fromAna({
      type: 'add-room-poll',
      roomId: roomA,
      ref: 'p1',
      poll: { question: 'Lunch?', options: ['Pizza', 'Sushi'], closesAt: Date.now() + 60000 }
    })
    t.is(added.type, 'room-poll-added')
    t.is(added.ref, 'p1')
    const id = added.messageId
    await until(async () => (await bruno.ballots.getRoomPolls(roomB))[id], 'bruno sees the poll')
    await until(async () => (await cris.ballots.getRoomPolls(roomC))[id], 'cris sees the poll')
    const shown = async () =>
      (await bruno.messages.getOlder(roomB, 'z')).find((one) => one.id === id && one.poll)
    await until(shown, 'and its message')
    const message = await shown()
    t.is(message.poll.question, 'Lunch?')
    t.alike(message.poll.options, ['Pizza', 'Sushi'])
    t.ok(message.poll.closesAt > Date.now(), 'its close time, a reminder')

    t.is(
      await fromBruno({ type: 'vote-room-poll', roomId: roomB, messageId: id, choices: [1] }),
      null
    )
    t.is(
      await fromCris({ type: 'vote-room-poll', roomId: roomC, messageId: id, choices: [0] }),
      null
    )
    await until(async () => (await ana.ballots.getRoomPolls(roomA))[id].voted === 2, 'two votes')
    const polls = await fromAna({ type: 'get-room-polls', roomId: roomA })
    t.is(polls.type, 'room-polls')
    const view = polls.polls[id]
    t.alike(view.counts, [1, 1])
    t.alike(view.voters, [[idC.hex], [idB.hex]])
    t.is(view.missing, 1, 'ana hasn’t voted')
    t.ok(view.mayClose, 'its author may close it')
    t.absent((await bruno.ballots.getRoomPolls(roomB))[id].mayClose, 'bruno may not')
    await until(() => pushed.some((one) => one[id]?.voted === 2), 'pushed to bruno')

    const refused = async (from, message, error) => {
      const answer = await from(message)
      t.is(answer.type, 'error')
      t.ok(error.test(answer.message), answer.message)
    }
    await refused(
      fromBruno,
      { type: 'vote-room-poll', roomId: roomB, messageId: id, choices: [5] },
      /Those aren’t answers this takes/
    )
    await refused(
      fromBruno,
      { type: 'vote-room-poll', roomId: roomB, messageId: id, choices: 'all' },
      /choices must be a list/
    )
    await refused(
      fromBruno,
      { type: 'vote-room-poll', roomId: roomB, messageId: 'x', choices: [0] },
      /messageId must be a message id/
    )
    await refused(
      fromBruno,
      {
        type: 'vote-room-poll',
        roomId: roomB,
        messageId: '000000000000001-aaaaaaaa',
        choices: [0]
      },
      /That poll isn’t here/
    )
    await refused(
      fromBruno,
      { type: 'close-room-poll', roomId: roomB, messageId: id },
      /Only its author, the room’s owner or an admin/
    )
    await refused(
      fromAna,
      { type: 'add-room-poll', roomId: roomA, poll: { question: 'Q', options: ['A'] } },
      /A poll has 2 to 10 options/
    )

    const per = limits.COUNT.votesPerBallot
    limits.COUNT.votesPerBallot = 1
    await refused(
      fromBruno,
      { type: 'vote-room-poll', roomId: roomB, messageId: id, choices: [0] },
      /You can’t change this vote again/
    )
    limits.COUNT.votesPerBallot = per

    await fromAna({ type: 'close-room-poll', roomId: roomA, messageId: id })
    for (const [account, roomId] of [
      [ana, roomA],
      [bruno, roomB],
      [cris, roomC]
    ]) {
      await until(
        async () => (await account.ballots.getRoomPolls(roomId))[id].closed !== null,
        'closed'
      )
      const closed = (await account.ballots.getRoomPolls(roomId))[id]
      t.is(closed.closed.by, idA.hex)
      t.is(closed.closed.counted, 2)
      t.absent(closed.mayClose)
    }
    t.is((await bruno.ballots.getRoomPolls(roomB))[id].closed.yours, true)
    await refused(
      fromBruno,
      { type: 'vote-room-poll', roomId: roomB, messageId: id, choices: [0] },
      /This is closed/
    )
    await refused(
      fromAna,
      { type: 'close-room-poll', roomId: roomA, messageId: id },
      /This is closed/
    )

    const second = await ana.ballots.addRoomPoll(roomA, {
      question: 'Again?',
      options: ['Yes', 'No'],
      multiple: true
    })
    await until(async () => (await cris.ballots.getRoomPolls(roomC))[second], 'the second poll')
    await fromCris({ type: 'vote-room-poll', roomId: roomC, messageId: second, choices: [1, 0] })
    await until(
      async () => (await ana.ballots.getRoomPolls(roomA))[second].voted === 1,
      'his vote, sorted'
    )
    t.alike((await ana.ballots.getRoomPolls(roomA))[second].voters, [[idC.hex], [idC.hex]])
    await ana.members.setMuted(roomA, idC.hex, true)
    await until(
      async () => (await ana.ballots.getRoomPolls(roomA))[second].voted === 0,
      'muted: out'
    )
    await until(
      async () => (await cris.ballots.getRoomPolls(roomC))[second].voted === 0,
      'on his too'
    )
    await refused(
      fromCris,
      { type: 'vote-room-poll', roomId: roomC, messageId: second, choices: [0] },
      /You’re muted in this room/
    )

    await ana.members.setRole(roomA, idB.hex, 'admin')
    await until(
      async () => (await bruno.ballots.getRoomPolls(roomB))[second].mayClose,
      'bruno may close'
    )
    await bruno.ballots.closeRoomPoll(roomB, second)
    await until(
      async () => (await ana.ballots.getRoomPolls(roomA))[second].closed?.by === idB.hex,
      'by bruno'
    )

    const third = await ana.ballots.addRoomPoll(roomA, {
      question: 'Third?',
      options: ['Yes', 'No']
    })
    const dani = await openAccount(t, swarms[3], { identity: await newIdentity() })
    const roomD = await dani.roomList.joinRoom((await ana.roomList.getRooms())[0].invite)
    await until(async () => (await dani.ballots.getRoomPolls(roomD))[third], 'dani has the polls')
    await refused(
      pipe(dani),
      { type: 'vote-room-poll', roomId: roomD, messageId: third, choices: [0] },
      /Only people who were in the room when it was posted can vote/
    )

    await ana.roomOpen
      ._room(roomA)
      .messages.addMessage('Proposed', { at: Date.now(), proposal: { id: 'nope' } })
    await until(
      async () => (await ana.messages.getOlder(roomA, 'z')).some((one) => one.text === 'Proposed'),
      'it'
    )
    t.is(
      (await ana.messages.getOlder(roomA, 'z')).find((one) => one.text === 'Proposed').proposal,
      null
    )
    await refused(
      fromAna,
      { type: 'vote-room-poll', roomId: 'nope', messageId: second, choices: [0] },
      /./
    )
  }
)

test('should find a time and approve the minutes from the pipe', { timeout: 120000 }, async (t) => {
  const { accounts, rooms, ids } = await threeAccounts(t)
  const [ana, bruno, cris] = accounts
  const [roomA, roomB, roomC] = rooms
  const [idA, idB] = ids
  const fromAna = pipe(ana)
  const fromBruno = pipe(bruno)
  const fromCris = pipe(cris)
  const refused = async (from, message, error) => {
    const answer = await from(message)
    t.is(answer.type, 'error')
    t.ok(error.test(answer.message), answer.message)
  }

  const proposed = await fromBruno({
    type: 'propose-times',
    roomId: roomB,
    ref: 'f1',
    proposal: PROPOSAL
  })
  t.is(proposed.type, 'times-proposed')
  t.is(proposed.ref, 'f1')
  const id = proposed.proposalId
  await until(async () => (await ana.ballots.getProposals(roomA)).length === 1, 'the proposal')
  await until(async () => (await cris.ballots.getProposals(roomC)).length === 1, 'cris has it')
  // its line shows as it lands, its words once its key opens them
  const cardOf = async () =>
    (await ana.messages.getOlder(roomA, 'z')).find((one) => one.proposal && one.text)
  await until(cardOf, 'its line in the history')
  const card = await cardOf()
  t.alike(card.proposal, { id }, 'the history says it was proposed')
  t.ok(card.text.includes('Planning'))
  t.is(
    await fromAna({ type: 'answer-times', roomId: roomA, proposalId: id, answers: ['yes', 'no'] }),
    null
  )
  const answered = await fromCris({
    type: 'answer-times',
    roomId: roomC,
    proposalId: id,
    answers: ['if-needed', 'yes']
  })
  t.is(answered, null)
  await until(
    async () => (await bruno.ballots.getProposals(roomB))[0].answers.voted === 2,
    'answers'
  )
  const list = await fromBruno({ type: 'get-proposals', roomId: roomB })
  const one = list.proposals[0]
  t.is(one.organizer, idB.hex)
  t.is(one.title, 'Planning')
  t.alike(one.answers.counts, [
    [0, 1, 1],
    [1, 0, 1]
  ])
  t.ok(one.mayPick)
  t.ok(one.mayCancel)
  t.is(one.picked, null)
  t.absent((await ana.ballots.getProposals(roomA))[0].mayPick, 'only the organizer picks')

  await refused(
    fromAna,
    { type: 'answer-times', roomId: roomA, proposalId: id, answers: 'yes' },
    /answers must be a list/
  )
  await refused(
    fromAna,
    { type: 'answer-times', roomId: roomA, proposalId: id, answers: ['maybe', 'no'] },
    /Each answer must be yes, if-needed or no/
  )
  await refused(
    fromAna,
    { type: 'answer-times', roomId: roomA, proposalId: id, answers: ['yes'] },
    /Those aren’t answers this takes/
  )
  await refused(
    fromAna,
    { type: 'answer-times', roomId: roomA, proposalId: 'x', answers: [] },
    /proposalId must be a proposal’s id/
  )
  await refused(
    fromAna,
    { type: 'answer-times', roomId: roomA, proposalId: '000000000000001-aaaaaaaa', answers: [] },
    /Those times aren’t here/
  )
  await refused(
    fromAna,
    { type: 'pick-time', roomId: roomA, proposalId: id, slot: 0 },
    /Only the person who proposed these times can pick one/
  )
  await refused(
    fromBruno,
    { type: 'pick-time', roomId: roomB, proposalId: id, slot: 2 },
    /slot must be one of the times proposed/
  )
  await refused(
    fromBruno,
    { type: 'propose-times', roomId: roomB, proposal: { ...PROPOSAL, tz: 'Nowhere/Here' } },
    /tz must be a time zone/
  )
  await refused(
    fromCris,
    { type: 'cancel-proposal', roomId: roomC, proposalId: id },
    /Only its author, the room’s owner or an admin/
  )

  const picked = await fromBruno({
    type: 'pick-time',
    roomId: roomB,
    proposalId: id,
    slot: 1,
    ref: 'k'
  })
  t.is(picked.type, 'time-picked')
  t.is(picked.meetingId, id)
  await until(
    async () => (await ana.meetings.getMeetings(roomA)).some((m) => m.id === id),
    'the meeting'
  )
  const meeting = (await ana.meetings.getMeetings(roomA)).find((m) => m.id === id)
  t.is(meeting.date, '2030-01-02')
  await until(async () => (await ana.ballots.getProposals(roomA))[0].picked === 1, 'picked')
  const after = (await ana.ballots.getProposals(roomA))[0]
  t.is(after.answers.closed.by, idB.hex)
  t.absent(after.mayCancel)
  await refused(
    fromBruno,
    { type: 'pick-time', roomId: roomB, proposalId: id, slot: 0 },
    /These times are closed/
  )
  await refused(
    fromAna,
    { type: 'cancel-proposal', roomId: roomA, proposalId: id },
    /This is closed/
  )

  const other = await bruno.ballots.proposeTimes(roomB, PROPOSAL)
  await until(async () => (await ana.ballots.getProposals(roomA)).length === 2, 'the second')
  await fromAna({ type: 'cancel-proposal', roomId: roomA, proposalId: other })
  await until(
    async () =>
      (await bruno.ballots.getProposals(roomB)).find((p) => p.id === other).answers.closed,
    'called off'
  )

  const callId = '000000000000001-cccccccc'
  await ana.tasks.setMinutes(roomA, { callId, model: 'm', minutes: { summary: 'One' } })
  await until(async () => (await bruno.history.getNotes(roomB, callId)).minutes, 'the minutes')
  const notes = await bruno.history.getNotes(roomB, callId)
  t.is(notes.minutes.digest.length, 64)
  t.alike(notes.minutes.approvedBy, [])
  t.ok(notes.minutes.mayApprove)
  await refused(
    fromBruno,
    { type: 'approve-minutes', roomId: roomB, callId, digest: 'ab' },
    /digest must be the minutes’ digest/
  )
  await refused(
    fromBruno,
    { type: 'approve-minutes', roomId: roomB, callId: 'x', digest: notes.minutes.digest },
    /callId must be a call id/
  )
  await refused(
    fromBruno,
    { type: 'approve-minutes', roomId: roomB, callId, digest: 'ab'.repeat(32) },
    /The minutes changed/
  )
  await refused(
    fromBruno,
    {
      type: 'approve-minutes',
      roomId: roomB,
      callId: '000000000000002-cccccccc',
      digest: notes.minutes.digest
    },
    /This call has no shared minutes/
  )
  const approvalsPushed = []
  ana.on('approvals', (roomId, approvals) => approvalsPushed.push(approvals))
  await fromBruno({ type: 'approve-minutes', roomId: roomB, callId, digest: notes.minutes.digest })
  await fromBruno({ type: 'approve-minutes', roomId: roomB, callId, digest: notes.minutes.digest })
  await until(
    async () => (await ana.history.getNotes(roomA, callId)).minutes.approvedBy.length === 1,
    'approved'
  )
  t.alike((await ana.history.getNotes(roomA, callId)).minutes.approvedBy, [idB.hex])
  const approvals = await fromAna({ type: 'get-approvals', roomId: roomA })
  t.alike(approvals.approvals[callId].by, [idB.hex])
  await until(() => approvalsPushed.some((one) => one[callId]?.by.length === 1), 'pushed')
  await ana.tasks.setMinutes(roomA, { callId, model: 'm', minutes: { summary: 'Two' } })
  await until(
    async () => (await ana.ballots.getApprovals(roomA))[callId].earlier.length === 1,
    'earlier'
  )
  t.alike((await ana.ballots.getApprovals(roomA))[callId].by, [])
  t.ok(idA)
})

test(
  'should answer proposed times from a calendar on this device',
  { timeout: 120000 },
  async (t) => {
    const { accounts, rooms } = await threeAccounts(t)
    const [ana, bruno] = accounts
    const [roomA, roomB] = rooms
    const dir = await t.tmp()
    const calendars = new Calendars(path.join(dir, 'calendars'))
    const sent = []
    const handler = createIPCHandler({
      session: { requireAccount: () => ana, calendars: () => calendars, checkCalendar() {} },
      write: (data) => sent.push(JSON.parse(data))
    })
    const fromAna = async (message) => {
      sent.length = 0
      await handler(JSON.stringify(message))
      return [...sent]
    }
    const file = path.join(dir, 'work.ics')
    await fs.promises.writeFile(
      file,
      [
        'BEGIN:VCALENDAR',
        'X-WR-CALNAME:Work',
        'BEGIN:VEVENT',
        'DTSTART:20300101T100000Z',
        'DURATION:PT1H',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'DTSTART:20300102T111500Z',
        'DURATION:PT45M',
        'STATUS:TENTATIVE',
        'END:VEVENT',
        'END:VCALENDAR'
      ].join('\r\n')
    )
    const { proposalId } = await pipe(bruno)({
      type: 'propose-times',
      roomId: roomB,
      proposal: PROPOSAL
    })
    await until(async () => (await ana.ballots.getProposals(roomA)).length === 1, 'the proposal')

    const ask = { type: 'answer-from-calendar', roomId: roomA, proposalId, ref: 'a1' }
    const [none] = await fromAna(ask)
    t.is(none.type, 'error')
    t.is(none.message, 'Import a calendar first')
    t.alike(await fromAna({ type: 'get-calendars' }), [
      { type: 'calendars', locked: false, calendars: [] }
    ])
    const [imported, listed] = await fromAna({
      type: 'import-calendar',
      file,
      tz: 'Europe/Lisbon',
      ref: 'c1'
    })
    t.is(imported.type, 'calendar-imported')
    t.is(imported.ref, 'c1')
    t.is(imported.calendar.name, 'Work')
    t.is(imported.calendar.events, 2)
    const { replaced, ...calendar } = imported.calendar
    t.is(replaced, false)
    t.alike(listed, { type: 'calendars', locked: false, calendars: [calendar] })

    t.alike(await fromAna(ask), [
      {
        type: 'calendar-answered',
        roomId: roomA,
        ref: 'a1',
        proposalId,
        answers: ['no', 'if-needed']
      }
    ])
    await until(
      async () => (await bruno.ballots.getProposals(roomB))[0].answers.voted === 1,
      'the answers'
    )
    t.alike(
      (await bruno.ballots.getProposals(roomB))[0].answers.counts,
      [
        [1, 0, 0],
        [0, 1, 0]
      ],
      'only the answers reach the room'
    )
    const [wrong] = await fromAna({ ...ask, proposalId: 'x' })
    t.ok(/proposalId must be a proposal’s id/.test(wrong.message))

    t.alike(await fromAna({ type: 'remove-calendar', id: imported.calendar.id }), [
      { type: 'calendars', locked: false, calendars: [] }
    ])
  }
)

test('should keep polls, proposals and approvals out of a secure room, and need an identity', async (t) => {
  const secureDir = await t.tmp()
  const swarms = await createSwarms(t, 1)
  const ana = await openAccount(t, swarms[0], { identity: await newIdentity(), secureDir })
  const roomId = await ana.roomList.addRoom('Secret', { at: 1 }, { secure: true })
  const fromAna = pipe(ana)
  for (const message of [
    { type: 'add-room-poll', roomId, poll: { question: 'Q', options: ['A', 'B'] } },
    { type: 'vote-room-poll', roomId, messageId: '000000000000001-aaaaaaaa', choices: [0] },
    { type: 'propose-times', roomId, proposal: PROPOSAL },
    { type: 'approve-minutes', roomId, callId: '000000000000001-aaaaaaaa', digest: 'ab'.repeat(32) }
  ]) {
    const answer = await fromAna(message)
    t.ok(/A secure room has no polls, meetings or minutes/.test(answer.message), message.type)
  }
  t.alike((await fromAna({ type: 'get-room-polls', roomId })).polls, {})
  t.alike((await fromAna({ type: 'get-proposals', roomId })).proposals, [])
  t.alike((await fromAna({ type: 'get-approvals', roomId })).approvals, {})

  const nobody = await openAccount(t, swarms[0], { identity: null })
  const open = await nobody.roomList.addRoom('Open', { at: 1 })
  await t.exception(
    nobody.ballots.addRoomPoll(open, { question: 'Q', options: ['A', 'B'] }),
    /Voting needs an identity/
  )
  t.alike(await nobody.ballots.getRoomPolls(open), {}, 'nothing in the view yet')
  t.ok(
    b4a.isBuffer(votes.minutesDigest({ callId: 'c', key: b4a.alloc(32), model: '', minutes: {} }))
  )
})
