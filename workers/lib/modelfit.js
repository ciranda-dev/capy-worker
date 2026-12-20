const { performance } = require('perf_hooks')

const KINDS = ['asr', 'llm', 'embed', 'nmt']
const PARTNERS = { asr: ['llm'], llm: ['asr', 'embed'], embed: ['llm'], nmt: ['asr'] }
const ORDER = { asr: 0, embed: 1, llm: 2, nmt: 3 }
const VERDICTS = ['fits', 'tight', 'too-large', 'unknown']
const TTL = 10 * 60 * 1000
const MAX_MODELS = 16
const MAX_ENTRIES = 256
const PARAKEET = 'parakeet-transcription'

function machineOf({ platform, arch, totalmem }) {
  return [platform, arch, totalmem].map((part) => String(part ?? '?')).join('-')
}

function candidateOf(modelSrc, modelConfig = {}) {
  if (!modelSrc || typeof modelSrc !== 'object' || typeof modelSrc.engine !== 'string') return null
  return { modelType: modelSrc.engine, modelSrc, modelConfig }
}

function inputOf(candidates) {
  return { models: candidates }
}

function sourceOf(modelSrc, file) {
  if (!modelSrc || typeof modelSrc !== 'object') return null
  return typeof file === 'string' && file ? { ...modelSrc, src: file } : modelSrc
}

function requestOf(msg, kindOf) {
  const asked = namesOf(msg?.ask, kindOf)
  const models = Array.isArray(msg?.models) ? msg.models : []
  return { shown: namesOf([...asked, ...models], kindOf), asked }
}

function askable(set, here, asked = []) {
  return set.names.every((name) => here(name) || asked.includes(name))
}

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

function readingOf(answer, at) {
  if (!answer || typeof answer !== 'object') return unknownAt(at)
  const verdict = verdictOf(answer.verdict)
  const pool = fullestOf(answer.pools)
  const need = bytesOf(pool?.usedBytes)
  const free = bytesOf(pool?.freeBytes)
  const shown = verdict === 'too-large' && explains(need, free)
  return { verdict, need: shown ? need : null, needs: shown ? 'about' : null, free, at }
}

function reasonOf(answer) {
  const models = Array.isArray(answer?.models) ? answer.models : []
  const why = models.map((model) => model?.reason).find((reason) => typeof reason === 'string')
  return why ?? ''
}

function probeReadingOf(probe, at) {
  if (!probe || typeof probe !== 'object') return unknownAt(at)
  const verdict = verdictOf(probe.verdict)
  const need = bytesOf(fullestOf(probe.pools)?.usedBytes)
  const shown = verdict === 'too-large' && need !== null && need > 0
  return { verdict, need: shown ? need : null, needs: shown ? 'about' : null, free: null, at }
}

function logOf(probe) {
  if (!probe || typeof probe !== 'object') return 'no answer'
  const verdict = typeof probe.verdict === 'string' ? probe.verdict.slice(0, 20) : 'unknown'
  const why = reasonOf(probe)
  const reason = why ? ' (' + why.slice(0, 60) + ')' : ''
  const need = bytesOf(fullestOf(probe.pools)?.usedBytes)
  return verdict + reason + (need === null ? '' : ', ' + Math.round(need / 1048576) + ' MiB')
}

function combine({ alone = null, load = null, pairs = [] } = {}) {
  const known = [alone, load].filter((reading) => reading && reading.verdict !== 'unknown')
  if (known.length === 0) return { ...unknown(), ...(alone?.why && { why: alone.why }) }
  const base = known.reduce((newer, reading) => (reading.at > newer.at ? reading : newer))
  const counted = base.counted ? { counted: base.counted } : {}
  if (base.verdict === 'too-large') {
    const free = base.free ?? alone?.free ?? null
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

function takesOfFit(fit) {
  if (!fit || typeof fit !== 'object' || fit.status === 'unknown') return null
  const rows = Array.isArray(fit.devices) ? fit.devices : []
  const sizes = rows.map((row) => bytesOf(row?.usedBytes)).filter((size) => size !== null)
  return sizes.length === 0 ? null : sizes.reduce((sum, size) => sum + size, 0)
}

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

function uncountedOf(modelSrc, platform) {
  return !!modelSrc && modelSrc.engine === PARAKEET && platform === 'darwin'
}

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

class FitCache {
  constructor({ machine = '', ttl = TTL, now = () => performance.now(), max = MAX_ENTRIES } = {}) {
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

  get(set, fresh = false) {
    return this.within(this.readings.get(this.keyOf(set)), fresh)
  }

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

function verdictOf(verdict) {
  return verdict === 'fits' ? 'fits' : verdict === 'does-not-fit' ? 'too-large' : 'unknown'
}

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
