// Does a model fit this computer: QVAC's own answer, never a guess. @qvac/inference
// exports `assessModelFit` (QVAC's "Assess model fit" docs): it runs the engine's own fitter
// (Whisper with its Silero voice model, Parakeet, llama.cpp's LLMs and EmbeddingGemma) on the
// model, sums what a set takes in each memory pool and judges it against what is free there now
// (0.26: a set may take 90% of it, one model the engine's own margin). This is the part of
// workers/qvac.js that can be read and tested without the SDK: what Capy asks it, and what
// Settings → Notes & AI is told.
//
// What it reads: a model on this computer is given to QVAC by its own file (`sourceOf`),
// which QVAC reads where it is, so nothing is fetched, and it is asked by itself. For a model that
// isn't here QVAC fetches its weightless description from its registry (tens of KB, never the
// model, over the same peer-to-peer network a download uses): that is asked only for a model a
// person clicked to have checked (`askable`), and its answer stands TTL ms, then the card goes
// back to the rule of thumb (`answerOf`'s `fresh`).
//
// What is asked, for each model a card shows: the model alone, as Capy loads it (the same config),
// and beside each model Capy runs with it that is on this computer: the transcription model with
// the minutes model, asked as `concurrent` (both at work at once, every working peak counted: the
// call's "so far", its suggestions and Catch me up write while you are transcribed), and Search &
// ask's embedding model with the minutes model, asked as `sequential` (both held, the larger
// working peak counted: a question is embedded, then answered).
//
// What the card is told, one of four:
//   - 'fits': QVAC's engine measured it, and it fits, and beside each model Capy runs with it too
//   - 'tight': it fits alone, but not beside one of them (`beside`: that one's kind)
//   - 'too-large': it doesn't fit alone
//   - 'unknown': QVAC can't say (no registry description reached, an engine with no fitter, no
//     memory sample): the card says so, beside its rule of thumb (half of this
//     computer's memory). A model never asked has no answer at all (`answerOf` gives null)
// with the numbers QVAC gave of the pool the set fills most: `free`, the memory it measured free
// there, and `need` where it explains the verdict (`needs`: 'about', what the engines measured the
// load takes there, or when the model last loaded here; 'least', a floor Capy counts itself, which
// can only be low). A number that doesn't explain the verdict (a need under what is free) is left out.
//
// Two of QVAC's answers are read with care:
//   - A model's own load (loadModel runs the same fitter on the real file, `modelFitPolicy: 'log'`:
//     it says and never refuses) is kept per model (`noteLoad`) and stands where the assessment
//     can't say, or is older.
//   - On a Mac, Parakeet loads with a Core ML encoder that QVAC's Parakeet fitter doesn't count (it
//     is given the GGUF alone). Its "doesn't fit" stays one; otherwise (`countEncoder`)
//     the worker counts the encoder from its files on disk on top of what QVAC's Parakeet fitter
//     (@qvac/asr-ggml's documented `assessFit`) measures the GGUF takes, against the memory QVAC
//     measured free, and the answer says so (`counted: 'coreml'`). With the encoder not on this
//     computer (a Parakeet that isn't downloaded) it can't say (`why: 'encoder'`), and a load's
//     "fits", which counted the GGUF alone, is no answer.
const KINDS = ['asr', 'llm', 'embed']
// The models each kind runs beside, and the order a set lists them in: what loads first
const PARTNERS = { asr: ['llm'], llm: ['asr', 'embed'], embed: ['llm'] }
const ORDER = { asr: 0, embed: 1, llm: 2 }
const VERDICTS = ['fits', 'tight', 'too-large', 'unknown']
const TTL = 10 * 60 * 1000 // ms an answer stands before it's asked again: what is free moves
const MAX_MODELS = 16 // models one request may name (Settings has eight)
const MAX_ENTRIES = 256 // answers kept
const PARAKEET = 'parakeet-transcription'

// This computer, as QVAC's answers depend on it: its platform, its arch and its memory
function machineOf({ platform, arch, totalmem }) {
  return [platform, arch, totalmem].map((part) => String(part ?? '?')).join('-')
}

// One load as assessModelFit takes it, in loadModel's own terms. `modelType` is named: QVAC fills
// a candidate's device defaults only for a type it is given, and llama.cpp's fitters refuse a load
// with no device ("unsupported-config"), as measured on 0.22.0
function candidateOf(modelSrc, modelConfig = {}) {
  if (!modelSrc || typeof modelSrc !== 'object' || typeof modelSrc.engine !== 'string') return null
  return { modelType: modelSrc.engine, modelSrc, modelConfig }
}

