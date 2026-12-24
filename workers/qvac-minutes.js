const { performance } = require('perf_hooks')
const b4a = require('b4a')
const { detectMultiple } = require('@qvac/langdetect-text')
const notes = require('./lib/minutes')
const detection = require('./lib/detect')
const expanding = require('./lib/my-notes-expand')
const prepareLib = require('./lib/prepare')
const recapAi = require('./lib/recap-ai')
const daily = require('./lib/daily')
const boardAi = require('./lib/board-ai')
const asr = require('./lib/asr')
const { promptOf, echoes, spelled } = require('./lib/transcript')
const ocr = require('./lib/ocr')
const fit = require('./lib/fit')
const { send, counted } = require('./qvac-pipe')
const qvac = require('./qvac-sdk')
const { config, loaded, inflight, cancelled, cancelError, askJson } = qvac
const { ensure } = require('./qvac-models')
const { minutesDir, spaceFile, readJson, writeJson } = require('./qvac-files')

const MAX_PCM = 31 * 16000 * 2
const MIN_PCM = 1600 * 2
const JSON_PARAMS = { temperature: 0, predict: 900 }

async function transcribe(id, pcm, language, terms) {
  if (typeof pcm !== 'string' || pcm.length === 0) throw new Error('pcm must be base64 audio')
  const audio = b4a.from(pcm, 'base64')
  if (audio.byteLength % 2 !== 0 || audio.byteLength > MAX_PCM) {
    throw new Error('pcm must be up to 30 s of 16 kHz s16le audio')
  }
  const started = performance.now()
  if (audio.byteLength < MIN_PCM) {
    send({ t: 'transcript', id, text: '', segments: [], ms: 0 })
    return
  }
  const modelId = await ensure('asr', language)
  const prompt = promptOf(terms)
  const run = qvac.sdk.transcribe({
    modelId,
    audioChunk: audio,
    metadata: true,
    ...(prompt && { prompt })
  })
  inflight.set(id, run.requestId)
  try {
    const raw = await run
    const segments = []
    for (const piece of raw) {
      const text = spelled(notes.cleanSpeech(piece.text), terms)
      if (!text || echoes(text, prompt)) continue
      segments.push({ startMs: Math.round(piece.startMs), endMs: Math.round(piece.endMs), text })
    }
    const text = segments.map((piece) => piece.text).join(' ')
    const language = asr.spokenOf(qvac.sdk[loaded.asr?.model], loaded.asr?.language)
    send({
      t: 'transcript',
      id,
      text,
      segments,
      ms: Math.round(performance.now() - started),
      language,
      detected: language ? '' : asr.detectedOf(text, detectMultiple)
    })
  } finally {
    inflight.delete(id)
  }
}

async function readImage(id, image) {
  const picture = ocr.imageOf(image)
  if (cancelled.has(id)) throw cancelError()
  await qvac.boot()
  if (cancelled.has(id)) throw cancelError()
  // ensure would download it: the reader is fetched in Settings only, never by a slide or a picture
  if (!qvac.readerHere()) {
    throw new Error('The text reading model is not on this device: download it in Settings')
  }
  const modelId = await ensure('ocr')
  // the SDK can't stop a read: a call or a cancel that came meanwhile drops it before it starts or once it returns
  if (cancelled.has(id)) throw cancelError()
  const { blocks } = qvac.sdk.ocr({ modelId, image: picture })
  const text = ocr.textOf(await blocks)
  if (cancelled.has(id)) throw cancelError()
  send({ t: 'image-read', id, text })
}

