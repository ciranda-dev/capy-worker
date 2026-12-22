const test = require('brittle')
const path = require('path')
const speech = require('../workers/lib/speech')
const asr = require('../workers/lib/asr')

test('should read aloud only the languages Supertonic speaks', (t) => {
  t.is(speech.languageOf('pt-BR'), 'pt')
  t.is(speech.languageOf('es'), 'es')
  t.is(speech.languageOf('AR'), 'ar')
  t.is(speech.languageOf('en_US'), 'en')
  t.is(speech.languageOf('zh'), '')
  t.is(speech.languageOf(''), '')
  t.is(speech.languageOf(null), '')
})

test('should keep a known voice and fall back to the first', (t) => {
  t.is(speech.voiceOf('M3'), 'M3')
  t.is(speech.voiceOf('m3'), 'F1')
  t.is(speech.voiceOf(undefined), 'F1')
  t.alike(speech.configOf('pt', 'M1'), { ttsEngine: 'supertonic', language: 'pt', voice: 'M1' })
})

test('should turn markdown into sentences to say', (t) => {
  const minutes = [
    '## Decisions',
    '- Ship on **Friday**',
    '- [ ] Ana tests the phone',
    '1. Read [the plan](https://example.com/plan)',
    'See https://example.com/x for more.',
    '```js',
    'const x = 1',
    '```',
    '---',
    'Done!'
  ].join('\n')
  t.is(
    speech.textOf(minutes),
    'Decisions. Ship on Friday. Ana tests the phone. Read the plan. See for more. Done!'
  )
  t.is(speech.textOf('Qual é o prazo؟'), 'Qual é o prazo؟')
  t.is(speech.textOf('Next steps:\nHe said "yes."'), 'Next steps: He said "yes."')
  t.alike(speech.piecesOf('Short one. He said "yes." Then left!'), [
    'Short one. He said "yes." Then left!'
  ])
  t.is(speech.textOf(42), '')
  t.ok(speech.textOf('a '.repeat(30000)).length <= speech.MAX_TEXT)
})

test('should check a read before it reaches the model', (t) => {
  const sure = () => 'pt'
  const read = { text: 'Olá a todos.', language: 'auto', fallback: 'en', secure: false }
  t.alike(speech.checkOf({ ...read, secure: undefined }, sure), { why: 'secure' })
  t.alike(speech.checkOf({ ...read, secure: true }, sure), { why: 'secure' })
  t.alike(speech.checkOf({ ...read, text: '```js\nx()\n```' }, sure), { why: 'empty' })
  t.alike(speech.checkOf({ ...read, voices: { pt: 'M2' } }, sure), {
    pieces: ['Olá a todos.'],
    language: 'pt',
    voice: 'M2'
  })
  t.is(speech.checkOf({ ...read, fallback: 'pt-BR' }, () => '').language, 'pt', 'unsure: the app’s')
  const broken = () => {
    throw new Error('no detector')
  }
  t.is(speech.checkOf(read, broken).language, 'en', 'a detector that fails: the app’s')
  t.is(speech.checkOf({ ...read, language: 'es' }, broken).language, 'es')
  t.alike(
    speech.checkOf({ ...read, fallback: 'zh' }, () => ''),
    { why: 'language' }
  )
  t.is(speech.checkOf({ ...read, voices: null }, sure).voice, 'F1')
})

test('should cut the text in pieces, the first one short', (t) => {
  const sentence = 'This sentence is about forty characters. '
  const pieces = speech.piecesOf(sentence.repeat(30).trim())
  t.ok(pieces[0].length <= 120)
  t.ok(pieces.every((piece) => piece.length <= speech.PIECE))
  t.is(pieces.join(' '), sentence.repeat(30).trim())
  const long = 'word, '.repeat(100).trim()
  const cut = speech.piecesOf(long)
  t.ok(cut.every((piece) => piece.length <= speech.PIECE))
  t.is(cut.join(' ').replace(/\s+/g, ' '), long)
  t.alike(speech.piecesOf(''), [])
  const words = 'あ'.repeat(600)
  const hard = speech.piecesOf(words)
  t.ok(hard.every((piece) => piece.length <= speech.PIECE))
  t.is(hard.join(''), words)
})

test('should send the samples as base64 of their bytes', (t) => {
  const samples = new Int16Array([1, -1, 256])
  t.is(speech.base64Of(samples), Buffer.from(samples.buffer).toString('base64'))
  const view = new Int16Array(samples.buffer, 2, 1)
  t.is(speech.base64Of(view), Buffer.from([0xff, 0xff]).toString('base64'))
})

async function sdkHere() {
  if (typeof Bare === 'undefined') return null
  const os = require('bare-os')
  const sdk = await import('@qvac/inference')
  const list = asr.listing(path.join(os.homedir(), '.qvac', 'models'))
  if (!asr.isCached(sdk[speech.MODEL], list, os.platform())) return null
  const { ttsPlugin } = await import('@qvac/inference/tts-ggml/plugin')
  sdk.registerPlugin(ttsPlugin)
  return sdk
}

test('should speak Portuguese, Spanish, Arabic and English with Supertonic 3', async (t) => {
  const sdk = await sdkHere()
  if (!sdk) {
    t.pass('skipped: needs Bare and Supertonic 3 in ~/.qvac/models')
    return
  }
  t.teardown(() => sdk.close())
  const lines = {
    pt: 'Decidimos lançar na sexta.',
    es: 'Decidimos lanzar el viernes.',
    ar: 'قررنا الإطلاق يوم الجمعة.',
    en: 'We decided to ship on Friday.'
  }
  for (const [language, text] of Object.entries(lines)) {
    const modelId = await sdk.loadModel({
      modelSrc: sdk[speech.MODEL],
      modelConfig: speech.configOf(language, 'M1')
    })
    const run = sdk.textToSpeech({
      modelId,
      text: speech.piecesOf(speech.textOf(text))[0],
      stream: false
    })
    const pcm = Int16Array.from(await run.buffer)
    const samples = pcm.length
    const rate = await run.sampleRate
    t.ok(
      pcm.some((sample) => Math.abs(sample) > 1000),
      language + ': not silence'
    )
    await sdk.unloadModel({ modelId })
    t.is(rate, 44100, language + ' at 44.1 kHz')
    t.ok(
      samples / rate > 0.8 && samples / rate < 6,
      language + ': ' + (samples / rate).toFixed(1) + ' s'
    )
  }
})
