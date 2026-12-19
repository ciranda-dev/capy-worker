const test = require('brittle')
const fs = require('fs')
const path = require('path')
const asr = require('../workers/lib/asr')

// The transcription models: which engine a registry constant runs on, the config each
// is loaded with, and where one is on disk. A models directory is built here, with files of the
// sizes the registry gives, so nothing reads the real ~/.qvac

const WHISPER = {
  engine: 'whispercpp-transcription',
  registryPath: 'x/ggml-base.bin',
  expectedSize: 10
}
const PARAKEET = {
  engine: 'parakeet-transcription',
  registryPath: 'qvac/ggml/parakeet/p.q8_0.gguf',
  expectedSize: 20
}

function modelsDir(t) {
  return t.tmp()
}

function file(where, size) {
  fs.mkdirSync(path.dirname(where), { recursive: true })
  fs.writeFileSync(where, Buffer.alloc(size))
}

test('should tell the engine and load Parakeet without a language or audio format', (t) => {
  t.is(asr.engineOf(WHISPER), 'whisper')
  t.is(asr.engineOf(PARAKEET), 'parakeet')
  t.is(asr.engineOf(undefined), 'whisper', 'no constant: the default engine')
  t.alike(asr.loadConfig(WHISPER, 'pt'), { audioFormat: 's16le', language: 'pt' })
  t.alike(asr.loadConfig(PARAKEET, 'pt'), {}, "Parakeet's strict schema takes neither")
  t.alike(
    asr.loadConfig(WHISPER, 'pt', { gpu: true }),
    { audioFormat: 's16le', language: 'pt', contextParams: { useGpu: true } },
    'Whisper can be given the GPU'
  )
  t.alike(asr.loadConfig(PARAKEET, 'pt', { gpu: true }), {}, 'Parakeet is not')
  t.alike([...asr.GPU], ['WHISPER_LARGE_V3_TURBO'], 'only the Turbo is worth it')
  t.alike(asr.ENGINES, ['whispercpp-transcription', 'parakeet-transcription'])
})

const VAD = {
  engine: 'whispercpp-transcription',
  registryPath: 'ggml-org/whisper-vad/resolve/abc/ggml-silero-v5.1.2.bin',
  expectedSize: 3
}

test('should load a Whisper with the Silero voice activity model, Parakeet without (12b)', (t) => {
  t.is(asr.VAD, 'VAD_SILERO_5_1_2', "the registry's constant")
  t.alike(asr.loadConfig(WHISPER, 'auto', { vad: VAD }), {
    audioFormat: 's16le',
    language: 'auto',
    vadModelSrc: VAD,
    vadParams: { threshold: 0.5, minSpeechDurationMs: 250, speechPadMs: 200 }
  })
  t.alike(
    asr.loadConfig(WHISPER, 'pt', { vad: VAD, gpu: true }).contextParams,
    { useGpu: true },
    'with the GPU too'
  )
  t.alike(asr.loadConfig(PARAKEET, 'pt', { vad: VAD }), {}, "Parakeet's strict schema takes none")
  t.not(asr.loadConfig(WHISPER, 'pt', { vad: VAD }).vadParams, asr.VAD_PARAMS, 'a copy each')
  t.absent(asr.loadConfig(WHISPER, 'pt', { vad: null }).vadModelSrc, 'an SDK without one')
})

test('should count a Whisper as here only with its voice activity model (12b)', async (t) => {
  const dir = await modelsDir(t)
  file(path.join(dir, 'abc_ggml-base.bin'), 10)
  file(path.join(dir, 'p_p.q8_0.gguf'), 20)
  let list = asr.listing(dir)
  t.is(asr.isCached(WHISPER, list, 'linux', VAD), false, 'the model alone is not all of it')
  t.is(asr.isCached(WHISPER, list, 'linux'), true, 'an SDK with no voice model: the file is all')
  t.is(asr.isCached(PARAKEET, list, 'linux', VAD), true, 'Parakeet needs none')
  file(path.join(dir, 'v_ggml-silero-v5.1.2.bin'), 2)
  list = asr.listing(dir)
  t.is(asr.isCached(WHISPER, list, 'linux', VAD), false, 'a part of the voice model is not it')
  t.is(asr.isCached(VAD, list, 'linux', VAD), false)
  file(path.join(dir, 'v_ggml-silero-v5.1.2.bin'), 3)
  list = asr.listing(dir)
  t.is(asr.isCached(WHISPER, list, 'linux', VAD), true, 'both here')
  t.is(asr.isCached(VAD, list, 'linux', VAD), true, 'the voice model itself')
})

