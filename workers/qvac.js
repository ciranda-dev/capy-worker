// Its pattern comes from the workers/qvac.js of Holepunch's hello-pear-qvac-tui (Apache License
// 2.0), changed by Ciranda: see NOTICE.
// The AI worker: owns the QVAC SDK and its models apart from workers/main.js, as the Pear docs'
// QVAC guide does, because loading a model blocks its thread for seconds and a native addon that
// crashes takes its thread down, not the rooms. On a phone the same file is a second
// react-native-bare-kit worklet (lib/phone.js says what it takes there). One JSON object per frame
// on the pipe, `t` the tag:
//
//   in   { t: 'config', asr: { model, language }, llm: { model, ctxSize } }
//        { t: 'load' | 'unload' | 'delete', kind, model? }   kind: 'asr', 'llm' or 'embed'
//        { t: 'cancel-load', kind }                            kind may also be 'nmt'
//        { t: 'status' }
//        { t: 'fit', models, ask?, id? }
//        { t: 'transcribe', id, pcm, language }               pcm: base64 s16le 16 kHz mono, 30 s
//        { t: 'minutes', id, transcript, people, language, agenda, space?, callId? }
//        { t: 'my-minutes', id, space, callId }
//        { t: 'translate', id, text, from, to }
//        { t: 'translate-message', id, text, to, from?, mentions?, secure: false }
//        { t: 'index', id, space, docs }                      space: '<identity key>/<room id>'
//        { t: 'ask', id, space, question, k?, exclude?, today? }
//        { t: 'prepare', id, facts, language }
//        { t: 'checkin-draft', id, lines, language }
//        { t: 'week-summary', id, days, language }
//        { t: 'detect', id, kind, entries, people, … }        kind: findings, follow or questions
//        { t: 'board', id, task, notes?, transcript? }        task: themes or mindmap
//        { t: 'catchup', id, transcript, people, language, callId? }
//        { t: 'catchup-prime', id, callId, transcript, people, language, secure: false }
//        { t: 'catchup-drop', callId? }
//        { t: 'live', id, transcript, people, language }
//        { t: 'chapters', id, space, callId, transcript, language, mode? }   mode: cached or redo
//        { t: 'similar', id, texts, groups }
//        { t: 'nmt-status', models } | { t: 'nmt-load', model } | { t: 'nmt-delete', model }
//        { t: 'in-call', on }                                 a phone only
//        { t: 'cancel', id }
//        'pear:shutdown'
//
//   out  { t: 'progress', kind, model?, percentage, downloaded?, total? }, { t: 'waiting', kind },
//        { t: 'resumed', kind }, { t: 'loaded', kind, model }, { t: 'unloaded', kind },
//        { t: 'status', asr, llm, embed, memory, fit? }, { t: 'fitted', id, held? },
//        { t: 'transcript', id, text, segments, ms, language, detected },
//        { t: 'minutes-progress' | 'detect-progress' | 'ambient-progress', id, percentage, done,
//          total },
//        { t: 'minutes', id, minutes, model, at }, { t: 'my-minutes', id, kept },
//        { t: 'detected', id, kind, result, model }, { t: 'translated', id, text, from, to, via },
//        { t: 'message-translated', id, text, from, to, via, models? },
//        { t: 'indexed', id, space, added, removed, total }, { t: 'answer-delta', id, text },
//        { t: 'answer', id, text, citations }, { t: 'board', id, task, groups | map },
//        { t: 'prepared', id, summary, model }, { t: 'checkin-drafted', id, draft, model },
//        { t: 'week-summarized', id, summary, model },
//        { t: 'caught-up', id, catchUp, model, ttftMs, primed },
//        { t: 'catchup-primed', id, callId, primed, ms?, reason? },
//        { t: 'catchup-dropped', callId },
//        { t: 'live-summary', id, summary, parts, model },
//        { t: 'chapters', id, chapters, model, at, current, cached }, { t: 'similar', id, pairs },
//        { t: 'nmt-status', models }, { t: 'worker-error', … }, { t: 'closed' } (a phone),
//        { t: 'error', id?, kind?, model?, message, cancelled?, code?, models? }
// Everything loads in the order this worker always loaded it: the pipe before survive(), and
// survive() before anything else of its own runs
require('framed-stream')
require('b4a')
require('bare-fs')
const os = require('bare-os')
require('bare-path')
require('bare-storage')
require('which-runtime')
require('@qvac/langdetect-text')
require('./lib/minutes')
require('./lib/translate')
require('./lib/ask')
require('./lib/detect')
require('./lib/prepare')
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

