const fs = require('bare-fs')
const live = require('./lib/live')
const fit = require('./lib/fit')
const { send, counted } = require('./qvac-pipe')
const qvac = require('./qvac-sdk')
const { PHONE, config, loaded, inflight, cancelled, boot, queue, cancel } = qvac
const { cancelError, coded, isCached, askJson, forgetPrime, keepPrime, noop } = qvac
const { ensure, unloadNow } = require('./qvac-models')
const { chaptersDir, spaceFile, writeJson } = require('./qvac-files')

// These run beside the call: behind the minutes and Ask, which stop them, a new job of a kind
// replacing the one before it (stale: the call moved on), and never a download
const LLM_IDLE = 4 * 60 * 1000
const LIVE_PARTS_KEPT = 64
const AMBIENT = new Set()
const latest = new Map()
const liveParts = new Map()
let llmIdle = null
let priming = null // { id, callId } of the read going on

async function ambientJob(kind, id, job) {
  const older = latest.get(kind)
  if (older !== undefined && older !== id) cancel(older)
  latest.set(kind, id)
  AMBIENT.add(id)
  try {
    return await queue('llm', async () => {
      if (cancelled.has(id)) throw cancelError()
      return await job()
    })
  } finally {
    AMBIENT.delete(id)
    cancelled.delete(id)
    if (latest.get(kind) === id) latest.delete(kind)
    idleLlm()
  }
}

// The minutes, a question or a translation by the LLM is about to run: these give way
function preempt() {
  for (const id of AMBIENT) cancel(id)
}

async function requireLlm() {
  await boot()
  if (loaded.llm) return
  const modelSrc = qvac.sdk[config.llm.model]
  if (!isCached(modelSrc)) {
    throw new Error(PHONE ? 'No model on this phone' : 'No model on this computer')
  }
}

function idleLlm() {
  clearTimeout(llmIdle)
  llmIdle = setTimeout(() => {
    queue('llm', async () => {
      if (!loaded.llm) return
      await unloadNow('llm')
      send({ t: 'unloaded', kind: 'llm' })
    }).catch(noop)
  }, LLM_IDLE)
}

function namesOf(people) {
  return Array.isArray(people) ? people.filter((name) => typeof name === 'string') : []
}

function transcriptOf(value) {
  if (!Array.isArray(value)) throw new Error('transcript must be a list')
  return value.filter((entry) => typeof entry?.text === 'string' && Number.isFinite(entry.startMs))
}

// A part already done (the same lines) isn't done again, so a refresh only writes the part that
// grew and merges
async function soFar(id, modelId, parts, names, language) {
  const steps = parts.length > 1 ? parts.length + 1 : 1
  if (steps > 1) send({ t: 'ambient-progress', id, percentage: 0, done: 0, total: steps })
  const results = []
  for (let i = 0; i < parts.length; i++) {
    const key = live.keyOf(parts[i], language || '')
    let result = liveParts.get(key)
    if (result) {
      liveParts.delete(key)
    } else {
      const halves = await fit.fitting(parts[i], async (lines) => [
        await askJson(
          id,
          modelId,
          live.liveHistory(lines, { part: i + 1, of: parts.length, people: names, language }),
          live.LIVE_FORMAT,
          live.parseLive,
          live.LIVE_PARAMS
        )
      ])
      result = halves.length === 1 ? halves[0] : await mergeLive(id, modelId, halves, language)
    }
    liveParts.set(key, result)
    while (liveParts.size > LIVE_PARTS_KEPT) liveParts.delete(liveParts.keys().next().value)
    results.push(result)
    if (steps > 1) {
      send({ t: 'ambient-progress', id, ...counted(i + 1, steps) })
    }
  }
  return results.length === 1 ? results[0] : await mergeLive(id, modelId, results, language)
}