test('should remove the voice activity model with the last Whisper only (12b)', async (t) => {
  const dir = await modelsDir(t)
  const SMALL = { ...WHISPER, registryPath: 'x/ggml-small.bin' }
  file(path.join(dir, 'v_ggml-silero-v5.1.2.bin'), 3)
  file(path.join(dir, 'abc_ggml-small.bin'), 4) // a part of another Whisper
  const others = [WHISPER, SMALL, PARAKEET, VAD]
  t.alike(asr.vadLeft(VAD, others, asr.listing(dir), 'linux'), [], 'another Whisper keeps it')
  fs.rmSync(path.join(dir, 'abc_ggml-small.bin'))
  file(path.join(dir, 'p_p.q8_0.gguf'), 20)
  t.alike(
    asr.vadLeft(VAD, others, asr.listing(dir), 'linux'),
    [{ path: path.join(dir, 'v_ggml-silero-v5.1.2.bin'), whole: true }],
    'Parakeet does not use it: it goes'
  )
  t.alike(asr.vadLeft(null, others, asr.listing(dir), 'linux'), [], 'an SDK without one')
})

test('should report the spoken language only for a Whisper that was told one', (t) => {
  t.is(asr.spokenOf(WHISPER, 'pt'), 'pt')
  t.is(asr.spokenOf(WHISPER, 'auto'), '', 'detecting says nothing')
  t.is(asr.spokenOf(WHISPER, ''), '')
  t.is(asr.spokenOf(WHISPER, undefined), '')
  t.is(asr.spokenOf(PARAKEET, 'pt'), '', 'Parakeet always detects')
})

test('should tell the language of what was said only when the detector is sure', (t) => {
  const { detectMultiple } = require('@qvac/langdetect-text')
  const of = (text) => asr.detectedOf(text, detectMultiple)
  t.is(of('Agora estou tentando fazer uma decisão.'), 'pt')
  t.is(of('Um projeto em São Paulo, né, e aí a gente vai ver.'), 'pt')
  t.is(of('Bueno, pues, el proyecto va bien, ¿no?'), 'es')
  t.is(of('Ich glaube, er hat um drei Uhr angerufen.'), 'de')
  t.is(of('يعني، طيب، المشروع جاهز للإطلاق؟'), 'ar')
  t.is(of('So I think we should, um, ship it on Friday.'), 'en')
  t.is(of('Sim.'), '', 'too short to tell')
  t.is(of('Tá bom.'), '', 'two languages about as likely: no guess')
  t.is(of('   '), '')
  t.is(of(null), '')
  // whatever the detector says, only a sure code of a few letters is kept
  t.is(
    asr.detectedOf('x', () => []),
    ''
  )
  t.is(
    asr.detectedOf('x', () => [{ code: 7, probability: 1 }]),
    ''
  )
  t.is(
    asr.detectedOf('x', () => [{ code: 'pt', probability: 0.9 }]),
    'pt',
    'one guess alone'
  )
})

