const { performance } = require('perf_hooks')
const test = require('brittle')
const fit = require('../workers/lib/modelfit')

const GIB = 1024 * 1024 * 1024
const FREE = 16534585344
const host = (usedBytes, freeBytes = FREE) => ({
  id: 'host',
  unified: true,
  usedBytes,
  freeBytes,
  totalBytes: 25769803776
})
const WHISPER_ALONE = {
  verdict: 'fits',
  pools: [host(476528960)],
  models: [{ status: 'fits', devices: [{ ...host(476528960), id: 'CPU', name: 'CPU' }], stats: {} }]
}
const QWEN8B = { engine: 'llamacpp-completion', name: 'QWEN3_8B_INST_Q4_K_M' }
const PARAKEET = { engine: 'parakeet-transcription', name: 'PARAKEET_TDT_0_6B_V3_Q8_0' }

test('a machine is its platform, arch and memory', (t) => {
  t.is(
    fit.machineOf({ platform: 'darwin', arch: 'arm64', totalmem: 25769803776 }),
    'darwin-arm64-25769803776'
  )
  t.is(fit.machineOf({}), '?-?-?', 'what it can not tell is said so')
})

test('a candidate names its type, so QVAC fills its device as a load does', (t) => {
  const config = { ctxSize: 8192 }
  t.alike(fit.candidateOf(QWEN8B, config), {
    modelType: 'llamacpp-completion',
    modelSrc: QWEN8B,
    modelConfig: config
  })
  t.alike(fit.candidateOf(PARAKEET).modelConfig, {}, 'no config: the plugin defaults')
  t.is(fit.candidateOf(null), null)
  t.is(fit.candidateOf({ name: 'X' }), null, 'no engine: nothing to ask')
  t.alike(fit.inputOf(['a']), { models: ['a'] }, 'the models alone: QVAC 0.26 sums what they hold')
})

test('a model is asked alone, then beside each model Capy runs with it that is here', (t) => {
  const partners = { asr: 'WHISPER_BASE_Q8_0', llm: 'QWEN3_1_7B_INST_Q4', embed: 'EMBEDDINGGEMMA' }
  const llm = fit.setsOf('llm', 'QWEN3_8B_INST_Q4_K_M', partners)
  t.alike(llm, [
    { names: ['QWEN3_8B_INST_Q4_K_M'], kinds: ['llm'], beside: null, execution: 'sequential' },
    {
      names: ['WHISPER_BASE_Q8_0', 'QWEN3_8B_INST_Q4_K_M'],
      kinds: ['asr', 'llm'],
      beside: 'asr',
      execution: 'concurrent'
    },
    {
      names: ['EMBEDDINGGEMMA', 'QWEN3_8B_INST_Q4_K_M'],
      kinds: ['embed', 'llm'],
      beside: 'embed',
      execution: 'sequential'
    }
  ])
  const whisper = fit.setsOf('asr', 'WHISPER_SMALL_Q8_0', partners)
  t.alike(whisper[1].names, ['WHISPER_SMALL_Q8_0', 'QWEN3_1_7B_INST_Q4'], 'transcription first')
  t.is(whisper[1].beside, 'llm')
  t.is(fit.setsOf('embed', 'EMBEDDINGGEMMA', partners)[1].beside, 'llm')
  t.is(whisper[1].execution, 'concurrent', 'transcribed while the minutes model writes')
  t.is(fit.setsOf('embed', 'EMBEDDINGGEMMA', partners)[1].execution, 'sequential')
  t.is(fit.setsOf('llm', 'QWEN3_1_7B_INST_Q4', { llm: 'QWEN3_1_7B_INST_Q4' }).length, 1)
  t.is(fit.setsOf('llm', 'X', { asr: null, embed: '' }).length, 1, 'no partner here: alone only')
  t.is(fit.setsOf('asr', 'X', { llm: 'X' }).length, 1, 'never beside itself')
  t.is(fit.setsOf('asr', 'X').length, 1, 'no partners at all')
  t.is(fit.setsOf('vad', 'X', partners).length, 1, 'a kind with none')
})

