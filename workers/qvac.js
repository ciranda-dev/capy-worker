// Based on Holepunch's hello-pear-qvac-tui (Apache-2.0), changed by Ciranda: see NOTICE.
require('framed-stream')
require('b4a')
require('bare-fs')
const os = require('bare-os')
require('bare-path')
require('bare-storage')
require('./lib/runtime')
require('@qvac/langdetect-text')
require('./lib/minutes')
require('./lib/translate')
require('./lib/ask')
require('./lib/detect')
require('./lib/my-notes-expand')
require('./lib/prepare')
require('./lib/recap-ai')
require('./lib/daily')
require('./lib/live')
require('./lib/board-ai')
require('./lib/similar')
require('./lib/modelfit')
require('./lib/download-watch')
require('./lib/asr')
const { survive } = require('./lib/survive')
const { watchParent, aliveOf } = require('./lib/orphan')
const fit = require('./lib/fit')
const phone = require('./lib/phone')
const qvac = require('./qvac-sdk')
const { PHONE, KINDS, nmt, loadsAsked, cancelled, queue, cancel, forgetPrime, noop } = qvac
require('./qvac-files')
const io = require('./qvac-pipe')
const { pipe, send } = io

const UNLOAD_FOR = 3000
// counted: two requests can share an id, and a cancel must reach the one still in hand
const handling = new Map()

let ready = false
survive({
  on: (event, fn) => Bare.on(event, fn),
  report: (entry) => {
    if (!pipe.destroyed) send({ t: 'worker-error', ...entry })
  },
  log: (line) => console.error(line),
  exit: (code) => {
    if (!PHONE) Bare.exit(code)
  },
  booted: () => ready
})

const { status, askFit } = require('./qvac-fit')
const models = require('./qvac-models')
const { downloading, cancelsEarly, modelJobs, ensure, stopDownload, unloadNow, idle } = models
const { remove, configure, setInCall } = models
const following = require('./qvac-live')
const { AMBIENT, ambientJob, preempt, idleLlm, catchUp, primeCatchUp, dropPrime } = following
const { liveSummary, chapters } = following
const { translate, translateMessage, nmtStatus, nmtLoad, nmtDelete } = require('./qvac-translate')
const minutesJobs = require('./qvac-minutes')
const { transcribe, readImage, minutes, minutesMine, detect, myNotesExpand, board } = minutesJobs
const { prepare, missed, followUp, checkinDraft, weekSummary } = minutesJobs
const { index, answer, similar, related } = require('./qvac-rag')
const photo = require('./qvac-photo')
const {
  speechStatus,
  speechLoad,
  speechDelete,
  speak,
  unloadVoice,
  unloadFailed
} = require('./qvac-speech')
const room = require('./qvac-room')

function kindOf(kind, { nmt: nmtToo = false } = {}) {
  if (nmtToo && (kind === 'nmt' || kind === 'tts')) return kind
  if (!KINDS.includes(kind)) throw new Error('kind must be one of ' + KINDS.join(', '))
  return kind
}

async function handle(msg) {
  if (!PHONE) return run(msg)
  const refused = phone.refusal(msg, { inCall: models.inCall })
  if (refused) {
    const err = new Error(refused.message)
    if (refused.cancelled) err.cancelled = true
    throw err
  }
  const tracked = msg.id !== undefined && phone.isLlmJob(msg)
  if (tracked) modelJobs.add(msg.id)
  try {
    return await run(msg)
  } finally {
    if (tracked) {
      modelJobs.delete(msg.id)
      cancelled.delete(msg.id)
    }
  }
}