test('should find a plain file only when it has the registry size', async (t) => {
  const dir = await modelsDir(t)
  t.alike(asr.listing(path.join(dir, 'none')).names, [], 'no directory: nothing')
  file(path.join(dir, 'abc_ggml-base.bin'), 4)
  file(path.join(dir, 'other_file.bin'), 10)
  let list = asr.listing(dir)
  t.is(asr.isCached(WHISPER, list, 'linux'), false, 'a part of it is not it')
  t.is(asr.entriesOf(WHISPER, list, 'linux').length, 1, 'but it is listed, to be removed')
  file(path.join(dir, 'abc_ggml-base.bin'), 10)
  list = asr.listing(dir)
  t.is(asr.isCached(WHISPER, list, 'linux'), true)
  t.alike(asr.entriesOf(WHISPER, list, 'linux'), [
    { path: path.join(dir, 'abc_ggml-base.bin'), whole: true }
  ])
  t.is(asr.isCached({ ...WHISPER, expectedSize: undefined }, list, 'linux'), true, 'no size')
  t.is(asr.isCached(PARAKEET, list, 'linux'), false, 'another model is not here')
})

test('should read nothing from what is not a registry model', async (t) => {
  const list = asr.listing(await modelsDir(t))
  t.alike(asr.entriesOf(null, list, 'darwin'), [])
  t.alike(asr.entriesOf('WHISPER', list, 'darwin'), [])
  t.alike(asr.entriesOf({ engine: 'x' }, list, 'darwin'), [], 'no file name')
  t.alike(asr.entriesOf({ src: 'registry://s3/a/b.bin' }, list, 'darwin'), [], 'src names it')
  t.is(asr.isCached(undefined, list, 'darwin'), false)
})

test('should wait for the Core ML encoder on a Mac before a set is whole', async (t) => {
  const dir = await modelsDir(t)
  const set = path.join(dir, 'sets', 'key1')
  file(path.join(set, 'p.q8_0.gguf'), 20)
  let list = asr.listing(dir)
  t.is(asr.isCached(PARAKEET, list, 'darwin'), false, 'the model alone, on a Mac, is not all')
  t.is(asr.isCached(PARAKEET, list, 'linux'), true, 'elsewhere there is no encoder to wait for')
  t.is(asr.entriesOf(PARAKEET, list, 'darwin')[0].path, set, 'the entry is the set directory')

  // The SDK's list of what it brought, written when the set is all here
  const marker = (files) => fs.writeFileSync(path.join(set, '.coreml-companions.json'), files)
  const listed = {
    files: [
      { targetName: 'p.q8_0.gguf', expectedSize: 20 },
      { targetName: 'p-encoder.mlmodelc/weights/weight.bin', expectedSize: 5 }
    ]
  }
  marker(JSON.stringify(listed))
  t.is(asr.isCached(PARAKEET, asr.listing(dir), 'darwin'), false, 'its encoder is not here')
  file(path.join(set, 'p-encoder.mlmodelc/weights/weight.bin'), 4)
  t.is(asr.isCached(PARAKEET, asr.listing(dir), 'darwin'), false, 'a part of it is not it')
  file(path.join(set, 'p-encoder.mlmodelc/weights/weight.bin'), 5)
  t.is(asr.isCached(PARAKEET, asr.listing(dir), 'darwin'), true, 'all of it')

  file(path.join(set, 'p.q8_0.gguf'), 19)
  t.is(asr.isCached(PARAKEET, asr.listing(dir), 'darwin'), false, 'the model itself is a part')
  file(path.join(set, 'p.q8_0.gguf'), 20)

  marker('not json')
  t.is(asr.isCached(PARAKEET, asr.listing(dir), 'darwin'), false, 'a broken list')
  marker(JSON.stringify({ files: [] }))
  t.is(asr.isCached(PARAKEET, asr.listing(dir), 'darwin'), false, 'an empty list')
  marker(JSON.stringify({}))
  t.is(asr.isCached(PARAKEET, asr.listing(dir), 'darwin'), false, 'no list')
  marker(JSON.stringify({ files: [null] }))
  t.is(asr.isCached(PARAKEET, asr.listing(dir), 'darwin'), false, 'a list of nothing')
  marker(JSON.stringify({ files: [{ targetName: 5 }] }))
  t.is(asr.isCached(PARAKEET, asr.listing(dir), 'darwin'), false, 'a name that is no name')
  marker(JSON.stringify({ files: [{ targetName: 'p.q8_0.gguf' }] }))
  t.is(asr.isCached(PARAKEET, asr.listing(dir), 'darwin'), true, 'a file with no size: it is here')
  list = asr.listing(dir)
  t.is(asr.entriesOf(WHISPER, list, 'darwin').length, 0, 'the set is no other model’s')
})

