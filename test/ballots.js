const test = require('brittle')
const b4a = require('b4a')
const { signable } = require('../workers/lib/identity')
const votes = require('../workers/lib/votes')

const ROOM = 'ab'.repeat(32)
const BALLOT = 'poll/000000000000001-0a0b0c0d'
const [ANA, BRUNO] = ['0a'.repeat(32), '0b'.repeat(32)]

test('should sign a vote and a close as every Capy before this one did', (t) => {
  const vote = { ballot: BALLOT, n: 2, choices: [0, 2], at: 1700000000000 }
  t.is(signable.vote(ROOM, vote), `capy/vote\n${ROOM}\n${BALLOT}\n2\n1700000000000\n0,2`)
  t.is(
    signable.vote(ROOM, { ballot: BALLOT, n: 1, at: 5 }),
    `capy/vote\n${ROOM}\n${BALLOT}\n1\n5\n`,
    'a vote taken back'
  )
  const close = { ballot: BALLOT, counted: [[ANA, 1], [BRUNO, 3]], at: 7 } // prettier-ignore
  t.is(
    signable.ballotClose(ROOM, close),
    `capy/ballot-close\n${ROOM}\n${BALLOT}\n7\n[["${ANA}",1],["${BRUNO}",3]]`
  )
})

test('should take a close only as [voter, n], the entries older Capys read', (t) => {
  const close = (counted) => ({
    ballot: BALLOT,
    counted,
    at: 1,
    key: b4a.alloc(32),
    proof: b4a.alloc(64)
  })
  t.ok(votes.shape.close(close([[ANA, 1], [BRUNO, 2]]))) // prettier-ignore
  t.absent(votes.shape.close(close([[ANA, 1, 'tie']])), 'no tie')
  t.absent(votes.shape.close(close([[BRUNO, 1], [ANA, 1]])), 'by voter') // prettier-ignore
  t.absent(votes.shape.close(close([['ANA', 1]])), 'a voter is an identity')
  t.absent(votes.shape.close(close([[ANA, 101]])), 'past votesPerBallot')
})

test('should count what a close lists, a version per voter and n', (t) => {
  const ballot = votes.pollBallot({ options: 3, multiple: false, closesAt: 0 })
  const record = (voter, n, choices) => ({
    ballot: BALLOT,
    key: b4a.from(voter, 'hex'),
    n,
    choices,
    at: n,
    proof: b4a.alloc(64, n)
  })
  const records = [record(ANA, 1, [2]), record(ANA, 2, [0]), record(BRUNO, 1, [1])]
  const eligible = [ANA, BRUNO]
  const open = votes.ballotView(ballot, {
    votes: records,
    close: null,
    eligible,
    me: ANA,
    roomKey: ROOM
  })
  t.alike(open.counts, [1, 1, 0])
  t.alike(open.mine, [0])
  const close = { counted: [[ANA, 1], [BRUNO, 1]], key: b4a.alloc(32), at: 9 } // prettier-ignore
  const shut = votes.ballotView(ballot, { votes: records, close, eligible, me: ANA, roomKey: ROOM })
  t.alike(shut.counts, [0, 1, 1], "ana's first vote, as the close lists it")
  t.is(shut.closed.yours, false, 'her newest is not the one counted')
})
