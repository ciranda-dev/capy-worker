const test = require('brittle')
const {
  MAX_TEXT,
  langOf,
  modelFor,
  planTranslation,
  captionOf,
  cleanTranslation
} = require('../workers/lib/translate')

// Some of the Bergamot constants the SDK exports: English to and from Portuguese and Spanish
const SDK = ['BERGAMOT_EN_PT', 'BERGAMOT_PT_EN', 'BERGAMOT_EN_ES', 'BERGAMOT_ES_EN', 'loadModel']

test('should read a language code down to its language', (t) => {
  t.is(langOf('pt-BR'), 'pt')
  t.is(langOf('EN'), 'en')
  t.is(langOf(' es_419 '), 'es')
  t.is(langOf('fil'), 'fil')
  t.is(langOf('auto'), '', 'not a language')
  t.is(langOf('e'), '')
  t.is(langOf(''), '')
  t.is(langOf(null), '')
})

test('should name the Bergamot model of a pair', (t) => {
  t.is(modelFor('en', 'pt'), 'BERGAMOT_EN_PT')
})

test('should translate a pair with its own model in one step', (t) => {
  t.alike(planTranslation('en', 'pt-BR', SDK), {
    steps: [{ model: 'BERGAMOT_EN_PT', from: 'en', to: 'pt' }]
  })
  t.alike(planTranslation('es', 'en', new Set(SDK)), {
    steps: [{ model: 'BERGAMOT_ES_EN', from: 'es', to: 'en' }]
  })
})

test('should go through English for a pair with no model of its own', (t) => {
  t.alike(planTranslation('pt', 'es', SDK), {
    steps: [
      { model: 'BERGAMOT_PT_EN', from: 'pt', to: 'en' },
      { model: 'BERGAMOT_EN_ES', from: 'en', to: 'es' }
    ]
  })
})

test('should leave to the LLM a pair Bergamot has no path for', (t) => {
  t.alike(planTranslation('en', 'ja', SDK), { llm: true })
  t.alike(planTranslation('ja', 'en', SDK), { llm: true })
  t.alike(planTranslation('ja', 'pt', SDK), { llm: true }, 'half of the way is not enough')
  t.alike(planTranslation('pt', 'ja', SDK), { llm: true })
})

test('should have nothing to do for the same language', (t) => {
  t.alike(planTranslation('pt-BR', 'pt', SDK), { same: true })
})

test('should refuse a plan without both languages', (t) => {
  t.exception(() => planTranslation('en', 'auto', SDK), /to must be/)
  t.exception(() => planTranslation(undefined, 'pt', SDK), /from must be/)
})

test('should take a caption line, trimmed and capped', (t) => {
  t.is(captionOf('  Good morning \n'), 'Good morning')
  t.is(captionOf('a'.repeat(MAX_TEXT + 5)).length, MAX_TEXT)
  t.exception(() => captionOf(' \n '), /empty/)
  t.exception(() => captionOf(42), /a string/)
})

test('should clean what a model gives back', (t) => {
  t.is(cleanTranslation('>>por<< Bom dia a todos.'), 'Bom dia a todos.', 'the target it used')
  t.is(
    cleanTranslation('>>por << Pergunta rápida.'),
    'Pergunta rápida.',
    'spaced, as it also comes'
  )
  t.is(cleanTranslation('<think>\nHmm.\n</think>\n\nBom dia.'), 'Bom dia.')
  t.is(cleanTranslation('</think>\n\nBom dia.'), 'Bom dia.', 'a thinking block cut at the start')
  t.is(cleanTranslation(' Olá\nFunciona? '), 'Olá\nFunciona?')
  t.is(cleanTranslation(undefined), '')
})

test('should tell a Bergamot model and its pair from its constant (1.0.14)', (t) => {
  const { pairOf, isBergamot, ENGINE } = require('../workers/lib/translate')
  t.is(ENGINE, 'nmtcpp-translation')
  t.alike(pairOf('BERGAMOT_EN_PT'), { from: 'en', to: 'pt' })
  t.alike(pairOf('BERGAMOT_AR_EN'), { from: 'ar', to: 'en' })
  t.is(pairOf('BERGAMOT_AR_EN_LEX'), null, 'its lexicon')
  t.is(pairOf('BERGAMOT_METADATA'), null)
  t.is(pairOf('BERGAMOT_EN_EN'), null, 'no pair')
  t.is(pairOf('bergamot_en_pt'), null)
  t.is(pairOf(null), null)
  const set = { engine: ENGINE, companionSet: { setKey: 'k', files: [] } }
  t.ok(isBergamot('BERGAMOT_EN_PT', set))
  t.absent(isBergamot('BERGAMOT_EN_PT_VOCAB', set), 'not a model')
  t.absent(isBergamot('BERGAMOT_EN_PT', { ...set, engine: 'llamacpp-completion' }))
  t.absent(isBergamot('BERGAMOT_EN_PT', { engine: ENGINE }), 'no set')
  t.absent(isBergamot('BERGAMOT_EN_PT', { engine: ENGINE, companionSet: null }))
  t.absent(isBergamot('BERGAMOT_EN_PT', null))
  t.absent(isBergamot('BERGAMOT_EN_PT', 'x'))
})