test('should list a plain file and a set of the same model both, for removal', async (t) => {
  const dir = await modelsDir(t)
  file(path.join(dir, 'old_p.q8_0.gguf'), 7) // what an older SDK left
  file(path.join(dir, 'sets', 'key1', 'p.q8_0.gguf'), 20)
  const entries = asr.entriesOf(PARAKEET, asr.listing(dir), 'linux')
  t.is(entries.length, 2)
  t.alike(
    entries.map((entry) => entry.whole),
    [false, true]
  )
})

test('should report the whole set’s progress when a model comes with companions', (t) => {
  t.alike(asr.progressOf({ percentage: 40, downloaded: 4, total: 10 }), {
    percentage: 40,
    downloaded: 4,
    total: 10
  })
  t.alike(
    asr.progressOf({
      percentage: 100,
      downloaded: 750,
      total: 750,
      fileSetInfo: { overallPercentage: 62, overallDownloaded: 750, overallTotal: 1211 }
    }),
    { percentage: 62, downloaded: 750, total: 1211 },
    'the first file is done, the set is not'
  )
  t.alike(
    asr.progressOf({ percentage: 5, fileSetInfo: { overallTotal: 0 } }),
    { percentage: 5, downloaded: 0, total: 0 },
    'a set that says nothing'
  )
  t.alike(
    asr.progressOf({ fileSetInfo: { overallTotal: 10 } }),
    { percentage: 0, downloaded: 0, total: 10 },
    'a set with no numbers yet'
  )
  t.alike(asr.progressOf(undefined), { percentage: 0, downloaded: 0, total: 0 })
})

// A Bergamot model as QVAC's registry lists it: a set of files in sets/<setKey>/
const BERGAMOT = {
  engine: 'nmtcpp-translation',
  registryPath: 'b/aren/model.aren.bin',
  expectedSize: 6,
  companionSet: {
    setKey: 'afb8',
    primaryKey: 'modelPath',
    files: [
      { key: 'modelPath', targetName: 'model.aren.bin', expectedSize: 6 },
      { key: 'lexPath', targetName: 'lex.aren.bin', expectedSize: 3 },
      { key: 'metadataPath', targetName: 'metadata.json', expectedSize: 2 }
    ]
  }
}

test('should read a model’s set of files only when the registry gives a sound one', (t) => {
  t.alike(asr.companionOf(BERGAMOT), { setKey: 'afb8', files: BERGAMOT.companionSet.files })
  t.is(asr.setSizeOf(BERGAMOT), 11, 'all its files')
  t.is(asr.companionOf(WHISPER), null, 'one file')
  t.is(asr.companionOf(null), null)
  t.is(asr.companionOf('BERGAMOT_AR_EN'), null)
  const withSet = (companionSet) => ({ ...BERGAMOT, companionSet })
  t.is(asr.companionOf(withSet('x')), null, 'not an object')
  t.is(asr.companionOf(withSet({ setKey: '', files: BERGAMOT.companionSet.files })), null)
  t.is(asr.companionOf(withSet({ setKey: 7, files: BERGAMOT.companionSet.files })), null)
  t.is(asr.companionOf(withSet({ setKey: '../x', files: BERGAMOT.companionSet.files })), null)
  t.is(asr.companionOf(withSet({ setKey: '..', files: BERGAMOT.companionSet.files })), null)
  t.is(asr.companionOf(withSet({ setKey: 'k' })), null, 'no files')
  t.is(asr.companionOf(withSet({ setKey: 'k', files: [] })), null)
  t.alike(
    asr.companionOf(
      withSet({
        setKey: 'k',
        files: [null, 5, { targetName: '' }, { targetName: '../up' }, { targetName: 'a/b' }]
      })
    ),
    { setKey: 'k', files: [{ targetName: 'a/b' }] },
    'only the files that name one inside the set'
  )
  t.is(asr.setSizeOf(WHISPER), null, 'no set')
  t.is(asr.setSizeOf(withSet({ setKey: 'k', files: [{ targetName: 'a' }] })), 0, 'no sizes')
})

