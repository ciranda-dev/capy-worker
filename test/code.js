const test = require('brittle')
const { codeRanges, inCode } = require('../workers/lib/code')
const preview = require('../workers/lib/linkpreview')

// Code in messages: where the worker reads a message's code (workers/lib/code.js). A link
// in code gets no preview, from the sender's worker or any other device's. That the window
// (capy's renderer/js/code.js) reads the same code is checked in capy's test/code.js

test('the ranges of a text’s code, fences included', (t) => {
  t.alike(codeRanges('run `npm test` now'), [[4, 14]])
  t.alike(codeRanges('a `b` c\n```js\nd\n```'), [
    [2, 5],
    [8, 19]
  ])
  t.alike(codeRanges('``a ` b``'), [[0, 9]], 'two hold one')
  t.alike(codeRanges('````\n```\nx\n```\n````'), [[0, 19]], 'four hold three')
  t.alike(codeRanges('`a\nb`'), [], 'inline code is on one line')
  t.alike(codeRanges('` `'), [], 'only spaces is no code')
  t.alike(codeRanges('```\n```'), [], 'nor an empty block')
  t.alike(codeRanges('```\n  \n```'), [])
  t.alike(codeRanges('```js\n```'), [[0, 9]], 'a word alone is the code')
  t.alike(codeRanges('```two words\n```'), [[0, 16]])
  t.alike(codeRanges('```\nnever closed'), [[0, 16]], 'a fence never closed runs to the end')
  t.alike(codeRanges('a\n  ```js\nx'), [[4, 11]], 'when it opens its line')
  t.alike(codeRanges('say ```\nx'), [], 'not in a line')
  t.alike(codeRanges('```js'), [], 'nor with no line after it')
  t.alike(codeRanges('```two words\nx'), [], 'nor after two words')
  t.alike(codeRanges('```js\n \n'), [], 'nor with only spaces after it')
  t.alike(codeRanges('```\n```\nfoo'), [], 'nor the fence that closed an empty pair')
  t.alike(codeRanges('it`s'), [])
  t.alike(codeRanges('no code'), [])
  t.alike(codeRanges(''), [])
  t.alike(codeRanges(null), [])
  t.ok(inCode([[2, 5]], 4, 9))
  t.absent(inCode([[2, 5]], 5, 9))
  t.absent(inCode([], 0, 1))
})

test('a link in code gets no preview', (t) => {
  t.is(
    preview.firstLink('`https://example.com/a` then https://example.com/b'),
    'https://example.com/b'
  )
  t.is(preview.firstLink('```\ncurl https://example.com/x\n```'), null, 'none in a block')
  t.is(preview.firstLink('```\ncurl https://example.com/x'), null, 'nor in one left open')
  t.is(preview.firstLink('``https://example.com/x``'), null)
  t.is(
    preview.firstLink('`not closed https://example.com/x'),
    'https://example.com/x',
    'an unclosed backtick is text'
  )
  const card = { url: 'https://example.com/x', title: 'X' }
  t.alike(preview.previewOf(card, 'see https://example.com/x'), card)
  t.is(
    preview.previewOf(card, 'see `https://example.com/x`'),
    null,
    'a card for a link in code, from another app, is dropped'
  )
  t.alike(
    preview.previewOf(card, '`https://example.com/x` or https://example.com/x'),
    card,
    'the same link outside code still has it'
  )
})
