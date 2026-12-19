// Polls in the room, find a time and approving the minutes: what votes.js reads of a
// record or of the window, before any room is involved
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const votes = require('../workers/lib/votes')
const { signable } = require('../workers/lib/identity')
const { COUNT, TEXT } = require('../workers/lib/limits')

const key = crypto.randomBytes(32)
const proof = crypto.randomBytes(64)
const ID = '000000000000001-aaaaaaaa'
const VOTER = 'ab'.repeat(32)

const PROPOSAL = {
  title: 'Planning',
  tz: 'Europe/Lisbon',
  minutes: 30,
  slots: [
    { date: '2030-01-01', time: '10:00' },
    { date: '2030-01-02', time: '11:00' }
  ]
}

test('the records’ shapes', (t) => {
  const vote = { ballot: 'poll/' + ID, choices: [0], n: 1, at: 1, key, proof }
  t.ok(votes.shape.vote(vote))
  t.ok(votes.shape.vote({ ...vote, ballot: 'time/' + ID, choices: [] }))
  t.absent(votes.shape.vote({ ...vote, ballot: 'call/' + ID }))
  t.absent(votes.shape.vote({ ...vote, choices: 'all' }))
  t.absent(votes.shape.vote({ ...vote, choices: new Array(11).fill(0) }))
  t.absent(votes.shape.vote({ ...vote, n: 0 }))
  t.absent(votes.shape.vote({ ...vote, n: COUNT.votesPerBallot + 1 }))
  t.absent(votes.shape.vote({ ...vote, n: 1.5 }))
  t.absent(votes.shape.vote({ ...vote, at: -1 }))
  t.absent(votes.shape.vote({ ...vote, key: crypto.randomBytes(31) }))
  t.absent(votes.shape.vote({ ...vote, proof: b4a.alloc(0) }))
  t.absent(votes.shape.vote({ ...vote, proof: b4a.alloc(5000) }))
  const close = { ballot: 'poll/' + ID, counted: [[VOTER, 2]], at: 1, key, proof }
  t.ok(votes.shape.close(close))
  t.absent(votes.shape.close({ ...close, counted: [['Bruno', 2]] }), 'an identity as hex')
  t.absent(votes.shape.close({ ...close, counted: [[VOTER, 0]] }))
  t.absent(votes.shape.close({ ...close, counted: {} }))
  t.ok(votes.shape.proposal({ id: ID, data: PROPOSAL, at: 1, key, proof }))
  t.absent(votes.shape.proposal({ id: ID, data: { ...PROPOSAL, slots: [] }, at: 1, key, proof }))
  const pick = { id: ID, slot: 1, counted: [], at: 1, key, proof }
  t.ok(votes.shape.pick(pick))
  t.absent(votes.shape.pick({ ...pick, slot: COUNT.proposalSlotsMax }))
  t.absent(votes.shape.pick({ ...pick, slot: -1 }))
  t.absent(votes.shape.pick({ ...pick, counted: 'x' }))
  const approval = { callId: ID, digest: crypto.randomBytes(32), at: 1, key, proof }
  t.ok(votes.shape.approval(approval))
  t.absent(votes.shape.approval({ ...approval, digest: crypto.randomBytes(16) }))
  t.ok(votes.isBallotId('time/' + ID))
  t.absent(votes.isBallotId(7))
  t.is(
    signable.vote('aa', { ballot: 'poll/' + ID, n: 2, at: 3, choices: [0, 2] }),
    `capy/vote\naa\npoll/${ID}\n2\n3\n0,2`
  )
  t.is(signable.vote('aa', { ballot: 'b', n: 1, at: 1 }), 'capy/vote\naa\nb\n1\n1\n', 'no choices')
  t.is(
    signable.ballotClose('aa', { ballot: 'b', at: 1, counted: [[VOTER, 1]] }),
    `capy/ballot-close\naa\nb\n1\n[["${VOTER}",1]]`
  )
  t.is(
    signable.pick('aa', { id: ID, slot: 1, at: 2, counted: [] }),
    `capy/pick\naa\n${ID}\n1\n2\n[]`
  )
  t.ok(signable.approval('aa', approval).startsWith('capy/approve-minutes\naa\n' + ID + '\n'))
  t.ok(signable.proposal('aa', { id: ID, at: 1, data: { a: 1 } }).endsWith('\n{"a":1}'))
})