function inputOf(candidates) {
  return { models: candidates }
}

// A registry model as QVAC is given it to measure: by its own file when it is on this
// computer (`file`, asr.fileOf), which QVAC reads in place of fetching its description; the
// registry constant as it is when it isn't here
function sourceOf(modelSrc, file) {
  if (!modelSrc || typeof modelSrc !== 'object') return null
  return typeof file === 'string' && file ? { ...modelSrc, src: file } : modelSrc
}

// What a window's 'fit' asks: `shown`, the models its cards show, whose answers the
// status says; `asked`, the ones a person clicked to have checked, which may be fetched. A clicked
// one is shown too, and goes first, so the cap never leaves it out
function requestOf(msg, kindOf) {
  const asked = namesOf(msg?.ask, kindOf)
  const models = Array.isArray(msg?.models) ? msg.models : []
  return { shown: namesOf([...asked, ...models], kindOf), asked }
}

// Whether a set may be asked: each of its models is on this computer (`here(name)`), so
// QVAC reads their files and fetches nothing, or is one a person clicked to have checked
// (`asked`), whose description QVAC fetches from its registry because they asked. Nothing is
// fetched by itself
function askable(set, here, asked = []) {
  return set.names.every((name) => here(name) || asked.includes(name))
}

// The sets one model is asked in: alone first, then beside each partner on this computer
// (`partners`: the model of each kind Capy runs now, or null when none is here)
function setsOf(kind, model, partners = {}) {
  const sets = [{ names: [model], kinds: [kind], beside: null, execution: 'sequential' }]
  for (const other of PARTNERS[kind] || []) {
    const partner = partners[other]
    if (typeof partner !== 'string' || !partner || partner === model) continue
    const pair = [
      [kind, model],
      [other, partner]
    ].sort((a, b) => ORDER[a[0]] - ORDER[b[0]])
    sets.push({
      names: pair.map(([, name]) => name),
      kinds: pair.map(([of]) => of),
      beside: other,
      execution: kind === 'asr' || other === 'asr' ? 'concurrent' : 'sequential'
    })
  }
  return sets
}

// The sets a request asks, each once (a model's pair with its partner is that partner's too)
function setsFor(models, kindOf, partners = {}) {
  const seen = new Set()
  const out = []
  for (const model of models) {
    for (const set of setsOf(kindOf(model), model, partners)) {
      const key = set.execution + '|' + set.names.join('+')
      if (seen.has(key)) continue
      seen.add(key)
      out.push(set)
    }
  }
  return out
}

// What an assessModelFit answer says, as a reading: { verdict, need, needs, free, at }
function readingOf(answer, at) {
  if (!answer || typeof answer !== 'object') return unknownAt(at)
  const verdict = verdictOf(answer.verdict)
  const pool = fullestOf(answer.pools)
  const need = bytesOf(pool?.usedBytes)
  const free = bytesOf(pool?.freeBytes)
  const shown = verdict === 'too-large' && explains(need, free)
  return { verdict, need: shown ? need : null, needs: shown ? 'about' : null, free, at }
}

// The first reason QVAC gave for a model of a set (an 'unknown' always has one)
function reasonOf(answer) {
  const models = Array.isArray(answer?.models) ? answer.models : []
  const why = models.map((model) => model?.reason).find((reason) => typeof reason === 'string')
  return why ?? ''
}

// What the fitter said when the model loaded (getLoadedModelInfo's `fitProbe`, shaped as an
// assessment): its verdict and what it measured the load takes. Its free is the backend's own gauge
// (more than the machine gives back where memory is shared, QVAC's docs say), so it isn't shown
function probeReadingOf(probe, at) {
  if (!probe || typeof probe !== 'object') return unknownAt(at)
  const verdict = verdictOf(probe.verdict)
  const need = bytesOf(fullestOf(probe.pools)?.usedBytes)
  const shown = verdict === 'too-large' && need !== null && need > 0
  return { verdict, need: shown ? need : null, needs: shown ? 'about' : null, free: null, at }
}