test('a translation model is asked alone and beside the transcription model, both at work in a call', (t) => {
  const partners = { asr: 'WHISPER_BASE_Q8_0', llm: 'QWEN3_1_7B_INST_Q4', embed: 'EMBEDDINGGEMMA' }
  t.alike(fit.setsOf('nmt', 'BERGAMOT_EN_PT', partners), [
    { names: ['BERGAMOT_EN_PT'], kinds: ['nmt'], beside: null, execution: 'sequential' },
    {
      names: ['WHISPER_BASE_Q8_0', 'BERGAMOT_EN_PT'],
      kinds: ['asr', 'nmt'],
      beside: 'asr',
      execution: 'concurrent'
    }
  ])
  t.is(fit.setsOf('nmt', 'BERGAMOT_EN_PT', { llm: 'Q' }).length, 1, 'no transcription model here')
  t.alike(
    fit.setsOf('asr', 'WHISPER_BASE_Q8_0', partners).map((set) => set.beside),
    [null, 'llm'],
    "the transcription model's own answer is unchanged"
  )
  const kindOf = (name) => (name.startsWith('B') ? 'nmt' : 'asr')
  t.alike(
    fit
      .setsFor(['BERGAMOT_EN_PT', 'BERGAMOT_PT_EN'], kindOf, { asr: 'W' })
      .map((set) => set.names.join('+')),
    ['BERGAMOT_EN_PT', 'W+BERGAMOT_EN_PT', 'BERGAMOT_PT_EN', 'W+BERGAMOT_PT_EN']
  )

  const cache = new fit.FitCache({ machine: 'm', now: () => 0 })
  const [alone, pair] = fit.setsOf('nmt', 'BERGAMOT_EN_PT', partners)
  cache.set(alone, { verdict: 'fits', need: null, needs: null, free: 3 * GIB, at: 1 })
  t.is(fit.answerOf({ cache, kind: 'nmt', model: 'BERGAMOT_EN_PT', partners }).verdict, 'fits')
  cache.set(pair, { verdict: 'too-large', need: 3 * GIB, needs: 'about', free: 2 * GIB, at: 1 })
  t.alike(fit.answerOf({ cache, kind: 'nmt', model: 'BERGAMOT_EN_PT', partners }), {
    verdict: 'tight',
    need: 3 * GIB,
    needs: 'about',
    free: 2 * GIB,
    beside: 'asr'
  })
})

test("a request asks each set once, a pair being both partners' set", (t) => {
  const kindOf = (name) => (name.startsWith('W') ? 'asr' : 'llm')
  const sets = fit.setsFor(['W1', 'Q1', 'Q2'], kindOf, { asr: 'W1', llm: 'Q1' })
  t.alike(
    sets.map((set) => set.names.join('+')),
    ['W1', 'W1+Q1', 'Q1', 'Q2', 'W1+Q2'],
    'W1 beside Q1 is asked once, for both cards'
  )
  t.alike(fit.setsFor([], kindOf), [])
  t.is(fit.setsFor(['Q1'], kindOf).length, 1, 'no partners')
})

