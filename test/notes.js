const test = require('brittle')
const { insightsOf, speakingOf } = require('../workers/lib/notes')
const { talkOf } = require('../workers/lib/talk')

const seg = (key, startMs, endMs, text = '') => ({ key, startMs, endMs, text })
const at = (key, joinedMs, leftMs) => ({ key, joinedMs, leftMs })
const personOf = (insights, key) => insights.people.find((person) => person.key === key)

test('should have nothing to say about an empty call', (t) => {
  const insights = insightsOf()
  t.alike(insights, {
    durationMs: 0,
    speakingMs: 0,
    silences: { count: 0, longestMs: 0 },
    turns: 0,
    balance: 1,
    people: []
  })
})

test('should share the talking out, and list who never spoke', (t) => {
  const insights = insightsOf({
    segments: [
      seg('ana', 0, 6000, 'Good morning everyone, thanks for joining.'),
      seg('bruno', 7000, 9000, 'Does it work on Linux too?'),
      seg('ana', 9500, 12000, 'Yes it does.')
    ],
    attendance: [at('ana', 0, 20000), at('bruno', 500, 18000), at('lia', 1000, 15000)]
  })
  t.is(insights.durationMs, 20000, 'from the first to join to the last to leave')
  t.is(insights.speakingMs, 10500)
  const ana = personOf(insights, 'ana')
  const bruno = personOf(insights, 'bruno')
  const lia = personOf(insights, 'lia')
  t.is(ana.talkMs, 8500)
  t.is(bruno.talkMs, 2000)
  t.is(lia.talkMs, 0, 'in the call without a word')
  t.ok(Math.abs(ana.share + bruno.share + lia.share - 1) < 1e-9, 'the shares add up to 1')
  t.is(lia.share, 0)
  t.alike(
    insights.people.map((person) => person.key),
    ['ana', 'bruno', 'lia'],
    'the most talkative first'
  )
  t.is(ana.words, 9)
  t.is(ana.wpm, null, 'under 10 s of transcript is no pace, as in Your speaking')
  t.is(bruno.questions, 1)
  t.is(ana.questions, 0, 'a transcript with no question in it')
  t.is(lia.words, null, 'no transcript: not known, which is not 0')
  t.is(lia.wpm, null)
  t.is(lia.questions, null)

  // The one pace: the words over the time their segments span, the same as Your speaking's,
  // and only ever for you: it reads how someone spoke
  const long = insightsOf({
    segments: [
      { ...seg('ana', 0, 6000, 'one two three four five six seven eight'), lang: 'en' },
      { ...seg('ana', 30000, 36000, 'nine ten eleven twelve'), lang: 'en' },
      { ...seg('bo', 40000, 52000, 'one two three four five six seven eight'), lang: 'en' }
    ],
    me: 'ana'
  })
  const pace = speakingOf([
    { startMs: 0, endMs: 6000, text: 'one two three four five six seven eight', lang: 'en' },
    { startMs: 30000, endMs: 36000, text: 'nine ten eleven twelve', lang: 'en' }
  ]).pace
  t.is(personOf(long, 'ana').wpm, 60, 'twelve words over 12 s spoken, not the 36 s between')
  t.is(personOf(long, 'ana').wpm, pace.wpm)
  t.is(personOf(long, 'bo').wpm, null, "nobody else's pace is worked out")
  t.is(personOf(long, 'bo').words, 8, 'their words are counted')
  // questions in any script
  const asked = insightsOf({
    segments: [
      seg('ana', 0, 2000, 'هل هو جاهز؟ نعم.'),
      seg('bo', 3000, 5000, '准备好了吗？好的。'),
      seg('cy', 6000, 8000, 'Really?? Yes.')
    ]
  })
  t.is(personOf(asked, 'ana').questions, 1, 'Arabic ؟')
  t.is(personOf(asked, 'bo').questions, 1, 'full-width ？')
  t.is(personOf(asked, 'cy').questions, 1)
  t.is(lia.avgResponseMs, null)
  t.is(lia.firstSpokeMs, null)
  t.is(lia.longestTurnMs, 0)
  t.is(ana.firstSpokeMs, 0)
  t.is(bruno.firstSpokeMs, 7000)
})

test('should close short gaps into one turn, and keep long ones apart', (t) => {
  const insights = insightsOf({
    segments: [
      seg('ana', 0, 2000, 'one'),
      seg('ana', 3000, 5000, 'two'), // 1000 ms gap: same turn
      seg('ana', 6600, 8000, 'three'), // 1600 ms gap: a new turn
      seg('ana', 7000, 7500, 'inside') // overlapping her own: counted once
    ]
  })
  const ana = personOf(insights, 'ana')
  t.is(ana.turns, 2)
  t.is(ana.longestTurnMs, 5000)
  t.is(ana.talkMs, 2000 + 2000 + 1400, 'overlapping speech of one person counts once')
  t.is(insights.turns, 2)
})