async function run(msg) {
  switch (msg.t) {
    case 'config':
      configure(msg)
      break
    case 'in-call':
      if (!PHONE) break
      setInCall(msg.on)
      if (msg.on !== true) break
      if (downloading.get('tts')) stopDownload(downloading.get('tts'), phone.IN_CALL, true)
      else if (loadsAsked.has('tts')) cancelsEarly.set('tts', phone.IN_CALL)
      await queue('tts', unloadVoice)
      break
    case 'nmt-status':
      await nmtStatus(msg.models)
      break
    case 'nmt-load':
      await nmtLoad(msg.model)
      break
    case 'nmt-delete':
      await nmtDelete(msg.model)
      break
    case 'speech-status':
      await speechStatus(msg.fit === true)
      break
    case 'speech-load':
      await speechLoad()
      break
    case 'speech-delete':
      await speechDelete()
      break
    case 'speak':
      await speak(msg.id, msg)
      break
    case 'load': {
      const kind = kindOf(msg.kind)
      loadsAsked.add(kind)
      try {
        await queue(kind, () => ensure(kind))
      } finally {
        loadsAsked.delete(kind)
        cancelsEarly.delete(kind)
      }
      break
    }
    case 'cancel-load': {
      const kind = kindOf(msg.kind, { nmt: true })
      const entry = downloading.get(kind)
      if (entry) stopDownload(entry, 'The download was cancelled.', true)
      else if (loadsAsked.has(kind)) cancelsEarly.set(kind, 'The download was cancelled.')
      break
    }
    case 'unload': {
      if (msg.kind === 'image') {
        await queue('image', () => photo.unload())
        send({ t: 'unloaded', kind: 'image' })
        break
      }
      const kind = kindOf(msg.kind)
      await queue(kind, async () => {
        if (qvac.sdk) await unloadNow(kind)
      })
      send({ t: 'unloaded', kind })
      break
    }
    case 'status':
      await status()
      break
    case 'fit': {
      const held = !PHONE && (await askFit(msg))
      if (msg.id !== undefined) send({ t: 'fitted', id: msg.id, ...(held && { held }) })
      break
    }
    case 'delete': {
      const kind = kindOf(msg.kind)
      await queue(kind, () => remove(kind, msg.model))
      break
    }
    case 'transcribe':
      await queue('asr', () => transcribe(msg.id, msg.pcm, msg.language, msg.terms))
      break
    case 'read-image':
      await queue('ocr', () => readImage(msg.id, msg.image)).finally(() => {
        cancelled.delete(msg.id)
        idle('ocr')
      })
      break
    case 'minutes':
      try {
        const { id, transcript, people, language, agenda, space, callId } = msg
        preempt()
        await queue('llm', () => minutes(id, transcript, people, language, agenda, space, callId))
      } finally {
        cancelled.delete(msg.id)
      }
      break
    case 'detect':
    case 'my-notes-expand':
      AMBIENT.add(msg.id)
      try {
        await queue('llm', () => (msg.t === 'detect' ? detect(msg) : myNotesExpand(msg)))
      } finally {
        AMBIENT.delete(msg.id)
        cancelled.delete(msg.id)
        idleLlm()
      }
      break
    case 'translate':
      await translate(msg.id, msg.text, msg.from, msg.to)
      break
    case 'translate-message':
      await translateMessage(msg.id, msg)
      break
    case 'prepare':
    case 'missed':
    case 'follow-up':
    case 'checkin-draft':
    case 'week-summary':
      preempt()
      try {
        await queue('llm', () => {
          if (msg.t === 'prepare') return prepare(msg.id, msg.facts, msg.language)
          if (msg.t === 'missed') return missed(msg.id, msg.facts, msg.language)
          if (msg.t === 'follow-up') return followUp(msg.id, msg.facts, msg.language)
          if (msg.t === 'checkin-draft') return checkinDraft(msg.id, msg.lines, msg.language)
          return weekSummary(msg.id, msg.days, msg.language)
        })
      } finally {
        cancelled.delete(msg.id)
      }
      break
    case 'board':
      await queue('llm', () => board(msg.id, msg))
      break
    case 'index':
      await queue('embed', () => index(msg.id, msg.space, msg.docs)).finally(() => idle('embed'))
      break
    case 'catchup':
      await ambientJob('catchup', msg.id, () =>
        catchUp(msg.id, msg.transcript, msg.people, msg.language, msg.callId)
      )
      break
    case 'catchup-prime':
      await ambientJob('prime', msg.id, () => primeCatchUp(msg.id, msg))
      break
    case 'catchup-drop':
      await dropPrime(msg.callId)
      break
    case 'live':
      await ambientJob('live', msg.id, () =>
        liveSummary(msg.id, msg.transcript, msg.people, msg.language)
      )
      break
    case 'chapters':
      if (msg.mode === 'cached') {
        await chapters(msg.id, msg.space, msg.callId, msg.transcript, msg.language, msg.mode)
        break
      }
      await ambientJob('chapters', msg.id, () =>
        chapters(msg.id, msg.space, msg.callId, msg.transcript, msg.language, msg.mode)
      )
      break
    case 'ask':
      try {
        preempt()
        await answer(msg.id, msg.space, msg.question, msg.k, msg.exclude, msg.today)
      } finally {
        cancelled.delete(msg.id)
      }
      break
    case 'my-minutes':
      await minutesMine(msg.id, msg.space, msg.callId)
      break
    case 'similar':
      await similar(msg.id, msg.texts, msg.groups)
      break
    case 'related':
      await related(msg.id, msg.texts)
      break
    case 'photo-fit':
      await photo.fit(msg.id)
      break
    case 'photo-edit':
      await photo.editPhoto(msg)
      break
    case 'photo-delete':
      await photo.remove(msg.id)
      break
    case 'room-audio':
      await room.hear(msg.space, msg.callId, msg.atMs, msg.pcm)
      break
    case 'room-voices':
      await room.voices(msg.id, msg.space, msg.callId)
      break
    case 'room-drop':
      await room.drop(msg.space, msg.callId)
      if (msg.id !== undefined) send({ t: 'room-dropped', id: msg.id })
      break
    case 'cancel':
      // only a request still in hand: a cancel that came after it would drop a later one with its id
      if (handling.has(msg.id)) cancel(msg.id)
      photo.cancel(msg.id)
      room.stop(msg.id)
      break
  }
}