async function mergeLive(id, modelId, list, language) {
  const batches = live.liveBatches(list, { ctxSize: config.llm.ctxSize })
  if (batches.length >= list.length) throw fit.tooLongError()
  const merged = []
  for (const batch of batches) {
    merged.push(
      ...(await fit.fitting(batch, async (some) => [
        some.length === 1
          ? some[0]
          : await askJson(
              id,
              modelId,
              live.liveMergeHistory(some, { language }),
              live.LIVE_FORMAT,
              live.parseLive,
              live.LIVE_PARAMS
            )
      ]))
    )
  }
  if (merged.length >= list.length) throw fit.tooLongError()
  return merged.length === 1 ? merged[0] : mergeLive(id, modelId, merged, language)
}

// A call that catchup-prime read ahead (the same model, context and language) starts from it, so
// the model reads only what was said since; it is used once and goes
async function catchUp(id, transcript, people, language, callId) {
  const lines = transcriptOf(transcript)
  const parts = live.partsOf(lines, { ctxSize: config.llm.ctxSize })
  if (parts.length === 0) throw new Error('Nothing was said before you joined')
  await requireLlm()
  const modelId = await ensure('llm')
  const names = namesOf(people)
  const fromPrime =
    parts.length === 1 &&
    qvac.primed !== null &&
    qvac.primed.modelId === modelId &&
    live.primeFits(qvac.primed, {
      callId,
      model: config.llm.model,
      ctxSize: config.llm.ctxSize,
      language,
      now: Date.now()
    })
  const timing = { first: null }
  let ttftMs = null
  const catchUpOf = (history, options) =>
    askJson(
      id,
      modelId,
      history,
      live.CATCHUP_FORMAT,
      live.parseCatchUp,
      live.CATCHUP_PARAMS,
      options
    )
  const fromParts = (list) =>
    fit.once(async () =>
      catchUpOf(
        live.catchUpSummaryHistory(await soFar(id, modelId, list, names, language), { language })
      )
    )
  let result
  try {
    if (parts.length === 1) {
      try {
        result = await catchUpOf(live.catchUpHistory(parts[0], { people: names, language }), {
          kvCache: fromPrime ? live.PRIME_KEY : undefined,
          timing
        })
        ttftMs = timing.first
      } catch (err) {
        if (!fit.isTooLong(err)) throw err
        if (parts[0].length < 2) throw fit.tooLongError()
        const middle = Math.ceil(parts[0].length / 2)
        result = await fromParts([parts[0].slice(0, middle), parts[0].slice(middle)])
      }
    } else result = await fromParts(parts)
  } finally {
    if (fromPrime) await forgetPrime()
  }
  send({
    t: 'caught-up',
    id,
    catchUp: result,
    model: config.llm.model,
    ttftMs,
    primed: fromPrime
  })
}

// The transcript so far of a call this device isn't in, read into the model's cache with QVAC's
// prefill (no answer) under PRIME_KEY, for a catch-up if this person joins; one call at a time
async function primeCatchUp(id, msg) {
  if (msg.secure !== false) throw coded('A secure room has no AI', 'secure')
  const prime = live.primeOf({
    callId: msg.callId,
    model: config.llm.model,
    ctxSize: config.llm.ctxSize,
    language: msg.language,
    at: 0
  })
  const lines = transcriptOf(msg.transcript)
  const parts = live.partsOf(lines, { ctxSize: config.llm.ctxSize })
  if (parts.length === 0) throw new Error('Nothing has been said yet')
  if (parts.length > 1) {
    await forgetPrime()
    send({ t: 'catchup-primed', id, callId: prime.callId, primed: false, reason: 'long' })
    return
  }
  await requireLlm()
  const modelId = await ensure('llm')
  priming = { id, callId: prime.callId }
  const started = Date.now()
  try {
    const run = qvac.sdk.completion({
      modelId,
      history: live.catchUpHistory(parts[0], {
        people: namesOf(msg.people),
        language: msg.language
      }),
      kvCache: live.PRIME_KEY,
      prefill: true,
      captureThinking: true
    })
    inflight.set(id, run.requestId)
    try {
      for await (const event of run.events) noop(event)
      await run.final
    } finally {
      inflight.delete(id)
    }
    if (cancelled.has(id)) throw cancelError()
  } catch (err) {
    await forgetPrime()
    if (err instanceof qvac.sdk.InferenceCancelledError) throw cancelError()
    throw err
  } finally {
    priming = null
  }
  keepPrime({ ...prime, at: Date.now(), modelId })
  send({ t: 'catchup-primed', id, callId: prime.callId, primed: true, ms: Date.now() - started })
}