test('should count a set as here only when every one of its files is (1.0.14)', async (t) => {
  const dir = await modelsDir(t)
  const set = path.join(dir, 'sets', 'afb8')
  t.is(asr.setHere(BERGAMOT, asr.listing(dir)), false, 'nothing yet')
  file(path.join(set, 'model.aren.bin'), 6)
  file(path.join(set, 'lex.aren.bin'), 3)
  t.is(asr.setHere(BERGAMOT, asr.listing(dir)), false, 'its metadata is missing')
  file(path.join(set, 'metadata.json'), 1)
  t.is(asr.setHere(BERGAMOT, asr.listing(dir)), false, 'a part of a file')
  file(path.join(set, 'metadata.json'), 2)
  t.is(asr.setHere(BERGAMOT, asr.listing(dir)), true, 'all of it, also on a Mac')
  t.is(asr.setHere(WHISPER, asr.listing(dir)), false, 'not a set')
})

test('should find only what is under its size after a download stopped (1.0.14)', async (t) => {
  const dir = await modelsDir(t)
  t.alike(asr.partialOf(WHISPER, asr.listing(dir)), [], 'nothing came')
  file(path.join(dir, 'abc_ggml-base.bin'), 4)
  file(path.join(dir, 'other_file.bin'), 1)
  t.alike(
    asr.partialOf(WHISPER, asr.listing(dir)),
    [path.join(dir, 'abc_ggml-base.bin')],
    'the part that came, and nothing of another model'
  )
  file(path.join(dir, 'abc_ggml-base.bin'), 10)
  t.alike(asr.partialOf(WHISPER, asr.listing(dir)), [], 'a whole file is never taken')
  file(path.join(dir, 'abc_ggml-base.bin'), 4)
  t.alike(
    asr.partialOf({ ...WHISPER, expectedSize: undefined }, asr.listing(dir)),
    [],
    'nor one whose size nobody knows'
  )
  t.alike(asr.partialOf(null, asr.listing(dir)), [])
  t.alike(asr.partialOf({ engine: 'x' }, asr.listing(dir)), [], 'no file name')

  // Parakeet in a set of its own (a Mac's Core ML encoder beside it): its file only
  const coreml = path.join(dir, 'sets', 'key1')
  file(path.join(coreml, 'p.q8_0.gguf'), 12)
  file(path.join(coreml, 'p-encoder.mlmodelc', 'weights', 'weight.bin'), 3)
  t.alike(asr.partialOf(PARAKEET, asr.listing(dir)), [path.join(coreml, 'p.q8_0.gguf')])
  file(path.join(coreml, 'p.q8_0.gguf'), 20)
  t.alike(asr.partialOf(PARAKEET, asr.listing(dir)), [], 'whole: the set is not taken apart')

  // A Bergamot set: each of its files under its size, the primary one listed once
  const set = path.join(dir, 'sets', 'afb8')
  file(path.join(set, 'model.aren.bin'), 2)
  file(path.join(set, 'lex.aren.bin'), 3)
  t.alike(asr.partialOf(BERGAMOT, asr.listing(dir)), [path.join(set, 'model.aren.bin')])
  file(path.join(set, 'model.aren.bin'), 6)
  file(path.join(set, 'lex.aren.bin'), 1)
  file(path.join(set, 'metadata.json'), 2)
  t.alike(asr.partialOf(BERGAMOT, asr.listing(dir)), [path.join(set, 'lex.aren.bin')])
  file(path.join(set, 'lex.aren.bin'), 3)
  t.alike(asr.partialOf(BERGAMOT, asr.listing(dir)), [], 'a whole set, on a Mac too')
})

