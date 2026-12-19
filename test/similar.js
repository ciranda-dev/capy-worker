const test = require('brittle')
const similar = require('../workers/lib/similar')

// Which tasks of a call may be the same, from how close their titles' embeddings are. The
// vectors here are made by hand; the real ones come from EmbeddingGemma in workers/qvac.js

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
  // bath 0°, shower 10° (0.985), dog 90°, dog again 95° (0.996), the app 40°, the build in another
  // call 0°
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
