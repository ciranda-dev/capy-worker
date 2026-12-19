const test = require('brittle')
const { Tally, talkOf } = require('../workers/lib/talk')

const person = (stats, key) => stats.people.find((entry) => entry.key === key)
const statsOf = (tally, ms) => talkOf(tally.all(ms))

test('should add up who talks how much', (t) => {
  const tally = new Tally()
  tally.join('ana')
  tally.join('bruno')
  tally.join('lia') // in the call, never says a word
  tally.speaking('ana', true, 1000)
  tally.speaking('ana', false, 4000) // 3 s
  tally.speaking('bruno', true, 5000)
  tally.speaking('bruno', false, 6000) // 1 s

  const stats = statsOf(tally, 7000)
  t.alike(
    stats.people.map((entry) => [entry.key, entry.talkMs, entry.share]),
    [
      ['ana', 3000, 0.75],
      ['bruno', 1000, 0.25],
      ['lia', 0, 0]
    ],
    'the most talkative first; shares add up to 1'
  )
  t.is(stats.speakingMs, 4000)
  t.is(person(stats, 'lia').firstSpokeMs, null)
  t.ok(tally.here('lia'))
  t.absent(tally.speakingNow('ana'))
})

test('should count a turn still going up to now', (t) => {
  const tally = new Tally()
  tally.speaking('ana', true, 0)
  const stats = statsOf(tally, 2500)
  t.is(person(stats, 'ana').talkMs, 2500)
  t.is(person(stats, 'ana').share, 1)
  t.ok(tally.speakingNow('ana'))
  t.absent(tally.speakingNow('nobody'))
  t.is(person(statsOf(tally, 0), 'ana').talkMs, 0, 'nothing before it began')
})

test('should give everyone a share of 0 before anyone talks', (t) => {
  const tally = new Tally()
  tally.join('ana')
  t.alike(talkOf(tally.all(100)), {
    speakingMs: 0,
    silences: { count: 0, longestMs: 0 },
    turns: 0,
    balance: 1,
    people: [
      {
        key: 'ana',
        talkMs: 0,
        share: 0,
        turns: 0,
        longestTurnMs: 0,
        interruptions: 0,
        interrupted: 0,
        avgResponseMs: null,
        firstSpokeMs: null
      }
    ]
  })
})

test('should change nothing for the same state twice', (t) => {
  const tally = new Tally()
  tally.speaking('ana', false, 0) // not talking yet
  tally.speaking('ana', true, 0)
  tally.speaking('ana', true, 500) // still the turn that began at 0
  tally.speaking('ana', false, 1000)
  tally.speaking('ana', false, 1500)
  t.is(person(statsOf(tally, 2000), 'ana').talkMs, 1000)
})

test('should count cutting in on someone who holds the floor', (t) => {
  const tally = new Tally()
  tally.speaking('ana', true, 0)
  tally.speaking('bruno', true, 2000) // ana has talked for 2 s
  tally.speaking('ana', false, 2900) // she gives in after 0.9 s of both talking
  tally.speaking('bruno', false, 4000) // he talked for 2 s

  const stats = statsOf(tally, 5000)
  t.is(person(stats, 'bruno').interruptions, 1)
  t.is(person(stats, 'ana').interrupted, 1)
  t.is(person(stats, 'ana').interruptions, 0)
})

test('should count a cut-in still going, once it lasted', (t) => {
  const tally = new Tally()
  tally.speaking('ana', true, 0)
  tally.speaking('bruno', true, 1500)
  t.is(person(statsOf(tally, 2000), 'bruno').interruptions, 0, 'not long enough yet')
  const stats = statsOf(tally, 2600)
  t.is(person(stats, 'bruno').interruptions, 1, 'both still talking 1 s in')
  t.is(person(stats, 'ana').interrupted, 1)
  t.is(person(statsOf(tally, 5000), 'bruno').interruptions, 1, 'counted once')
})

test('should not count a quick word over someone', (t) => {
  const tally = new Tally()
  tally.speaking('ana', true, 0)
  tally.speaking('bruno', true, 2000)
  tally.speaking('bruno', false, 2700) // "mm-hm", with the detector's hangover
  const stats = statsOf(tally, 6000)
  t.is(person(stats, 'bruno').interruptions, 0)
  t.is(person(stats, 'ana').interrupted, 0)
})

test('should not count taking the turn as someone stops', (t) => {
  const tally = new Tally()
  tally.speaking('ana', true, 0)
  tally.speaking('bruno', true, 3000)
  tally.speaking('ana', false, 3300) // her off came with the hangover: she had stopped
  const stats = statsOf(tally, 6000)
  t.is(person(stats, 'bruno').interruptions, 0)
  t.is(person(stats, 'ana').interrupted, 0)
})

test('should not count two people starting at once', (t) => {
  const tally = new Tally()
  tally.speaking('ana', true, 0)
  tally.speaking('bruno', true, 300) // ana didn't hold the floor yet
  const stats = statsOf(tally, 6000)
  t.is(person(stats, 'bruno').interruptions, 0)
  t.is(person(stats, 'ana').interrupted, 0)
})