test('should take a set’s file whose size nobody gives as it is (1.0.14)', async (t) => {
  const dir = await modelsDir(t)
  const unsized = {
    ...BERGAMOT,
    expectedSize: undefined,
    companionSet: { setKey: 'k2', files: [{ targetName: 'model.aren.bin' }] }
  }
  file(path.join(dir, 'sets', 'k2', 'model.aren.bin'), 1)
  t.is(asr.setHere(unsized, asr.listing(dir)), true, 'here, at whatever size')
  t.alike(asr.partialOf(unsized, asr.listing(dir)), [], 'and never taken as a part')
})

test("should give a model's own file only when all of it is here (1.0.19)", async (t) => {
  const dir = await modelsDir(t)
  const list = () => asr.listing(dir)
  t.is(asr.fileOf(WHISPER, list(), 'linux'), null, 'nothing here')
  file(path.join(dir, 'abc_ggml-base.bin'), 4)
  t.is(asr.fileOf(WHISPER, list(), 'linux'), null, 'a part of it is not it')
  file(path.join(dir, 'abc_ggml-base.bin'), 10)
  t.is(asr.fileOf(WHISPER, list(), 'linux'), path.join(dir, 'abc_ggml-base.bin'), 'its file')
  t.is(asr.fileOf(null, list(), 'linux'), null)

  // a set: the model's file in the set's directory, once the set is whole
  const set = path.join(dir, 'sets', 'key1')
  file(path.join(set, 'p.q8_0.gguf'), 20)
  t.is(asr.fileOf(PARAKEET, list(), 'darwin'), null, 'its Core ML encoder is not here yet')
  t.is(
    asr.fileOf(PARAKEET, list(), 'linux'),
    path.join(set, 'p.q8_0.gguf'),
    'the file, not the set'
  )
  t.alike(
    asr.entriesOf(PARAKEET, list(), 'linux'),
    [{ path: set, whole: true }],
    'what removal reads is unchanged'
  )
})

test("should count a Mac's Parakeet encoder from its files on disk, and guess nothing (1.0.18b)", async (t) => {
  const dir = await modelsDir(t)
  const set = path.join(dir, 'sets', 'key1')
  const list = () => asr.listing(dir)
  t.is(asr.companionBytesOf(PARAKEET, list(), 'darwin'), null, 'nothing here')
  file(path.join(dir, 'abc_p.q8_0.gguf'), 20)
  t.is(asr.companionBytesOf(PARAKEET, list(), 'linux'), null, 'a plain file has none')
  file(path.join(set, 'p.q8_0.gguf'), 20)
  t.is(asr.companionBytesOf(PARAKEET, list(), 'darwin'), null, 'a set with no list of its files')
  const marker = (files) =>
    fs.writeFileSync(path.join(set, '.coreml-companions.json'), JSON.stringify({ files }))
  const listed = [
    { targetName: 'p.q8_0.gguf', expectedSize: 20 },
    { targetName: 'p-encoder.mlmodelc/weights/weight.bin', expectedSize: 5 },
    { targetName: 'p-encoder.mlmodelc/model.mil', expectedSize: 3 }
  ]
  marker(listed)
  t.is(asr.companionBytesOf(PARAKEET, list(), 'darwin'), null, 'a listed file is not here')
  file(path.join(set, 'p-encoder.mlmodelc/weights/weight.bin'), 5)
  file(path.join(set, 'p-encoder.mlmodelc/model.mil'), 3)
  t.is(asr.companionBytesOf(PARAKEET, list(), 'darwin'), 8, 'the encoder, the model itself not')
  marker([...listed, null])
  t.is(asr.companionBytesOf(PARAKEET, list(), 'darwin'), null, 'a list of what is not a file')
  fs.writeFileSync(path.join(set, '.coreml-companions.json'), JSON.stringify({}))
  t.is(asr.companionBytesOf(PARAKEET, list(), 'darwin'), null, 'no list')
})