test('an answer becomes a reading: the verdict, what is free and what the load takes', (t) => {
  t.alike(fit.readingOf(WHISPER_ALONE, 2), {
    verdict: 'fits',
    need: null,
    needs: null,
    free: FREE,
    at: 2
  })
  const qwen8b = { verdict: 'does-not-fit', pools: [host(6100606976, 4 * GIB)], models: [] }
  t.alike(fit.readingOf(qwen8b, 7), {
    verdict: 'too-large',
    need: 6100606976,
    needs: 'about',
    free: 4 * GIB,
    at: 7
  })
  const margin = { verdict: 'does-not-fit', pools: [host(3 * GIB, 4 * GIB)], models: [] }
  t.is(fit.readingOf(margin, 1).need, null, "under what is free, the engine's margin said no")
  t.is(fit.readingOf(margin, 1).verdict, 'too-large')
  const gpu = { id: '0000:01:00.0', unified: false, usedBytes: 7 * GIB, freeBytes: 6 * GIB }
  const split = fit.readingOf({ verdict: 'does-not-fit', pools: [host(GIB), gpu] }, 3)
  t.is(split.need, 7 * GIB, 'the numbers of the pool it fills most')
  t.is(split.free, 6 * GIB)
  const unknown = fit.readingOf(
    {
      verdict: 'unknown',
      pools: [],
      models: [{ status: 'unknown', devices: [], stats: {}, reason: 'no fitter' }]
    },
    4
  )
  t.alike(unknown, { verdict: 'unknown', need: null, needs: null, free: null, at: 4 })
  t.alike(fit.readingOf(null, 5), {
    verdict: 'unknown',
    need: null,
    needs: null,
    free: null,
    at: 5
  })
  t.is(fit.readingOf({ verdict: 'likely-fits' }, 6).verdict, 'unknown', 'a word it never says')
  t.is(fit.readingOf({ verdict: 'fits', pools: [host(1, -1)] }, 6).free, null, 'no size')
  t.is(fit.readingOf({ verdict: 'fits', pools: 'host' }, 6).free, null)
  const noFree = { verdict: 'does-not-fit', pools: [{ id: 'host', usedBytes: 2 * GIB }] }
  t.is(fit.readingOf(noFree, 6).need, 2 * GIB, 'no free to compare it to')
  const unmeasured = { id: 'MTL0', unified: false, usedBytes: GIB }
  const first = fit.readingOf({ verdict: 'does-not-fit', pools: [unmeasured, host(8 * GIB)] }, 6)
  t.is(first.need, GIB, 'a pool with no free figure is the fullest')
  t.is(first.free, null)
  const fuller = fit.readingOf({ verdict: 'does-not-fit', pools: [gpu, host(GIB)] }, 6)
  t.is(fuller.need, 7 * GIB, 'the fuller pool stays first')
})

test('the first reason QVAC gave for a model of a set', (t) => {
  const answer = {
    models: [
      { status: 'fits' },
      { status: 'unknown', reason: 'no fitter for model type nmt' },
      { status: 'unknown', reason: 'later' }
    ]
  }
  t.is(fit.reasonOf(answer), 'no fitter for model type nmt')
  t.is(fit.reasonOf(WHISPER_ALONE), '')
  t.is(fit.reasonOf({ models: 'x' }), '')
  t.is(fit.reasonOf(null), '')
})

test('a load says what the engine measured on the real file', (t) => {
  const over = fit.probeReadingOf(
    {
      verdict: 'does-not-fit',
      pools: [host(6 * GIB, 9 * GIB)],
      models: [{ status: 'does-not-fit', devices: [], stats: {}, reason: 'over' }]
    },
    9
  )
  t.alike(over, { verdict: 'too-large', need: 6 * GIB, needs: 'about', free: null, at: 9 })
  t.is(fit.probeReadingOf({ verdict: 'does-not-fit' }, 1).need, null, 'no pools')
  t.is(
    fit.probeReadingOf({ verdict: 'does-not-fit', pools: [host(0)] }, 1).need,
    null,
    'nothing measured'
  )
  const fine = fit.probeReadingOf(WHISPER_ALONE, 1)
  t.is(fine.verdict, 'fits')
  t.is(fine.need, null)
  t.is(fit.probeReadingOf({ verdict: 'fit' }, 1).verdict, 'unknown', 'a word it no longer says')
  t.is(fit.probeReadingOf({ verdict: 'unknown' }, 1).verdict, 'unknown')
  t.is(fit.probeReadingOf(undefined, 1).verdict, 'unknown')
})