async function minutes(id, transcript, people, language, agenda, space, callId) {
  if (!Array.isArray(transcript)) throw new Error('transcript must be a list')
  if (space !== undefined) spaceFile(minutesDir, space)
  const ctxSize = config.llm.ctxSize
  const parts = notes.partsOf(transcript, { ctxSize, agenda })
  if (parts.length === 0) throw new Error('Nothing in this call was transcribed')
  const names = Array.isArray(people) ? people.filter((name) => typeof name === 'string') : []
  const modelId = await ensure('llm')
  const steps = parts.length > 1 ? parts.length + 1 : 1
  if (steps > 1) send({ t: 'minutes-progress', id, percentage: 0, done: 0, total: steps })

  const results = []
  for (let i = 0; i < parts.length; i++) {
    const history = notes.minutesHistory(parts[i], {
      part: i + 1,
      of: parts.length,
      people: names,
      language,
      agenda
    })
    results.push(
      ...(await fit.fitting(parts[i], async (lines) => [
        await ask(
          id,
          modelId,
          lines === parts[i]
            ? history
            : notes.minutesHistory(lines, {
                part: i + 1,
                of: parts.length,
                people: names,
                language,
                agenda
              }),
          agenda
        )
      ]))
    )
    if (steps > 1) {
      send({ t: 'minutes-progress', id, ...counted(i + 1, steps) })
    }
  }
  const result =
    results.length === 1 ? results[0] : await merge(id, modelId, results, language, agenda)
  const at = Date.now()
  if (space !== undefined && typeof callId === 'string') {
    const saved = await readJson(spaceFile(minutesDir, space))
    await writeJson(
      spaceFile(minutesDir, space),
      notes.minutesKeptWith(saved, callId, {
        minutes: result,
        agenda,
        model: config.llm.model,
        at
      })
    )
  }
  send({ t: 'minutes', id, minutes: result, model: config.llm.model, at })
}

async function minutesMine(id, space, callId) {
  const kept = notes.minutesKept(await readJson(spaceFile(minutesDir, space)), callId)
  send({ t: 'my-minutes', id, kept })
}

async function detect(msg) {
  const { id, kind } = msg
  if (!detection.KINDS.includes(kind)) throw new Error('kind must be findings, follow or questions')
  const modelId = await ensure('llm')
  const result = await detection.detect(kind, msg, {
    ctxSize: config.llm.ctxSize,
    complete: (history, responseFormat) =>
      askJson(id, modelId, history, responseFormat, (text) => text, { temperature: 0 }),
    progress: (percentage, counts) => send({ t: 'detect-progress', id, percentage, ...counts }),
    cancelled: () => cancelled.has(id)
  })
  send({ t: 'detected', id, kind, result, model: config.llm.model })
}

async function myNotesExpand(msg) {
  const { id } = msg
  const modelId = await ensure('llm')
  const expanded = await expanding.expand(msg, {
    ctxSize: config.llm.ctxSize,
    complete: (history, responseFormat) =>
      askJson(id, modelId, history, responseFormat, (text) => text, expanding.PARAMS),
    progress: (done, total) => send({ t: 'my-notes-progress', id, ...counted(done, total) }),
    cancelled: () => cancelled.has(id)
  })
  send({ t: 'my-notes-expanded', id, expanded, model: config.llm.model })
}

async function merge(id, modelId, list, language, agenda) {
  const batches = notes.mergeBatches(list, { ctxSize: config.llm.ctxSize })
  const merged = []
  for (const batch of batches) {
    merged.push(
      ...(await fit.fitting(batch, async (some) => [
        some.length === 1
          ? some[0]
          : await ask(id, modelId, notes.mergeHistory(some, { language, agenda }), agenda)
      ]))
    )
  }
  if (merged.length >= list.length && list.length > 1) throw fit.tooLongError()
  return merged.length === 1 ? merged[0] : merge(id, modelId, merged, language, agenda)
}

async function ask(id, modelId, history, agenda) {
  let failure = null
  for (let attempt = 0; attempt < 2; attempt++) {
    if (cancelled.has(id)) throw cancelError()
    const run = qvac.sdk.completion({
      modelId,
      history,
      captureThinking: true,
      responseFormat: notes.responseFormatOf(agenda)
    })
    inflight.set(id, run.requestId)
    let text = ''
    try {
      for await (const event of run.events) {
        if (event.type === 'contentDelta') text += event.text
      }
      const final = await run.final
      if (final.stopReason === 'length') {
        failure = new Error('The minutes ran out of room in the context')
        continue
      }
    } catch (err) {
      if (err instanceof qvac.sdk.InferenceCancelledError) throw cancelError()
      throw err
    } finally {
      inflight.delete(id)
    }
    try {
      return notes.parseMinutes(text, { agenda })
    } catch (err) {
      failure = err
    }
  }
  throw failure
}

