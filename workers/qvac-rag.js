const fs = require('bare-fs')
const path = require('bare-path')
const rag = require('./lib/ask')
const similarity = require('./lib/similar')
const fit = require('./lib/fit')
const { send } = require('./qvac-pipe')
const qvac = require('./qvac-sdk')
const { PHONE, config, inflight, cancelled, boot, queue } = qvac
const { cancelError, inCallError, isCached } = qvac
const models = require('./qvac-models')
const { ensure, idle } = models
const { askDir, spaceFile } = require('./qvac-files')

const EMBED_BATCH = 8 // pieces embedded in one request
const indexes = new Map() // space -> { model, entries: [{ id, hash, text, meta, vector }] }

// One made with another embedding model, or that can't be read, starts again empty
async function readIndex(space) {
  if (indexes.has(space)) return indexes.get(space)
  let index = { model: config.embed.model, entries: [] }
  try {
    const saved = JSON.parse(await fs.promises.readFile(spaceFile(askDir, space), 'utf8'))
    if (saved.model === index.model && Array.isArray(saved.entries)) {
      const entries = saved.entries.map((entry) => ({
        ...entry,
        vector: rag.unpackVector(entry.vector)
      }))
      index = { model: saved.model, entries }
    }
  } catch {}
  indexes.set(space, index)
  return index
}

async function writeIndex(space, index) {
  const file = spaceFile(askDir, space)
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  const entries = index.entries.map((entry) => ({ ...entry, vector: rag.packVector(entry.vector) }))
  await fs.promises.writeFile(file + '.tmp', JSON.stringify({ model: index.model, entries }))
  await fs.promises.rename(file + '.tmp', file)
}

async function index(id, space, docs) {
  if (!Array.isArray(docs)) throw new Error('docs must be a list')
  spaceFile(askDir, space)
  const current = await readIndex(space)
  const plan = rag.planIndex(current.entries, rag.indexDocsOf(docs))
  const added = []
  if (plan.embed.length > 0) {
    const modelId = await ensure('embed')
    for (let i = 0; i < plan.embed.length; i += EMBED_BATCH) {
      // the pieces done so far are lost: the app indexes again after the call
      if (PHONE && models.inCall) throw inCallError()
      const batch = plan.embed.slice(i, i + EMBED_BATCH)
      const text = batch.map((doc) => rag.DOC_PREFIX + doc.text)
      const { embedding } = await qvac.sdk.embed({ modelId, text })
      batch.forEach((doc, j) => added.push({ ...doc, vector: embedding[j] }))
    }
  }
  if (added.length > 0 || plan.removed > 0) {
    current.entries = [...plan.keep, ...added]
    await writeIndex(space, current)
  }
  const total = current.entries.length
  send({ t: 'indexed', id, space, added: added.length, removed: plan.removed, total })
}

async function answer(id, space, question, k, exclude, today) {
  if (typeof question !== 'string' || !question.trim() || question.length > rag.QUESTION_MAX) {
    throw new Error(`question must be 1 to ${rag.QUESTION_MAX} characters`)
  }
  spaceFile(askDir, space)
  const pieces = await queue('embed', async () => {
    const current = await readIndex(space)
    if (current.entries.length === 0) return []
    const modelId = await ensure('embed')
    const { embedding } = await qvac.sdk.embed({
      modelId,
      text: rag.QUERY_PREFIX + question.trim()
    })
    // nearest first: what is left out when the model finds them too long is the farthest
    return rag.nearest(rag.without(current.entries, exclude), embedding, rag.searchOptions(k))
  }).finally(idle)
  if (pieces.length === 0) {
    send({ t: 'answer', id, text: '', citations: [] })
    return
  }
  await queue('llm', () =>
    fit.trimming(pieces, (some) => complete(id, question.trim(), rag.promptOrder(some), today))
  )
}

async function complete(id, question, pieces, today) {
  if (cancelled.has(id)) throw cancelError()
  const modelId = await ensure('llm')
  const run = qvac.sdk.completion({
    modelId,
    history: rag.answerHistory(question, pieces, { today }),
    generationParams: rag.ANSWER_PARAMS,
    captureThinking: true // a thinking model's <think> block arrives apart: not the answer
  })
  inflight.set(id, run.requestId)
  let text = ''
  try {
    for await (const event of run.events) {
      if (event.type !== 'contentDelta') continue
      text += event.text
      send({ t: 'answer-delta', id, text: event.text })
    }
    await run.final
  } catch (err) {
    if (err instanceof qvac.sdk.InferenceCancelledError) throw cancelError()
    throw err
  } finally {
    inflight.delete(id)
  }
  text = text.trim()
  send({ t: 'answer', id, text, citations: rag.citationsOf(text, pieces) })
}

// Only a person merges two tasks; this never downloads the model
async function similar(id, texts, groups) {
  const list = similarity.textsOf(texts)
  const sets = similarity.groupsOf(groups, list.length)
  await boot()
  if (!isCached(qvac.sdk[config.embed.model])) throw new Error('No model on this computer')
  const pairs = await queue('embed', async () => {
    const modelId = await ensure('embed')
    const vectors = []
    for (let i = 0; i < list.length; i += EMBED_BATCH) {
      const { embedding } = await qvac.sdk.embed({ modelId, text: list.slice(i, i + EMBED_BATCH) })
      vectors.push(...embedding)
    }
    return similarity.pairsOf(vectors, sets)
  }).finally(idle)
  send({ t: 'similar', id, pairs })
}

module.exports = { index, answer, similar }