test('the log line says the verdict, the reason and what it takes, nothing else', (t) => {
  t.is(
    fit.logOf({
      verdict: 'does-not-fit',
      pools: [host(5762 * 1048576)],
      models: [{ status: 'does-not-fit', reason: 'devices sharing one pool need more' }]
    }),
    'does-not-fit (devices sharing one pool need more), 5762 MiB'
  )
  t.is(fit.logOf(WHISPER_ALONE), 'fits, 454 MiB')
  t.is(fit.logOf({ verdict: 'fits' }), 'fits')
  t.is(fit.logOf({ models: [{ reason: 'measurement-failed' }] }), 'unknown (measurement-failed)')
  t.is(fit.logOf(null), 'no answer')
})

test('a card is told fits only when the model fits alone and beside its partners', (t) => {
  const fits = { verdict: 'fits', need: null, needs: null, free: 4 * GIB, at: 1 }
  t.alike(fit.combine({ alone: fits }), {
    verdict: 'fits',
    need: null,
    needs: null,
    free: 4 * GIB,
    beside: null
  })
  t.is(
    fit.combine({ alone: fits, pairs: [{ beside: 'asr', reading: fits }] }).verdict,
    'fits',
    'beside its partner too'
  )
  t.is(
    fit.combine({
      alone: fits,
      pairs: [{ beside: 'asr', reading: { verdict: 'unknown', at: 1 } }, { beside: 'embed' }]
    }).verdict,
    'fits',
    'a partner QVAC can not say about takes nothing away'
  )
  const tight = fit.combine({
    alone: fits,
    pairs: [
      { beside: 'asr', reading: fits },
      {
        beside: 'embed',
        reading: { verdict: 'too-large', need: 5 * GIB, needs: 'least', free: 3 * GIB, at: 1 }
      }
    ]
  })
  t.alike(tight, {
    verdict: 'tight',
    need: 5 * GIB,
    needs: 'least',
    free: 3 * GIB,
    beside: 'embed'
  })
  t.alike(fit.combine(), {
    verdict: 'unknown',
    need: null,
    needs: null,
    free: null,
    beside: null
  })
  t.is(fit.combine({ alone: { verdict: 'unknown', at: 1 } }).verdict, 'unknown')
  t.is(fit.combine({ alone: { ...fits, free: null } }).free, null)
})

test('a card is told too large with the numbers that explain it', (t) => {
  const over = { verdict: 'too-large', need: 6 * GIB, needs: 'least', free: 2 * GIB, at: 5 }
  t.alike(fit.combine({ alone: over }), {
    verdict: 'too-large',
    need: 6 * GIB,
    needs: 'least',
    free: 2 * GIB,
    beside: null
  })
  const load = { verdict: 'too-large', need: 7 * GIB, needs: 'about', free: null, at: 3 }
  t.alike(fit.combine({ alone: over, load }), {
    verdict: 'too-large',
    need: 7 * GIB,
    needs: 'about',
    free: 2 * GIB,
    beside: null
  })
  const newer = { ...load, at: 9 }
  t.is(fit.combine({ alone: over, load: newer }).free, 2 * GIB)
  t.is(fit.combine({ alone: over, load: newer }).needs, 'about')
  const fitted = { verdict: 'fits', need: null, needs: null, free: null, at: 1 }
  t.is(fit.combine({ alone: over, load: fitted }).needs, 'least')
  t.is(fit.combine({ alone: over, load: fitted }).verdict, 'too-large', 'the newer answer')
  t.is(fit.combine({ alone: { ...over, at: 0 }, load: fitted }).verdict, 'fits')
  const under = fit.combine({ alone: { ...over, free: 8 * GIB }, load: { ...load, at: 0 } })
  t.is(under.need, null)
  t.is(under.needs, null)
  t.is(under.free, 8 * GIB)
  const loadOnly = fit.combine({ load: newer })
  t.is(loadOnly.verdict, 'too-large')
  t.is(loadOnly.free, null)
  t.is(loadOnly.need, 7 * GIB, 'a need with nothing free to compare it to')
  const noNeed = fit.combine({
    alone: { verdict: 'too-large', need: null, needs: null, free: 1, at: 1 }
  })
  t.is(noNeed.need, null)
})