// One line for the log: what the fitter said of a load, with no path (the model's name goes first)
function logOf(probe) {
  if (!probe || typeof probe !== 'object') return 'no answer'
  const verdict = typeof probe.verdict === 'string' ? probe.verdict.slice(0, 20) : 'unknown'
  const why = reasonOf(probe)
  const reason = why ? ' (' + why.slice(0, 60) + ')' : ''
  const need = bytesOf(fullestOf(probe.pools)?.usedBytes)
  return verdict + reason + (need === null ? '' : ', ' + Math.round(need / 1048576) + ' MiB')
}

// What a card is told: the model alone (the assessment, or its last load, whichever is newer and
// says something), then the sets with its partners. `counted`: 'coreml' where the reading it
// rests on counted a Mac's Parakeet's Core ML encoder; `why`: 'encoder' where it can't say as that
// encoder isn't on this computer
function combine({ alone = null, load = null, pairs = [] } = {}) {
  const known = [alone, load].filter((reading) => reading && reading.verdict !== 'unknown')
  if (known.length === 0) return { ...unknown(), ...(alone?.why && { why: alone.why }) }
  const base = known.reduce((newer, reading) => (reading.at > newer.at ? reading : newer))
  const counted = base.counted ? { counted: base.counted } : {}
  if (base.verdict === 'too-large') {
    const free = base.free ?? alone?.free ?? null
    // what the engine measured at a load that didn't fit says more than a floor
    const measured = load && load.verdict === 'too-large' && load.need !== null ? load : base
    const shown = explains(measured.need, free)
    return {
      verdict: 'too-large',
      need: shown ? measured.need : null,
      needs: shown ? measured.needs : null,
      free,
      beside: null,
      ...counted
    }
  }
  for (const pair of pairs) {
    const reading = pair?.reading
    if (!reading || reading.verdict !== 'too-large') continue
    return {
      verdict: 'tight',
      need: reading.need,
      needs: reading.needs,
      free: reading.free,
      beside: pair.beside,
      ...counted
    }
  }
  return {
    verdict: 'fits',
    need: null,
    needs: null,
    free: base.free ?? null,
    beside: null,
    ...counted
  }
}

// A reading of a set with a Mac's Parakeet in it, its Core ML encoder counted: QVAC
// measured the set with the GGUF alone. `takes`: what QVAC's Parakeet fitter measures the GGUF's
// load takes (@qvac/asr-ggml assessFit: its device and host bytes); `encoder`: the encoder's files
// on disk (asr.companionBytesOf), null when they aren't here. Alone (`partner` null) the two
// against the memory QVAC measured free decide it. Beside a partner, QVAC's "doesn't fit" stands,
// and otherwise only a floor can be counted (`partner`: that model's own file on disk), which can
// say it doesn't fit and never that it does
function countEncoder(reading, { takes = null, encoder = null, partner = null } = {}) {
  if (!reading || reading.verdict === 'too-large') return reading
  const at = reading.at
  if (bytesOf(encoder) === null) return { ...unknownAt(at), why: 'encoder' }
  const free = reading.free
  if (bytesOf(takes) === null || free === null) return unknownAt(at)
  if (partner !== null) {
    const floor = takes + encoder + (bytesOf(partner) ?? 0)
    if (floor <= free) return unknownAt(at)
    return { verdict: 'too-large', need: floor, needs: 'least', free, at, counted: 'coreml' }
  }
  const need = takes + encoder
  return need <= free
    ? { verdict: 'fits', need: null, needs: null, free, at, counted: 'coreml' }
    : { verdict: 'too-large', need, needs: 'about', free, at, counted: 'coreml' }
}

// What QVAC's Parakeet fitter says a load takes: the bytes of its rows, device and host (both come
// out of a Mac's memory), or null when it gave no answer
function takesOfFit(fit) {
  if (!fit || typeof fit !== 'object' || fit.status === 'unknown') return null
  const rows = Array.isArray(fit.devices) ? fit.devices : []
  const sizes = rows.map((row) => bytesOf(row?.usedBytes)).filter((size) => size !== null)
  return sizes.length === 0 ? null : sizes.reduce((sum, size) => sum + size, 0)
}

// The card's answer for one model, from what `cache` holds: `partners` as for setsOf. `fresh`
// (a model that isn't on this computer): only what was measured within the TTL, since it
// isn't asked again by itself. `uncounted` (a Mac's Parakeet): a load's "fits" counted the GGUF
// alone, so it is no answer. null for a model nothing was measured of (never asked, or not yet)
function answerOf({ cache, kind, model, partners = {}, uncounted = false, fresh = false }) {
  const [alone, ...pairs] = setsOf(kind, model, partners)
  const reading = cache.get(alone, fresh)
  let load = cache.loadOf(model, fresh)
  if (uncounted && load?.verdict === 'fits') load = null
  if (!reading && !load) return null
  return combine({
    alone: reading,
    load,
    pairs: pairs.map((set) => ({ beside: set.beside, reading: cache.get(set, fresh) }))
  })
}