let closing = null
function shutdown() {
  if (closing) return closing
  closing = (async () => {
    for (const timer of models.idles.values()) clearTimeout(timer)
    clearTimeout(following.llmIdle)
    const unload = (async () => {
      try {
        if (qvac.sdk) {
          await forgetPrime()
          await unloadVoice().catch(unloadFailed)
          for (const kind of KINDS) await unloadNow(kind)
          await photo.unload()
          for (const modelId of nmt.values()) await qvac.sdk.unloadModel({ modelId })
          nmt.clear()
          await qvac.sdk.close()
        }
      } catch {}
    })()
    if (PHONE) {
      // a worklet terminated while an addon holds handles into it takes the app down
      await unload
      send({ t: 'closed' })
      io.quit()
      return
    }
    await Promise.race([unload, new Promise((resolve) => setTimeout(resolve, UNLOAD_FOR))])
    io.quit()
    Bare.exit(0)
  })()
  return closing
}

pipe.on('data', (data) => {
  const text = data.toString()
  if (text === 'pear:shutdown') {
    shutdown()
    return
  }
  let msg
  try {
    msg = JSON.parse(text)
  } catch {
    return
  }
  if (msg === null || typeof msg !== 'object') return
  const id = msg.t === 'cancel' ? undefined : msg.id
  if (id !== undefined) handling.set(id, (handling.get(id) ?? 0) + 1)
  // pear-runtime exits a thread on an uncaught error, so every request answers with its error
  handle(msg)
    .catch((err) => {
      send({
        t: 'error',
        ...(msg.id !== undefined && { id: msg.id }),
        ...(KINDS.includes(msg.kind) && { kind: msg.kind }),
        ...((msg.t === 'nmt-load' || msg.t === 'nmt-delete') && {
          kind: 'nmt',
          ...(typeof msg.model === 'string' && { model: msg.model.slice(0, 80) })
        }),
        ...(msg.t === 'speech-status' || msg.t === 'speech-load' || msg.t === 'speech-delete'
          ? { kind: 'tts', request: msg.t }
          : {}),
        message: fit.messageOf(err),
        ...(err?.cancelled && { cancelled: true }),
        ...(typeof err?.why === 'string' && { code: err.why }),
        ...(Array.isArray(err?.models) && { models: err.models })
      })
    })
    .finally(() => {
      if (id === undefined) return
      const left = handling.get(id) - 1
      if (left > 0) return handling.set(id, left)
      handling.delete(id)
      // a cancel that came while it ran is spent with it
      cancelled.delete(id)
    })
})
if (PHONE) {
  pipe.on('error', noop)
  pipe.on('end', () => shutdown())
} else {
  watchParent({
    pipe,
    ppid: () => os.ppid(),
    alive: aliveOf(os.kill),
    gone: (why) => {
      console.error('the app is gone (' + why + '): stopping')
      shutdown()
    }
  })
}

try {
  if (!PHONE) require('./ggml').selectCpuBackend()
} catch {}

ready = true