test("a Mac's Parakeet is answered with its Core ML encoder counted from its files (1.0.18b)", (t) => {
  t.is(fit.uncountedOf(PARAKEET, 'darwin'), true)
  t.is(fit.uncountedOf(PARAKEET, 'win32'), false)
  t.is(fit.uncountedOf(QWEN8B, 'darwin'), false)
  t.is(fit.uncountedOf(null, 'darwin'), false)
  const takes = 2900743616
  const encoder = 460806357
  const gguf = { verdict: 'fits', need: null, needs: null, free: 4 * GIB, at: 5 }
  t.alike(fit.countEncoder(gguf, { takes, encoder }), {
    verdict: 'fits',
    need: null,
    needs: null,
    free: 4 * GIB,
    at: 5,
    counted: 'coreml'
  })
  t.alike(
    fit.countEncoder({ ...gguf, free: 3 * GIB }, { takes, encoder }),
    {
      verdict: 'too-large',
      need: takes + encoder,
      needs: 'about',
      free: 3 * GIB,
      at: 5,
      counted: 'coreml'
    },
    'the GGUF fits in 3 GiB, the two do not'
  )
  const over = { verdict: 'too-large', need: null, needs: null, free: GIB, at: 1 }
  t.is(fit.countEncoder(over, { takes, encoder }), over, "QVAC's no stands: the encoder only adds")
  t.is(fit.countEncoder(null, { takes, encoder }), null)
  t.alike(
    fit.countEncoder(gguf, { takes }),
    { verdict: 'unknown', need: null, needs: null, free: null, at: 5, why: 'encoder' },
    'its encoder not on this computer: no answer, and why'
  )
  t.is(fit.countEncoder(gguf, { encoder }).verdict, 'unknown', "the GGUF's measure missing")
  t.is(fit.countEncoder({ ...gguf, free: null }, { takes, encoder }).verdict, 'unknown')
  t.is(fit.countEncoder(gguf).why, 'encoder')
  t.is(
    fit.countEncoder({ ...gguf, verdict: 'unknown' }, { takes, encoder }).verdict,
    'fits',
    "the fitter's own measure decides where QVAC's verdict was none"
  )

  const pair = { verdict: 'fits', need: null, needs: null, free: 4 * GIB, at: 6 }
  t.alike(fit.countEncoder(pair, { takes, encoder, partner: 1056782912 }), {
    verdict: 'too-large',
    need: takes + encoder + 1056782912,
    needs: 'least',
    free: 4 * GIB,
    at: 6,
    counted: 'coreml'
  })
  t.alike(
    fit.countEncoder({ ...pair, free: 8 * GIB }, { takes, encoder, partner: 1056782912 }),
    { verdict: 'unknown', need: null, needs: null, free: null, at: 6 },
    'under the floor: not known either way'
  )
  t.is(fit.countEncoder(pair, { takes, encoder: 0, partner: 0 }).verdict, 'unknown')
  t.is(fit.countEncoder(pair, { takes, encoder, partner: -1 }).verdict, 'unknown', 'no size')

  const row = (usedBytes) => ({ id: 'CPU', name: 'CPU', unified: true, usedBytes, freeBytes: 1 })
  const rows = [row(2820107712), row(80635904)]
  t.is(fit.takesOfFit({ status: 'fits', devices: rows, stats: {} }), takes)
  t.is(fit.takesOfFit({ status: 'does-not-fit', devices: [row(5)] }), 5)
  t.is(fit.takesOfFit({ status: 'fits', devices: [row(7), row(-1)] }), 7, 'a row of no size')
  t.is(
    fit.takesOfFit({ status: 'unknown', devices: [row(5)], reason: 'measurement-failed' }),
    null,
    'an unknown measures nothing'
  )
  t.is(fit.takesOfFit({ status: 'fits', devices: [] }), null)
  t.is(fit.takesOfFit({ status: 'fits', deviceBytes: 5 }), null, 'a shape it no longer gives')
  t.is(fit.takesOfFit(null), null)

  t.alike(fit.combine({ alone: fit.countEncoder(gguf, { takes, encoder }) }), {
    verdict: 'fits',
    need: null,
    needs: null,
    free: 4 * GIB,
    beside: null,
    counted: 'coreml'
  })
  const tight = fit.combine({
    alone: fit.countEncoder(gguf, { takes, encoder }),
    pairs: [{ beside: 'llm', reading: fit.countEncoder(pair, { takes, encoder, partner: GIB }) }]
  })
  t.is(tight.verdict, 'tight')
  t.is(tight.counted, 'coreml')
  t.is(
    fit.combine({ alone: fit.countEncoder({ ...gguf, free: 3 * GIB }, { takes, encoder }) })
      .counted,
    'coreml'
  )
  t.alike(fit.combine({ alone: fit.countEncoder(gguf, { takes }) }), {
    verdict: 'unknown',
    need: null,
    needs: null,
    free: null,
    beside: null,
    why: 'encoder'
  })
  t.absent('counted' in fit.combine({ alone: over }), 'nothing of the encoder counted: not said')
})