test('should count cutting in on two people once for the one who did it', (t) => {
  const tally = new Tally()
  tally.speaking('ana', true, 0)
  tally.speaking('lia', true, 0)
  tally.speaking('bruno', true, 2000)
  tally.speaking('lia', false, 2100) // lia had stopped: only ana was talked over
  const stats = statsOf(tally, 3500)
  t.is(person(stats, 'bruno').interruptions, 1)
  t.is(person(stats, 'ana').interrupted, 1)
  t.is(person(stats, 'lia').interrupted, 0)

  const again = new Tally()
  again.speaking('ana', true, 0)
  again.speaking('lia', true, 0)
  again.speaking('bruno', true, 2000)
  const both = statsOf(again, 3500)
  t.is(person(both, 'bruno').interruptions, 1, 'once, though two were talked over')
  t.is(person(both, 'ana').interrupted, 1)
  t.is(person(both, 'lia').interrupted, 1)
})

test('should keep the times of someone who left', (t) => {
  const tally = new Tally()
  tally.leave('nobody', 0) // never here: nothing to do
  tally.speaking('ana', true, 0)
  tally.speaking('bruno', true, 2000)
  tally.leave('ana', 3000) // ana leaves while bruno talks over her
  tally.leave('bruno', 4000)

  const stats = statsOf(tally, 5000)
  t.is(person(stats, 'ana').talkMs, 3000)
  t.absent(tally.here('ana'))
  t.absent(tally.speakingNow('ana'))
  t.is(person(stats, 'bruno').interruptions, 1)
  t.is(person(stats, 'ana').interrupted, 1)

  tally.join('ana')
  t.ok(tally.here('ana'), 'back in the call')
})

test('should close short gaps into one turn, count silences, and time the answers', (t) => {
  const byKey = new Map([
    [
      'ana',
      [
        [0, 1000],
        [1500, 2500], // s later: the same turn
        [9000, 10000] // s later: another turn, after a silence
      ]
    ],
    ['bruno', [[3000, 4000]]]
  ])
  const stats = talkOf(byKey)
  t.is(person(stats, 'ana').turns, 2)
  t.is(person(stats, 'ana').longestTurnMs, 2500)
  t.is(person(stats, 'ana').firstSpokeMs, 0)
  t.is(person(stats, 'bruno').avgResponseMs, 500, 'he answered 0.5 s after she stopped')
  t.alike(stats.silences, { count: 1, longestMs: 5000 })
  t.is(stats.turns, 3)
})

test('should rate balance from 1 (even) to 0 (one voice)', (t) => {
  const even = talkOf(
    new Map([
      ['ana', [[0, 1000]]],
      ['bruno', [[2000, 3000]]]
    ])
  )
  t.is(even.balance, 1)
  const one = talkOf(
    new Map([
      ['ana', [[0, 1000]]],
      ['bruno', []]
    ])
  )
  t.is(one.balance, 0)
  t.is(talkOf(new Map([['ana', [[0, 1000]]]])).balance, 1, 'alone')
})

test('should count the same moment once for a person, whatever order it arrives in', (t) => {
  const a = talkOf(
    new Map([
      [
        'ana',
        [
          [2000, 3000],
          [0, 1000],
          [500, 1500]
        ]
      ]
    ])
  )
  const b = talkOf(
    new Map([
      [
        'ana',
        [
          [0, 1000],
          [500, 1500],
          [2000, 3000]
        ]
      ]
    ])
  )
  t.alike(a, b, 'the order of batches changes nothing')
  t.is(person(a, 'ana').talkMs, 2500, 'overlap merged')
})

test('should hand over what is new once, cutting a turn that goes on', (t) => {
  const tally = new Tally()
  t.alike(tally.take('ana', 0), [], 'nobody yet')
  tally.speaking('ana', true, 1000)
  t.alike(tally.take('ana', 1000), [], 'a turn that has not lasted')
  t.alike(tally.take('ana', 4000), [[1000, 4000]], 'a turn still going is cut here')
  tally.speaking('ana', false, 6000)
  t.alike(tally.take('ana', 7000), [[4000, 6000]], 'and goes on from there')
  t.alike(tally.take('ana', 8000), [], 'nothing twice')
  t.is(person(statsOf(tally, 8000), 'ana').talkMs, 5000, 'cut turns count as one')
})

test('should give back what a write did not take', (t) => {
  const tally = new Tally()
  tally.speaking('ana', true, 0)
  tally.speaking('ana', false, 1000)
  tally.speaking('ana', true, 2000)
  tally.speaking('ana', false, 3000)
  t.is(tally.take('ana', 4000).length, 2)
  tally.untake('ana', 1)
  t.alike(tally.take('ana', 4000), [[2000, 3000]], 'the last one comes again')
  tally.untake('ana', 10)
  t.is(tally.take('ana', 4000).length, 2, 'never more than there was')
})

test('should not make an interval of a turn that began and ended at once', (t) => {
  const tally = new Tally()
  tally.speaking('ana', true, 500)
  tally.speaking('ana', false, 500)
  t.alike(tally.all(1000).get('ana'), [])
  t.is(tally.take('ana', 1000).length, 0)
})