test('should count the silences of 3 s or more between anyone speaking', (t) => {
  const insights = insightsOf({
    segments: [
      seg('ana', 0, 1000),
      seg('bruno', 3500, 4000), // 2500 ms after: not a silence
      seg('ana', 9000, 10000), // 5000 ms: a silence
      seg('bruno', 13000, 14000) // 3000 ms: a silence
    ]
  })
  t.alike(insights.silences, { count: 2, longestMs: 5000 })
})

test('should count cutting in on someone who held the floor', (t) => {
  const insights = insightsOf({
    segments: [
      seg('ana', 0, 10000, 'a long point'),
      seg('bruno', 4000, 6000, 'but wait') // ana talked 4 s first, both talk 2 s, bruno lasts 2 s
    ]
  })
  t.is(personOf(insights, 'bruno').interruptions, 1)
  t.is(personOf(insights, 'ana').interrupted, 1)
  t.is(personOf(insights, 'ana').interruptions, 0)
})

test('should not count a quick word, a joint start or taking turns as cutting in', (t) => {
  const backchannel = insightsOf({
    segments: [seg('ana', 0, 10000), seg('bruno', 4000, 4600, 'mm-hm')]
  })
  t.is(personOf(backchannel, 'bruno').interruptions, 0, 'shorter than a second')

  const together = insightsOf({
    segments: [seg('ana', 0, 10000), seg('bruno', 500, 5000)]
  })
  t.is(personOf(together, 'bruno').interruptions, 0, 'ana had barely started')

  const turnTaking = insightsOf({
    segments: [seg('ana', 0, 5000), seg('bruno', 4900, 9000)]
  })
  t.is(personOf(turnTaking, 'bruno').interruptions, 0, 'ana was finishing')
  t.is(personOf(turnTaking, 'ana').interrupted, 0)
})

test('should count one cut-in when talking over two people at once', (t) => {
  const insights = insightsOf({
    segments: [seg('ana', 0, 10000), seg('lia', 900, 9000), seg('bruno', 5000, 8000)]
  })
  t.is(personOf(insights, 'bruno').interruptions, 1)
  t.is(personOf(insights, 'ana').interrupted, 1)
  t.is(personOf(insights, 'lia').interrupted, 1)
  t.is(personOf(insights, 'lia').interruptions, 0, 'lia started before ana had a second in')
})

test('should time how long people take to answer', (t) => {
  const insights = insightsOf({
    segments: [
      seg('ana', 0, 2000),
      seg('bruno', 3000, 4000), // 1000 ms after ana
      seg('ana', 4500, 5000), // 500 ms after bruno
      seg('bruno', 8000, 9000), // 3000 ms after ana
      seg('bruno', 9500, 9800) // his own turn going on: not an answer
    ]
  })
  t.is(personOf(insights, 'bruno').avgResponseMs, 2000)
  t.is(personOf(insights, 'ana').avgResponseMs, 500)
})

test('should rate balance from 1 (even) to 0 (one voice)', (t) => {
  const one = insightsOf({ segments: [seg('ana', 0, 1000)] })
  t.is(one.balance, 1, 'one person is balanced with themselves')

  const even = insightsOf({ segments: [seg('ana', 0, 1000), seg('bruno', 2000, 3000)] })
  t.is(even.balance, 1)

  const alone = insightsOf({
    segments: [seg('ana', 0, 1000)],
    attendance: [at('ana', 0, 2000), at('bruno', 0, 2000)]
  })
  t.is(alone.balance, 0, 'two people, one talked')

  const three = insightsOf({
    segments: [seg('ana', 0, 2000), seg('bruno', 3000, 4000), seg('lia', 5000, 6000)]
  })
  // shares 0.5, 0.25, 0.25: 1 − (0.5 − 1/3) / (1 − 1/3) = 0.75
  t.is(three.balance, 0.75)

  const silent = insightsOf({ attendance: [at('ana', 0, 1000), at('bruno', 0, 1000)] })
  t.is(silent.balance, 1, 'nobody talked: nothing out of balance')
})

test('should order people with the same talk time by key', (t) => {
  const insights = insightsOf({ attendance: [at('zoe', 0, 1), at('ana', 0, 1)] })
  t.alike(
    insights.people.map((person) => person.key),
    ['ana', 'zoe']
  )
})