test("the cache keeps each answer per set and machine, for its time, and a model's load apart", (t) => {
  let now = 0
  const cache = new fit.FitCache({ machine: 'm', ttl: 100, now: () => now, max: 2 })
  const alone = fit.setsOf('llm', 'A')[0]
  t.is(cache.get(alone), null)
  t.is(cache.due(alone), true, 'never asked')
  const reading = { verdict: 'fits', need: null, needs: null, free: 1, at: 0 }
  cache.set(alone, reading)
  t.is(cache.get(alone), reading)
  t.is(cache.due(alone), false)
  now = 100
  t.is(cache.due(alone), true, 'asked again once its time is over')
  cache.set(alone, { ...reading, verdict: 'unknown', at: 100 })
  t.is(cache.due(alone), true, '"can not say" is asked again the next time')
  t.is(cache.keyOf(alone), 'm|sequential|A')
  const other = new fit.FitCache({ machine: 'n' })
  t.is(other.get(alone), null, 'another machine: none of it')
  cache.set(fit.setsOf('llm', 'B')[0], reading)
  cache.set(alone, reading)
  cache.set(fit.setsOf('llm', 'C')[0], reading)
  t.is(cache.get(fit.setsOf('llm', 'B')[0]), null, 'the one set longest ago goes first')
  t.is(cache.get(alone), reading)
  cache.noteLoad('A', reading)
  cache.noteLoad('B', reading)
  cache.noteLoad('A', reading)
  cache.noteLoad('C', reading)
  t.is(cache.loadOf('B'), null)
  t.is(cache.loadOf('A'), reading)
  t.is(cache.loadOf('Z'), null)
  t.ok(new fit.FitCache().ttl === fit.TTL, 'its defaults')
  t.ok(
    Math.abs(new fit.FitCache().now() - performance.now()) < 1000,
    'the monotonic clock by default'
  )
})