async function board(id, { task, notes: list, transcript }) {
  if (task === 'themes') boardAi.themesHistory(list)
  else if (task === 'mindmap') boardAi.mindmapHistory(transcript, { ctxSize: config.llm.ctxSize })
  else throw new Error('task must be themes or mindmap')
  const modelId = await ensure('llm')
  const run = async (history, format) => {
    const asking = qvac.sdk.completion({
      modelId,
      history,
      captureThinking: true,
      responseFormat: format
    })
    inflight.set(id, asking.requestId)
    let text = ''
    try {
      for await (const event of asking.events) {
        if (event.type === 'contentDelta') text += event.text
      }
    } finally {
      inflight.delete(id)
    }
    return text
  }
  if (task === 'themes') {
    const groups = await fit.trimming(Array.isArray(list) ? list : [], async (some) => {
      const asked = boardAi.themesHistory(some)
      return boardAi.parseThemes(await run(asked.history, boardAi.THEMES_FORMAT), asked.ids)
    })
    send({ t: 'board', id, task, groups })
  } else {
    const map = await fit.shrinking(
      async (ctxSize) =>
        boardAi.parseMindmap(
          await run(boardAi.mindmapHistory(transcript, { ctxSize }), boardAi.MINDMAP_FORMAT)
        ),
      { ctxSize: config.llm.ctxSize }
    )
    send({ t: 'board', id, task, map })
  }
}

async function prepare(id, facts, language) {
  prepareLib.prepareHistory(facts, { language, ctxSize: config.llm.ctxSize })
  const modelId = await ensure('llm')
  const { summary } = await fit.shrinking(
    (ctxSize) =>
      askJson(
        id,
        modelId,
        prepareLib.prepareHistory(facts, { language, ctxSize }),
        prepareLib.RESPONSE_FORMAT,
        prepareLib.parsePrepare,
        JSON_PARAMS
      ),
    { ctxSize: config.llm.ctxSize }
  )
  send({ t: 'prepared', id, summary, model: config.llm.model })
}

async function missed(id, facts, language) {
  if (!recapAi.hasFacts(facts)) throw new Error('Nothing was marked in this call')
  const modelId = await ensure('llm')
  const { summary } = await fit.shrinking(
    (ctxSize) =>
      askJson(
        id,
        modelId,
        recapAi.missedHistory(facts, { language, ctxSize }),
        recapAi.SUMMARY_FORMAT,
        recapAi.parseMissed,
        JSON_PARAMS
      ),
    { ctxSize: config.llm.ctxSize }
  )
  send({ t: 'missed-written', id, summary, model: config.llm.model })
}

async function followUp(id, facts, language) {
  if (!recapAi.hasFacts(facts)) throw new Error('Nothing was marked in this call')
  const modelId = await ensure('llm')
  const { text } = await fit.shrinking(
    (ctxSize) =>
      askJson(
        id,
        modelId,
        recapAi.followUpHistory(facts, { language, ctxSize }),
        recapAi.DRAFT_FORMAT,
        recapAi.parseFollowUp,
        { ...JSON_PARAMS, predict: recapAi.DRAFT_TOKENS }
      ),
    { ctxSize: config.llm.ctxSize }
  )
  send({ t: 'follow-up-drafted', id, text, model: config.llm.model })
}

async function checkinDraft(id, lines, language) {
  const own = daily.sourceLinesOf(lines)
  if (own.length === 0) throw new Error('Nothing you said in this call yet')
  const modelId = await ensure('llm')
  const draft = await fit.shrinking(
    (ctxSize) =>
      askJson(
        id,
        modelId,
        daily.draftHistory(own, { language, ctxSize }),
        daily.DRAFT_FORMAT,
        (text) => daily.parseDraft(text, own),
        JSON_PARAMS
      ),
    { ctxSize: config.llm.ctxSize }
  )
  send({ t: 'checkin-drafted', id, draft, model: config.llm.model })
}

async function weekSummary(id, days, language) {
  const tidy = daily.weekDaysOf(days)
  if (tidy.length === 0) throw new Error('No check-ins this week')
  const modelId = await ensure('llm')
  const summary = await fit.shrinking(
    (ctxSize) =>
      askJson(
        id,
        modelId,
        daily.weekHistory(tidy, { language, ctxSize }),
        daily.WEEK_FORMAT,
        daily.parseWeek,
        JSON_PARAMS
      ),
    { ctxSize: config.llm.ctxSize }
  )
  send({ t: 'week-summarized', id, summary, model: config.llm.model })
}

module.exports = {
  transcribe,
  readImage,
  minutes,
  minutesMine,
  detect,
  myNotesExpand,
  board,
  prepare,
  missed,
  followUp,
  checkinDraft,
  weekSummary
}