const UNLOAD_FOR = 3000 // ms the models get to unload on quit: main cuts a worker off at 5 s

// Once this file has run, an error nobody caught goes to stderr and the window's error log
// instead of ending the worker (lib/survive.js)
let ready = false
survive({
  on: (event, fn) => Bare.on(event, fn),
  report: (entry) => {
    if (!pipe.destroyed) send({ t: 'worker-error', ...entry })
  },
  log: (line) => console.error(line),
  // a phone's worklet is a thread of the app: an exit there would be the app's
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
const { transcribe, minutes, minutesMine, detect, board } = minutesJobs
const { prepare, checkinDraft, weekSummary } = minutesJobs
const { index, answer, similar } = require('./qvac-rag')

function kindOf(kind, { nmt: nmtToo = false } = {}) {
  if (nmtToo && kind === 'nmt') return kind
  if (!KINDS.includes(kind)) throw new Error('kind must be asr, llm or embed')
  return kind
}

// A phone keeps the ids of its LLM and embedding jobs while they run, so a call that begins can
// stop them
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
      if (PHONE) setInCall(msg.on)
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
      await queue('asr', () => transcribe(msg.id, msg.pcm, msg.language))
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
    // beside the call, like the jobs that follow it: the minutes and Ask go first
    case 'detect':
      AMBIENT.add(msg.id)
      try {
        await queue('llm', () => detect(msg))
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
    case 'checkin-draft':
    case 'week-summary':
      preempt()
      try {
        await queue('llm', () => {
          if (msg.t === 'prepare') return prepare(msg.id, msg.facts, msg.language)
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
      await queue('embed', () => index(msg.id, msg.space, msg.docs)).finally(idle)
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
      // what this device kept needs no model, and never stops one being written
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
    case 'cancel':
      cancel(msg.id)
      break
  }
}

// A resident model holds native handles that keep this thread, and so the app, alive: unload
// before going, without a wedged unload holding the quit up past UNLOAD_FOR
let closing = null
function shutdown() {
  if (closing) return closing
  closing = (async () => {
    clearTimeout(models.embedIdle)
    clearTimeout(following.llmIdle)
    const unload = (async () => {
      try {
        if (qvac.sdk) {
          await forgetPrime()
          for (const kind of KINDS) await unloadNow(kind)
          for (const modelId of nmt.values()) await qvac.sdk.unloadModel({ modelId })
          nmt.clear()
          await qvac.sdk.close()
        }
      } catch {}
    })()
    if (PHONE) {
      // a worklet terminated while an addon still holds handles into it takes the app down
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
  // pear-runtime exits a thread on an uncaught error: every request answers with its error
  handle(msg).catch((err) => {
    send({
      t: 'error',
      ...(msg.id !== undefined && { id: msg.id }),
      ...(KINDS.includes(msg.kind) && { kind: msg.kind }),
      ...((msg.t === 'nmt-load' || msg.t === 'nmt-delete') && {
        kind: 'nmt',
        ...(typeof msg.model === 'string' && { model: msg.model.slice(0, 80) })
      }),
      message: fit.messageOf(err),
      ...(err?.cancelled && { cancelled: true }),
      ...(typeof err?.why === 'string' && { code: err.why }),
      ...(Array.isArray(err?.models) && { models: err.models })
    })
  })
})
// The app went away without saying goodbye (lib/orphan.js): the models are let go of as on a quit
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

// Before the SDK, and so the addon, is imported: ggml reads GGML_BACKEND_PATH when it first
// registers its backends (workers/ggml.js). A phone has no llama.cpp
try {
  if (!PHONE) require('./ggml').selectCpuBackend()
} catch {}

ready = true