test("a card's answer comes from what the cache holds", (t) => {
  const cache = new fit.FitCache({ machine: 'm', now: () => 0 })
  const partners = { asr: 'W', llm: 'Q', embed: null }
  const [alone, pair] = fit.setsOf('llm', 'Q8', partners)
  t.is(fit.answerOf({ cache, kind: 'llm', model: 'Q8', partners }), null, 'nothing asked yet')
  cache.set(alone, { verdict: 'unknown', need: null, needs: null, free: null, at: 1 })
  t.is(
    fit.answerOf({ cache, kind: 'llm', model: 'Q8', partners }).verdict,
    'unknown',
    'asked, and QVAC could not say: said so'
  )
  cache.set(alone, { verdict: 'fits', need: null, needs: null, free: 9, at: 1 })
  t.is(fit.answerOf({ cache, kind: 'llm', model: 'Q8', partners }).verdict, 'fits')
  cache.set(pair, { verdict: 'too-large', need: null, needs: null, free: 3, at: 1 })
  const tight = fit.answerOf({ cache, kind: 'llm', model: 'Q8', partners })
  t.is(tight.verdict, 'tight')
  t.is(tight.beside, 'asr')
  t.is(fit.answerOf({ cache, kind: 'llm', model: 'Q8' }).verdict, 'fits', 'no partners')
  const loaded = new fit.FitCache({ machine: 'm', now: () => 0 })
  loaded.noteLoad('P', { verdict: 'fits', need: null, needs: null, free: null, at: 1 })
  t.is(fit.answerOf({ cache: loaded, kind: 'asr', model: 'P', uncounted: true }), null)
  t.is(fit.answerOf({ cache: loaded, kind: 'asr', model: 'P' }).verdict, 'fits')
  loaded.noteLoad('P', { verdict: 'too-large', need: 9, needs: 'about', free: null, at: 2 })
  t.is(
    fit.answerOf({ cache: loaded, kind: 'asr', model: 'P', uncounted: true }).verdict,
    'too-large'
  )
})

test('a request names registry models of a kind, each once, sixteen at most', (t) => {
  const kindOf = (name) => (name.startsWith('W') ? 'asr' : name.startsWith('Q') ? 'llm' : null)
  t.alike(fit.namesOf(['W1', 'Q1', 'W1', 'VAD', 7, 'x'.repeat(81), 'Q2'], kindOf), [
    'W1',
    'Q1',
    'Q2'
  ])
  t.alike(fit.namesOf('W1', kindOf), [])
  const many = Array.from({ length: 40 }, (_, i) => 'Q' + i)
  t.is(fit.namesOf(many, kindOf).length, fit.MAX_MODELS)
  t.alike(fit.KINDS, ['asr', 'llm', 'embed', 'nmt'])
  t.alike(fit.PARTNERS.llm, ['asr', 'embed'])
  t.alike(
    fit.namesOf(['BERGAMOT_EN_PT'], () => 'nmt'),
    ['BERGAMOT_EN_PT'],
    'a translation model'
  )
  t.alike(fit.VERDICTS, ['fits', 'tight', 'too-large', 'unknown'])
})

test('a model on this computer is given by its own file, which QVAC reads in place (1.0.19)', (t) => {
  const registry = {
    ...QWEN8B,
    src: 'registry://hf/qwen/Qwen3-8B-Q4_K_M.gguf',
    sha256Checksum: 'ab'
  }
  const local = fit.sourceOf(registry, '/home/a/.qvac/models/1f_Qwen3-8B-Q4_K_M.gguf')
  t.alike(
    local,
    { ...registry, src: '/home/a/.qvac/models/1f_Qwen3-8B-Q4_K_M.gguf' },
    'its file, the rest of the constant kept: QVAC still finds its catalog facts'
  )
  t.is(registry.src, 'registry://hf/qwen/Qwen3-8B-Q4_K_M.gguf', 'the constant itself unchanged')
  t.is(fit.sourceOf(registry, null), registry, 'not here: the registry constant')
  t.is(fit.sourceOf(registry, ''), registry)
  t.is(fit.sourceOf(null, '/x'), null, 'no model: none')
  t.is(fit.sourceOf('QWEN', '/x'), null)
  t.is(fit.candidateOf(local).modelSrc.src, local.src)
})