test('should read how you spoke from your own segments, each in its own language', (t) => {
  t.is(speakingOf(), null, 'nothing')
  t.is(speakingOf([{ startMs: 0, endMs: 900, text: ' ', lang: 'en' }]), null, 'nothing said')
  const you = speakingOf([
    { startMs: 0, endMs: 1000, text: 'Éé, eu eu acho', lang: 'pt' },
    { startMs: 2000, endMs: 3000, text: 'que sim', lang: '' },
    { startMs: 4000, endMs: 5000, text: 'né', lang: 'pt' },
    { startMs: 6000, endMs: 7000, text: 'um projeto em casa', lang: 'pt' }
  ])
  t.alike(you.fillers, { éé: 1, né: 1 }, 'read as Portuguese: "um" and "em" are no fillers there')
  t.alike(you.repetitions, [{ text: 'eu', count: 1 }])
  t.is(you.words, 11)
  t.alike(you.langs, ['pt'])
  const mixed = speakingOf([
    { startMs: 0, endMs: 1000, text: 'tipo, um projeto', lang: 'pt' },
    { startMs: 2000, endMs: 3000, text: 'um, ok', lang: 'en' }
  ])
  t.alike(mixed.fillers, { tipo: 1, um: 1 }, 'each segment in its language')
  t.alike(
    mixed.fillerHits.map((hit) => hit.text + '@' + hit.at),
    ['tipo@0', 'um@2000'],
    'the English "um", not the Portuguese one'
  )
  const unknown = speakingOf([{ startMs: 0, endMs: 1000, text: 'Um, tipo, ok', lang: '' }])
  t.alike(unknown.fillers, {}, 'no language anyone could tell: nothing counted')
  t.alike(unknown.others, [''])
  const odd = speakingOf([{ startMs: 0, endMs: 1000, text: 'um', lang: 5 }])
  t.alike(odd.others, [''], "a peer's odd lang reads as none")
})

test('should read the pace and the fillers a minute, and put filler marks on speech', (t) => {
  const you = speakingOf([
    { startMs: 1400, endMs: 7400, text: 'um, I think so', lang: 'en' },
    { startMs: 8400, endMs: 14400, text: 'yes indeed', lang: 'en' }
  ])
  t.is(you.words, 6)
  t.alike(you.pace, { wpm: 30, level: 'slow' }, 'six words over 12 s of speech')
  t.is(you.fillersPerMinute, 5)
  t.alike(
    you.fillerHits,
    [{ text: 'um', at: 2000 }],
    'the mark is the nearest second inside what you spoke, not Whisper’s 1.4 s'
  )
  const words = (count) => Array.from({ length: count }, (_, i) => 'w' + i).join(' ')
  const fast = speakingOf([{ startMs: 0, endMs: 12000, text: words(40), lang: 'en' }])
  t.alike(fast.pace, { wpm: 200, level: 'fast' })
  const steady = speakingOf([{ startMs: 0, endMs: 12000, text: words(28), lang: 'en' }])
  t.alike(steady.pace, { wpm: 140, level: 'steady' })
  // A few seconds don't make a pace: five words in a second are not 300 a minute
  const burst = speakingOf([{ startMs: 0, endMs: 1000, text: words(5), lang: 'en' }])
  t.alike(burst.pace, { wpm: 0, level: null })
  t.is(burst.fillersPerMinute, null)
  const short = speakingOf([{ startMs: 500, endMs: 900, text: 'um', lang: 'en' }])
  t.is(short.fillerHits[0].at, 500, 'no whole second fits: the time stays')
})

test('should work out the talk from the voice detector, with the transcript off', (t) => {
  // ana's transcript is on, bruno's is off: his segments never reached the room
  const talks = [
    { key: 'ana', intervals: [[0, 6000]] },
    { key: 'bruno', intervals: [[7000, 9000]] },
    { key: 'ana', intervals: [[9500, 12000]] } // a second batch
  ]
  const insights = insightsOf({
    talks,
    segments: [seg('ana', 100, 5900, 'Good morning everyone, thanks for joining.')],
    attendance: [at('ana', 0, 20000), at('bruno', 500, 18000)]
  })
  t.is(personOf(insights, 'bruno').talkMs, 2000, 'bruno is not at 0% for keeping it off')
  t.is(personOf(insights, 'ana').talkMs, 8500, 'the detector, not the words, makes the time')
  t.is(personOf(insights, 'ana').words, 6)
  t.is(personOf(insights, 'bruno').words, null, 'his words are not known, not 0')
  t.is(personOf(insights, 'bruno').wpm, null)
  t.is(insights.speakingMs, 10500)
  t.is(insights.durationMs, 20000)

  const live = talkOf(
    new Map([
      ['ana', [...talks[0].intervals, ...talks[2].intervals]],
      ['bruno', talks[1].intervals]
    ])
  )
  t.alike(
    insights.people.map(({ key, talkMs, share, interruptions }) => ({
      key,
      talkMs,
      share,
      interruptions
    })),
    live.people.map(({ key, talkMs, share, interruptions }) => ({
      key,
      talkMs,
      share,
      interruptions
    })),
    'the live numbers are these, from the same records'
  )
})

test('should take the segments of whoever has no talk records, an older app or call', (t) => {
  const insights = insightsOf({
    talks: [{ key: 'ana', intervals: [[0, 4000]] }],
    segments: [
      seg('ana', 500, 3500, 'Hello there'), // ana has records: only her words count from this
      seg('bruno', 5000, 6000, 'Hi')
    ]
  })
  t.is(personOf(insights, 'ana').talkMs, 4000)
  t.is(personOf(insights, 'bruno').talkMs, 1000, 'from his transcript')
  t.is(insights.durationMs, 6000)
})