test('a poll from the window, its box, and as a message reads it', (t) => {
  const now = 1000
  t.alike(votes.newPollOf({ question: ' Lunch? ', options: [' A', 'B '] }, now), {
    question: 'Lunch?',
    options: ['A', 'B'],
    multiple: false,
    closesAt: 0
  })
  t.is(votes.newPollOf({ question: 'Q', options: ['A', 'B'], closesAt: 2000 }, now).closesAt, 2000)
  const bad = [
    [{ question: '', options: ['A', 'B'] }, /The question must be one line/],
    [{ question: 'a\nb', options: ['A', 'B'] }, /The question must be one line/],
    [{ question: 'x'.repeat(TEXT.roomPollQuestion.max + 1), options: ['A', 'B'] }, /question/],
    [{ question: 'Q', options: ['A'] }, /A poll has 2 to 10 options/],
    [{ question: 'Q', options: 'AB' }, /A poll has 2 to 10 options/],
    [{ question: 'Q', options: new Array(11).fill('A') }, /2 to 10/],
    [{ question: 'Q', options: ['A', ''] }, /Each option must be one line/],
    [{ question: 'Q', options: ['A', 'a'] }, /Each option must be different/],
    [{ question: 'Q', options: ['A', 'B'], multiple: 'yes' }, /multiple must be true or false/],
    [{ question: 'Q', options: ['A', 'B'], closesAt: 500 }, /The close time must be in the future/],
    [{ question: 'Q', options: ['A', 'B'], closesAt: -5 }, /The close time must be in the future/]
  ]
  for (const [poll, error] of bad) t.exception(() => votes.newPollOf(poll, now), error)
  t.exception(() => votes.newPollOf(), /The question/)
  t.ok(votes.newPollOf({ question: 'Q', options: ['A', 'B'] }).question, 'now by default')

  const box = votes.pollBox({ question: 'Lunch?', options: ['A', 'B'] })
  t.is(box.text, '📊 Lunch?\n1. A\n2. B\n(A poll: vote in Capy 1.0.21 or later)')
  const info = { poll: { options: 2, multiple: true, closesAt: 0 } }
  t.alike(votes.pollOf(box, info), {
    question: 'Lunch?',
    options: ['A', 'B'],
    multiple: true,
    closesAt: 0
  })
  t.is(votes.pollOf({ text: 'x' }, info), null, 'no poll in the box')
  t.is(votes.pollOf({ poll: null }, info), null)
  t.is(
    votes.pollOf(box, { poll: { options: 3, multiple: true, closesAt: 0 } }),
    null,
    'counts differ'
  )
  t.is(votes.pollOf({ poll: { question: 'Q', options: 'AB' } }, info), null)
  t.is(votes.pollOf({ poll: { question: 'a\nb', options: ['A', 'B'] } }, info), null)
  t.is(votes.pollOf({ poll: { question: 'Q', options: ['A', 'B\nC'] } }, info), null)
  t.is(votes.pollOf(box, {}), null, 'no info.poll')

  t.alike(votes.pollInfoOf(info.poll), info.poll)
  t.is(votes.pollInfoOf(null), null)
  t.is(votes.pollInfoOf([]), null)
  t.is(votes.pollInfoOf({ ...info.poll, extra: 1 }), null)
  t.is(votes.pollInfoOf({ ...info.poll, multiple: 1 }), null)
  t.is(votes.pollInfoOf({ ...info.poll, closesAt: -1 }), null)
  t.is(votes.pollInfoOf({ ...info.poll, options: 11 }), null)
  t.is(votes.pollBallot(info.poll).mode, 'multiple')
  t.is(votes.pollBallot({ options: 2, multiple: false }).mode, 'single')
})