test('a window asks about the models it shows, and those a person clicked to have checked', (t) => {
  const kindOf = (name) => (name.startsWith('W') ? 'asr' : name.startsWith('Q') ? 'llm' : null)
  t.alike(fit.requestOf({ models: ['W1', 'Q1'] }, kindOf), { shown: ['W1', 'Q1'], asked: [] })
  t.alike(
    fit.requestOf({ models: ['W1', 'Q1'], ask: ['Q2', 'x'] }, kindOf),
    { shown: ['Q2', 'W1', 'Q1'], asked: ['Q2'] },
    'a clicked one is shown too, first'
  )
  t.alike(fit.requestOf({ models: ['W1'], ask: ['W1'] }, kindOf), {
    shown: ['W1'],
    asked: ['W1']
  })
  const many = Array.from({ length: 40 }, (_, i) => 'Q' + i)
  const capped = fit.requestOf({ models: many, ask: ['W9'] }, kindOf)
  t.is(capped.shown.length, fit.MAX_MODELS)
  t.is(capped.shown[0], 'W9', 'the cap never leaves the clicked one out')
  t.alike(fit.requestOf({ models: 'W1', ask: 'Q1' }, kindOf), { shown: [], asked: [] })
  t.alike(fit.requestOf(null, kindOf), { shown: [], asked: [] })
})

test('nothing is fetched by itself: a set is asked when its models are here or were clicked', (t) => {
  const here = (name) => name === 'W' || name === 'Q'
  const [alone, pair] = fit.setsOf('llm', 'Q8', { asr: 'W' })
  t.is(fit.askable(fit.setsOf('llm', 'Q')[0], here), true, 'here: its file, nothing fetched')
  t.is(fit.askable(fit.setsOf('llm', 'Q', { asr: 'W' })[1], here), true, 'both here')
  t.is(fit.askable(alone, here), false, 'not here, and nobody asked: nothing fetched')
  t.is(fit.askable(pair, here), false)
  t.is(fit.askable(alone, here, ['Q8']), true, 'a click on it: its description is fetched')
  t.is(fit.askable(pair, here, ['Q8']), true, 'and beside the model Capy runs with it, here')
  t.is(fit.askable(fit.setsOf('llm', 'Q8', { asr: 'W2' })[0], here, ['W2']), false)
})

test("a model that isn't here keeps a clicked answer for its time only", (t) => {
  let now = 0
  const cache = new fit.FitCache({ machine: 'm', ttl: 100, now: () => now })
  const partners = { asr: 'W' }
  const [alone, pair] = fit.setsOf('llm', 'Q8', partners)
  cache.set(alone, { verdict: 'fits', need: null, needs: null, free: 9, at: 0 })
  cache.set(pair, { verdict: 'too-large', need: null, needs: null, free: 3, at: 0 })
  cache.noteLoad('Q8', { verdict: 'fits', need: null, needs: null, free: null, at: 0 })
  t.is(fit.answerOf({ cache, kind: 'llm', model: 'Q8', partners, fresh: true }).verdict, 'tight')
  now = 99
  t.is(cache.get(alone, true).verdict, 'fits', 'within its time')
  now = 100
  t.is(cache.get(alone, true), null, 'its time is over')
  t.is(cache.loadOf('Q8', true), null)
  t.is(cache.get(alone).verdict, 'fits', 'kept for a model that is here, asked again by itself')
  t.is(cache.loadOf('Q8').verdict, 'fits')
  t.is(
    fit.answerOf({ cache, kind: 'llm', model: 'Q8', partners, fresh: true }),
    null,
    'the card goes back to the rule of thumb, and offers the check again'
  )
  t.is(fit.answerOf({ cache, kind: 'llm', model: 'Q8', partners }).verdict, 'tight')
  t.is(cache.get(fit.setsOf('llm', 'Z')[0], true), null, 'never asked')
})
