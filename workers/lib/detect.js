// What the AI finds in a transcript on this computer (11.13 decisions and tasks, 11.21 the agenda
// item the talk is on, 11.22 questions nobody answered): the requests workers/qvac.js answers
// with `detect`. This is the part that is not the model: it cuts the transcript into the
// requests that fit the context, asks (through `complete`, which the worker gives it: a chat in,
// the model's text out), checks every answer against the lines it cites and puts the parts
// together. A suggestion that the transcript doesn't support never gets out. Nothing here
// imports the QVAC SDK, so it runs under test with a model that is only a function.
const g = require('./ground')
const fit = require('./fit')
const findings = require('./findings')
const follow = require('./follow')
const questions = require('./questions')

const KINDS = ['findings', 'follow', 'questions']
const MAX_REQUESTS = 24 // model requests one run may make
const OVERLAP = 3 // lines a part repeats from the one before
const FOLLOW_LINES = 12 // the latest lines the agenda follower reads
const FOLLOW_MIN_BUDGET = 150 // tokens of transcript below which a request isn't worth making

// kind: 'findings' | 'follow' | 'questions'
//   payload.entries: the transcript [{ key?, name, startMs, text }]; payload.people: names
//   findings also takes payload.known: { decisions: [words], tasks: [words] } (not to offer again)
//   and payload.day: the call's day (YYYY-MM-DD), which the days its tasks' words name count from
//   follow also takes payload.agenda: [{ title }]
// complete(history, responseFormat) → the model's text; progress(percentage, { done, total }) after
// each request, and once before the first when there are more than one (a count, not a guess);
// cancelled() → whether the run was cancelled. Resolves with:
//   findings → { decisions, tasks }  follow → { match: {…} | null }  questions → { questions }
async function detect(
  kind,
  payload,
  { complete, ctxSize, progress = noop, cancelled = () => false }
) {
  if (!KINDS.includes(kind)) throw new Error('kind must be findings, follow or questions')
  const run = { complete, cancelled }
  const lines = g.linesOf(payload?.entries)
  if (kind === 'findings') return await findAll(lines, payload, run, ctxSize, progress)
  if (kind === 'follow') return await followOne(lines, payload, run, ctxSize)
  return await askAll(lines, run, ctxSize, progress)
}

async function findAll(lines, payload, run, ctxSize, progress) {
  if (lines.length === 0) return { decisions: [], tasks: [] }
  const people = g.peopleOf(payload.people)
  const day = typeof payload.day === 'string' ? payload.day.slice(0, 10) : ''
  const budget = g.budgetOf(ctxSize, findings.SYSTEM + people.join(', ') + day + ' Wednesday')
  if (budget < 100) throw new Error('The context is too small')
  const parts = g.partsOfLines(lines, { budget, overlap: OVERLAP }).slice(0, MAX_REQUESTS)
  const results = []
  if (parts.length > 1) progress(0, { done: 0, total: parts.length })
  for (const [i, part] of parts.entries()) {
    // a part the model says is too long for it is asked as two halves
    results.push(
      ...(await fit.fitting(part, async (lines) => [
        await request(
          findings.history(lines, { people, day }),
          findings.RESPONSE_FORMAT,
          (text) => findings.parse(text, { lines, people, day }),
          run
        )
      ]))
    )
    progress(Math.round(((i + 1) / parts.length) * 100), { done: i + 1, total: parts.length })
  }
  return findings.merge(results, knownOf(payload.known))
}

// What was offered or added already, as words: strings only, a few of them
function knownOf(known) {
  const words = (list) =>
    (Array.isArray(list) ? list : [])
      .filter((item) => typeof item === 'string')
      .map((item) => item.slice(0, 300))
      .slice(0, 500)
  return { decisions: words(known?.decisions), tasks: words(known?.tasks) }
}

async function followOne(lines, payload, run, ctxSize) {
  const agenda = (Array.isArray(payload.agenda) ? payload.agenda : []).filter(
    (item) => item !== null && typeof item === 'object' && typeof item.title === 'string'
  )
  if (agenda.length === 0 || lines.length === 0) return { match: null }
  const budget = g.budgetOf(ctxSize, follow.SYSTEM + follow.history(agenda, [])[1].content)
  if (budget < FOLLOW_MIN_BUDGET) throw new Error('The context is too small')
  // the latest lines that fit, ending with the last one said
  const recent = []
  let used = 0
  for (const line of lines.slice(-FOLLOW_LINES).reverse()) {
    const cost = g.tokensOf(g.promptLine(line)) + 1
    if (used + cost > budget && recent.length > 0) break
    recent.unshift(line)
    used += cost
  }
  // a refusal asks again with the newest half of them (fit.js)
  const match = await fit.trimming(
    recent,
    (some) =>
      request(
        follow.history(agenda, some),
        follow.RESPONSE_FORMAT,
        (text) => follow.parse(text, { agenda, lines: some }),
        run
      ),
    { keep: 'last' }
  )
  return { match }
}

async function askAll(lines, run, ctxSize, progress) {
  const batches = questions
    .batchesOf(questions.candidatesOf(lines), { ctxSize })
    .slice(0, MAX_REQUESTS)
  const found = []
  if (batches.length > 1) progress(0, { done: 0, total: batches.length })
  for (const [i, batch] of batches.entries()) {
    found.push(
      ...(await fit.fitting(batch, (some) =>
        request(
          questions.history(some),
          questions.RESPONSE_FORMAT,
          (text) => questions.parse(text, some),
          run
        )
      ))
    )
    progress(Math.round(((i + 1) / batches.length) * 100), { done: i + 1, total: batches.length })
  }
  return { questions: found.sort((a, b) => a.n - b.n) }
}

// One request, tried twice when the answer isn't JSON (or is cut short)
async function request(history, format, parse, { complete, cancelled }) {
  let failure = null
  for (let attempt = 0; attempt < 2; attempt++) {
    if (cancelled()) throw cancelError()
    const text = await complete(history, format)
    try {
      return parse(text)
    } catch (err) {
      failure = err
    }
  }
  throw failure
}

function cancelError() {
  const err = new Error('Cancelled')
  err.cancelled = true
  return err
}

function noop() {}

module.exports = { KINDS, MAX_REQUESTS, detect }