async function dropPrime(callId) {
  const named = typeof callId === 'string' ? callId : null
  if (priming && (named === null || priming.callId === named)) cancel(priming.id)
  await queue('llm', async () => {
    if (named === null || qvac.primed === null || qvac.primed.callId === named) await forgetPrime()
  })
  send({ t: 'catchup-dropped', callId: named })
}

async function liveSummary(id, transcript, people, language) {
  const lines = transcriptOf(transcript)
  const parts = live.partsOf(lines, { ctxSize: config.llm.ctxSize })
  if (parts.length === 0) throw new Error('Nothing has been said yet')
  await requireLlm()
  const modelId = await ensure('llm')
  const summary = await soFar(id, modelId, parts, namesOf(people), language)
  send({ t: 'live-summary', id, summary, parts: parts.length, model: config.llm.model })
}

async function readChapters(space) {
  try {
    return JSON.parse(await fs.promises.readFile(spaceFile(chaptersDir, space), 'utf8'))
  } catch {
    return null
  }
}

// What this device kept of a call's chapters, or new ones from the transcript ('redo' writes them
// again); they stay on this device
async function chapters(id, space, callId, transcript, language, mode) {
  const lines = transcriptOf(transcript)
  const key = live.transcriptKey(lines)
  const saved = await readChapters(space)
  const kept = live.chaptersCached(saved, callId, key)
  if (mode === 'cached' || (kept?.current && mode !== 'redo')) {
    send({
      t: 'chapters',
      id,
      chapters: kept ? kept.chapters : null,
      model: kept ? kept.model : '',
      at: kept ? kept.at : 0,
      current: kept ? kept.current : false,
      cached: true
    })
    return
  }
  const parts = live.chapterParts(lines, { ctxSize: config.llm.ctxSize })
  if (parts.length === 0) throw new Error('Nothing in this call was transcribed')
  await requireLlm()
  const modelId = await ensure('llm')
  const made = []
  if (parts.length > 1) {
    send({ t: 'ambient-progress', id, percentage: 0, done: 0, total: parts.length })
  }
  for (let i = 0; i < parts.length; i++) {
    const lines = parts[i].lines.map((_, n) => n)
    const pieces = await fit.fitting(lines, async (some) => {
      const part =
        some.length === lines.length
          ? parts[i]
          : live.slicePart(parts[i], some[0], some[some.length - 1] + 1)
      return [
        await askJson(
          id,
          modelId,
          live.chaptersHistory(part, { index: i + 1, of: parts.length, language }),
          live.chaptersFormat(part),
          (text) => live.parseChapters(text, part),
          live.CHAPTER_PARAMS
        )
      ]
    })
    made.push(pieces.flat())
    if (parts.length > 1) {
      send({ t: 'ambient-progress', id, ...counted(i + 1, parts.length) })
    }
  }
  const list = live.joinChapters(made)
  const at = Date.now()
  await writeJson(
    spaceFile(chaptersDir, space),
    live.chaptersCacheWith(saved, callId, { key, chapters: list, model: config.llm.model, at })
  )
  send({
    t: 'chapters',
    id,
    chapters: list,
    model: config.llm.model,
    at,
    current: true,
    cached: false
  })
}

module.exports = {
  AMBIENT,
  ambientJob,
  preempt,
  idleLlm,
  catchUp,
  primeCatchUp,
  dropPrime,
  liveSummary,
  chapters,
  get llmIdle() {
    return llmIdle
  }
}