// A message's text, its code and links kept as they are
test('should cut a message into words to translate and what goes through as it is', (t) => {
  const { messagePieces } = require('../workers/lib/translate')
  t.alike(messagePieces('Good morning'), [{ text: 'Good morning', keep: false }])
  t.alike(messagePieces('Run `npm test` first, then\n```js\nship()\n```\nthanks'), [
    { text: 'Run ', keep: false },
    { text: '`npm test`', keep: true },
    { text: ' first, then', keep: false },
    { text: '\n', keep: true },
    { text: '```js\nship()\n```', keep: true },
    { text: '\n', keep: true },
    { text: 'thanks', keep: false }
  ])
  t.alike(
    messagePieces('See https://example.com/notes. Then `https://in.code/x` stays code'),
    [
      { text: 'See ', keep: false },
      { text: 'https://example.com/notes', keep: true },
      { text: '. Then ', keep: false },
      { text: '`https://in.code/x`', keep: true },
      { text: ' stays code', keep: false }
    ],
    'a link without its last dot, and none read inside code'
  )
  t.alike(messagePieces('a\n\nb'), [
    { text: 'a', keep: false },
    { text: '\n', keep: true },
    { text: '\n', keep: true },
    { text: 'b', keep: false }
  ])
  const text = 'x `y` https://z.org\n\n w '
  t.is(
    messagePieces(text)
      .map((piece) => piece.text)
      .join(''),
    text,
    'the pieces are the text again'
  )
  t.exception(() => messagePieces(42), /a string/)
  t.exception(() => messagePieces(' \n '), /empty/)
  t.exception(() => messagePieces('a'.repeat(4097)), /too long/)
  t.is(messagePieces('a'.repeat(4096)).length, 1, 'a message at its limit')
})

test('should say which words of a message go to the model, and put them back', (t) => {
  const { messagePieces, wordsOf, proseOf, joinTranslated } = require('../workers/lib/translate')
  const pieces = messagePieces('  Hello there `code` ok 👍\n🎉 ')
  t.is(wordsOf(pieces[0]), 'Hello there')
  t.is(wordsOf(pieces[1]), null, 'code')
  t.is(wordsOf({ text: ' 🎉 ', keep: false }), null, 'nothing but signs')
  t.is(wordsOf(null), null)
  t.is(wordsOf({ keep: false }), null)
  t.is(proseOf(pieces), 'Hello there\nok 👍')
  t.is(proseOf(messagePieces('`only code`')), '', 'nothing to translate')
  t.is(
    joinTranslated(pieces, ['Olá', undefined, '>>por<< tudo bem 👍']),
    '  Olá `code` tudo bem 👍\n🎉 ',
    'the spaces, the code and the lines stay where they were'
  )
  t.is(joinTranslated(pieces, ['', null, '']), '  Hello there `code` ok 👍\n🎉 ', 'nothing back')
})

test('should read links as the link previews do', (t) => {
  const { URL_IN_TEXT, TRAILING } = require('../workers/lib/translate')
  const preview = require('../workers/lib/linkpreview')
  t.is(URL_IN_TEXT.source, preview.URL_IN_TEXT.source)
  t.is(URL_IN_TEXT.flags, preview.URL_IN_TEXT.flags)
  t.is(TRAILING.source, preview.TRAILING.source)
})

test('should keep the people a message mentions as they are', (t) => {
  const { messagePieces, proseOf } = require('../workers/lib/translate')
  const text = '@Ana Silva can you check `it` with @Bo?'
  const mentions = [
    { key: 'a', start: 0, end: 10 },
    { key: 'b', start: 35, end: 38 }
  ]
  const pieces = messagePieces(text, mentions)
  t.is(pieces.map((p) => p.text).join(''), text, 'the pieces are the text again')
  t.alike(
    pieces.filter((p) => p.keep).map((p) => p.text),
    ['@Ana Silva', '`it`', '@Bo'],
    'mentions go through as typed, like code'
  )
  t.absent(proseOf(pieces).includes('Ana'), 'and never reach the model')
  // what isn't a range of this text, or overlaps code, is left out
  const odd = messagePieces('Hi `@x` there', [
    { start: 4, end: 6 },
    { start: -1, end: 2 },
    { start: 3, end: 3 },
    { start: 0, end: 99 },
    { start: 1.5, end: 2 },
    null
  ])
  t.alike(
    odd.filter((p) => p.keep).map((p) => p.text),
    ['`@x`']
  )
  t.alike(messagePieces('Hi', 'not a list'), [{ text: 'Hi', keep: false }])
})

test('should take a message’s language only when the detector is sure of it', (t) => {
  const { sureLanguage, MIN_SURE } = require('../workers/lib/translate')
  const { detectMultiple } = require('@qvac/langdetect-text')
  t.is(MIN_SURE, 0.8)
  t.is(sureLanguage(detectMultiple('oi', 3)), '', '"oi" is a guess: the person picks it')
  t.is(sureLanguage(detectMultiple('hello', 3)), '', 'so is "hello"')
  t.is(sureLanguage(detectMultiple('bom dia pessoal, vamos começar a reunião', 3)), 'pt')
  t.is(sureLanguage(detectMultiple('see you tomorrow at the meeting', 3)), 'en')
  t.is(sureLanguage([{ code: 'und', probability: 1 }]), '')
  t.is(sureLanguage([{ code: 'not a code', probability: 1 }]), '', 'not a language code')
  t.is(sureLanguage([]), '')
  t.is(sureLanguage(null), '')
  t.is(sureLanguage([{ code: 'pt' }]), '', 'no probability, no guess')
})