// Whether QVAC's count leaves part of this model out on this platform: Parakeet's Core ML encoder,
// which a Mac loads beside the GGUF (@qvac/inference's coreml-sidecars) and its fitter never sees
function uncountedOf(modelSrc, platform) {
  return !!modelSrc && modelSrc.engine === PARAKEET && platform === 'darwin'
}

// The models a request names: registry constants of a kind (`kindOf(name)` says which, or null),
// each once, MAX_MODELS at most
function namesOf(list, kindOf) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const name of list) {
    if (out.length >= MAX_MODELS) break
    if (typeof name !== 'string' || name.length > 80 || out.includes(name)) continue
    if (KINDS.includes(kindOf(name))) out.push(name)
  }
  return out
}

// The answers, per set and per machine: each stands TTL ms before it is asked again, and a
// model's load is kept apart. In memory only, for this run of the worker
class FitCache {
  constructor({ machine = '', ttl = TTL, now = Date.now, max = MAX_ENTRIES } = {}) {
    this.machine = machine
    this.ttl = ttl
    this.now = now
    this.max = max
    this.readings = new Map()
    this.loads = new Map()
  }

  keyOf(set) {
    return this.machine + '|' + set.execution + '|' + set.names.join('+')
  }

  // The reading of a set; with `fresh`, only one taken within the TTL
  get(set, fresh = false) {
    return this.within(this.readings.get(this.keyOf(set)), fresh)
  }

  // Whether a set is to be asked: never asked, asked longer ago than the TTL, or answered
  // "can't say" (a registry still connecting, a description that didn't come in time)
  due(set) {
    const reading = this.get(set)
    return !reading || reading.verdict === 'unknown' || this.now() - reading.at >= this.ttl
  }

  set(set, reading) {
    const key = this.keyOf(set)
    this.readings.delete(key)
    this.readings.set(key, reading)
    keepAtMost(this.readings, this.max)
  }

  noteLoad(model, reading) {
    const key = this.machine + '|' + model
    this.loads.delete(key)
    this.loads.set(key, reading)
    keepAtMost(this.loads, this.max)
  }

  loadOf(model, fresh = false) {
    return this.within(this.loads.get(this.machine + '|' + model), fresh)
  }

  within(reading, fresh) {
    if (!reading) return null
    return fresh && this.now() - reading.at >= this.ttl ? null : reading
  }
}

// What a load takes by the fitter's measure: its device bytes and its host bytes, or null
function verdictOf(verdict) {
  return verdict === 'fits' ? 'fits' : verdict === 'does-not-fit' ? 'too-large' : 'unknown'
}

// The pool a set fills most: the largest share of what is free there taken, or the most taken
// where QVAC has no free figure
function fullestOf(pools) {
  const share = (pool) => {
    const free = bytesOf(pool.freeBytes)
    return free ? pool.usedBytes / free : Infinity
  }
  const measured = Array.isArray(pools)
    ? pools.filter((pool) => bytesOf(pool?.usedBytes) !== null)
    : []
  return measured.reduce((most, pool) => (most && share(most) >= share(pool) ? most : pool), null)
}

function keepAtMost(map, max) {
  while (map.size > max) map.delete(map.keys().next().value)
}

// A need that explains "doesn't fit": over what is free (or with nothing free to compare it to)
function explains(need, free) {
  return need !== null && need > 0 && (free === null || need > free)
}

function bytesOf(value) {
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : null
}

function unknown() {
  return { verdict: 'unknown', need: null, needs: null, free: null, beside: null }
}

function unknownAt(at) {
  return { verdict: 'unknown', need: null, needs: null, free: null, at }
}

module.exports = {
  KINDS,
  PARTNERS,
  VERDICTS,
  TTL,
  MAX_MODELS,
  machineOf,
  candidateOf,
  inputOf,
  sourceOf,
  requestOf,
  askable,
  setsOf,
  setsFor,
  readingOf,
  reasonOf,
  probeReadingOf,
  countEncoder,
  takesOfFit,
  logOf,
  combine,
  answerOf,
  uncountedOf,
  namesOf,
  FitCache
}
