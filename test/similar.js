const test = require('brittle')
const similar = require('../workers/lib/similar')

test('should check the titles and their groups', (t) => {
  t.alike(similar.textsOf([' Take a bath ', 'Take a shower']), ['Take a bath', 'Take a shower'])
  t.exception(() => similar.textsOf(['one']), /2 to 200/)
  t.exception(() => similar.textsOf('two'), /2 to 200/)
  t.exception(() => similar.textsOf(Array(201).fill('x')), /2 to 200/)
  t.exception(() => similar.textsOf(['a', ' ']), /1 to 300/)
  t.exception(() => similar.textsOf(['a', 5]), /1 to 300/)
  t.exception(() => similar.textsOf(['a', 'x'.repeat(301)]), /1 to 300/)
  t.alike(similar.groupsOf(['c1', 'c1'], 2), ['c1', 'c1'])
  t.exception(() => similar.groupsOf(['c1'], 2), /one group per text/)
  t.exception(() => similar.groupsOf('c1', 1), /one group per text/)
  t.exception(() => similar.groupsOf(['c1', 7], 2), /short string/)
  t.exception(() => similar.groupsOf(['c1', 'x'.repeat(101)], 2), /short string/)
})

test('should measure how close two vectors are', (t) => {
  t.is(similar.cosine([1, 0], [1, 0]), 1)
  t.is(similar.cosine([1, 0], [0, 1]), 0)
  t.is(similar.cosine([0, 0], [1, 0]), 0, 'a vector of nothing is close to nothing')
  t.is(similar.cosine([1, 0], [0, 0]), 0)
  t.ok(Math.abs(similar.cosine([1, 1], [1, 0]) - Math.SQRT1_2) < 1e-9)
})

test('should offer the closest pairs of one call, each title once (16k)', (t) => {
  const at = (deg) => [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)]
  const vectors = [at(0), at(10), at(90), at(95), at(40), at(0)]
  const groups = ['c1', 'c1', 'c1', 'c1', 'c1', 'c2']
  const pairs = similar.pairsOf(vectors, groups)
  t.alike(
    pairs.map(({ a, b }) => [a, b]),
    [
      [2, 3],
      [0, 1]
    ],
    'the closest first; the app is near nothing; another call is never compared'
  )
  t.is(pairs[0].score, 0.996, 'with how close, rounded')
  t.alike(
    similar.pairsOf([at(0), at(5), at(8)], ['c', 'c', 'c']).map(({ a, b }) => [a, b]),
    [[1, 2]],
    'a title is in one pair at most: its closest'
  )
  t.alike(
    similar.pairsOf([at(0), at(10), at(-10)], ['c', 'c', 'c']).map(({ a, b }) => [a, b]),
    [[0, 1]],
    'as close as each other: the first ones first'
  )
  t.alike(
    similar.pairsOf([at(0), at(10), at(20)], ['c', 'c', 'c']).map(({ a, b }) => [a, b]),
    [[0, 1]],
    'a tie between two pairs that share a title'
  )
  t.alike(similar.pairsOf([at(0), at(60)], ['c', 'c']), [], 'not close enough: nothing')
  t.is(similar.pairsOf([at(0), at(60)], ['c', 'c'], { min: 0.4 }).length, 1, 'a lower bar')
  t.is(similar.MIN_SCORE, 0.82)
})

test('should find the decisions closest to a new one, at most three', (t) => {
  const at = (deg) => [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)]
  // the new one at 0°; others at 30° (0.866), 90°, 10° (0.985), 20°, 25° and 33° (0.839)
  const matches = similar.nearestOf([at(0), at(30), at(90), at(10), at(20), at(25), at(33)])
  t.alike(
    matches.map((match) => match.i),
    [2, 3, 4],
    'the closest first, as indexes of the others, three of them'
  )
  t.is(matches[0].score, 0.985, 'rounded')
  t.alike(similar.nearestOf([at(0), at(90)]), [], 'nothing close enough')
  t.alike(
    similar.nearestOf([at(0), at(5), at(-5)]).map((match) => match.i),
    [0, 1],
    'as close: the first one first'
  )
  // 36° is 0.809, 37° is 0.799
  t.alike(
    similar.nearestOf([at(0), at(36), at(37)]).map((match) => match.i),
    [0],
    'the bar'
  )
  t.is(similar.RELATED_SCORE, 0.8)
})