test('a proposal, and the meeting a time makes', (t) => {
  const proposal = votes.proposalOf(PROPOSAL)
  t.is(proposal.title, 'Planning')
  t.is(proposal.tz, 'Europe/Lisbon')
  t.alike(proposal.slots, PROPOSAL.slots)
  t.absent('date' in proposal)
  const meeting = votes.meetingFor(proposal, 1)
  t.is(meeting.date, '2030-01-02')
  t.is(meeting.time, '11:00')
  t.is(meeting.minutes, 30)
  t.is(votes.timeBallot(proposal).options, 2)
  t.is(votes.timeBallot(proposal).levels, 3)
  const bad = [
    [null, /a proposal must be an object/],
    [[], /a proposal must be an object/],
    [{ ...PROPOSAL, description: 'x'.repeat(70000) }, /characters as JSON/],
    [{ ...PROPOSAL, date: '2030-01-01' }, /slots, not a date/],
    [{ ...PROPOSAL, time: '10:00' }, /slots, not a date/],
    [{ ...PROPOSAL, cancelled: false }, /slots, not a date/],
    [{ ...PROPOSAL, slots: [PROPOSAL.slots[0]] }, /Propose 2 to 8 times/],
    [{ ...PROPOSAL, slots: 'soon' }, /Propose 2 to 8 times/],
    [{ ...PROPOSAL, slots: [PROPOSAL.slots[0], null] }, /each time must be a date and a time/],
    [{ ...PROPOSAL, slots: [PROPOSAL.slots[0], { date: 'x', time: '10:00' }] }, /each time/],
    [
      { ...PROPOSAL, slots: [PROPOSAL.slots[0], { date: '2030-01-03', time: '25:00' }] },
      /each time/
    ],
    [{ ...PROPOSAL, slots: [PROPOSAL.slots[0], { ...PROPOSAL.slots[1], extra: 1 }] }, /each time/],
    [
      { ...PROPOSAL, slots: [PROPOSAL.slots[0], PROPOSAL.slots[0]] },
      /Each time can be proposed once/
    ],
    [{ ...PROPOSAL, title: '' }, /title/]
  ]
  for (const [data, error] of bad) t.exception(() => votes.proposalOf(data), error)
})

test('the minutes’ digest, and what the window is sent', (t) => {
  const record = { callId: ID, key, model: 'm', minutes: { summary: 'One' } }
  const digest = votes.minutesDigest(record)
  t.is(digest.byteLength, 32)
  t.alike(votes.minutesDigest({ ...record }), digest, 'the same words, the same digest')
  t.unlike(votes.minutesDigest({ ...record, minutes: { summary: 'Two' } }), digest)
  t.unlike(votes.minutesDigest({ ...record, model: 'other' }), digest)
  t.unlike(votes.minutesDigest({ ...record, key: crypto.randomBytes(32) }), digest)

  const a = crypto.randomBytes(32)
  const b = crypto.randomBytes(32)
  const hexA = b4a.toString(a, 'hex')
  const hexB = b4a.toString(b, 'hex')
  const shown = b4a.toString(digest, 'hex')
  const approvals = [
    { key: a, digest },
    { key: a, digest: crypto.randomBytes(32) },
    { key: b, digest: crypto.randomBytes(32) },
    { key: crypto.randomBytes(32), digest } // nobody who takes part now
  ]
  t.alike(votes.approvalsView(approvals, shown, [hexA, hexB]), {
    digest: shown,
    by: [hexA],
    earlier: [hexB]
  })

  const ballot = votes.pollBallot({ options: 2, multiple: false })
  const vote = (k, n, choices) => ({
    ballot: 'poll/000000000000001-aaaaaaaa',
    key: k,
    n,
    choices,
    at: n,
    proof: b4a.alloc(64, n)
  })
  const records = [vote(a, 1, [0]), vote(a, 2, [1]), vote(b, 1, [0])]
  const open = votes.ballotView(ballot, {
    votes: records,
    close: null,
    eligible: [hexA],
    me: hexA,
    roomKey: 'aa'
  })
  t.alike(open.counts, [0, 1], 'b may not vote now: not counted')
  t.is(open.missing, 0)
  t.ok(open.everyone)
  t.alike(open.mine, [1])
  t.ok(open.mayVote, 'a may vote')
  const closed = votes.ballotView(ballot, {
    votes: records,
    close: { key: a, at: 9, counted: [[hexA, 1]] },
    eligible: [hexA],
    me: hexA,
    roomKey: 'aa'
  })
  t.alike(closed.counts, [1, 0])
  t.alike(closed.closed, { by: hexA, at: 9, counted: 1, yours: false })
  t.is(closed.missing, 0)
  t.absent(closed.everyone)
  t.absent(closed.mayVote, 'nobody votes once it is closed')
  const none = votes.ballotView(ballot, {
    votes: [vote(a, 1, [])],
    close: { key: a, at: 9, counted: [] },
    eligible: [hexA, hexB],
    me: hexA,
    roomKey: 'aa'
  })
  t.is(none.mine, null)
  t.is(none.closed.yours, null, 'you hadn’t voted')
  const nobody = votes.ballotView(ballot, {
    votes: [],
    close: null,
    eligible: [],
    me: null,
    roomKey: 'aa'
  })
  t.is(nobody.everyone, false)
  t.is(nobody.mayVote, false, 'someone who wasn’t in the room when it was posted')
  t.alike(votes.versionsOf([vote(a, 1, [0])], 'aa')[0].voter, hexA)
  t.alike(votes.ANSWERS, ['no', 'if-needed', 'yes'])
  t.is(votes.SCALE, 3)
})
