const test = require('brittle')
const fit = require('../workers/lib/fit')
const notes = require('../workers/lib/minutes')
const live = require('../workers/lib/live')
const detection = require('../workers/lib/detect')
const prepare = require('../workers/lib/prepare')
const daily = require('../workers/lib/daily')
const boardAi = require('../workers/lib/board-ai')
const rag = require('../workers/lib/ask')

// workers/lib/fit.js: the prompt-size guard every LLM request of workers/qvac.js goes through. Each
// helper path is run here the way qvac.js runs it, over an input far too long for a "model" that
// refuses, with llama.cpp's own words, any request above a limit: what comes back is whole, and no
// SDK text ever escapes

const SDK = (used = 8759) =>
  new Error(
    `Request uses ${used} context units and leaves no room to generate within the effective context capacity (8192 units) for model "x". Reduce the prompt size, start a new conversation, or raise ctx_size.`
  )

// A model that refuses any chat longer than `limit` characters, and else answers answer(history)
function model(limit, answer) {
  const asked = []
  const refused = []
  const complete = async (history) => {
    const size = history.reduce((sum, turn) => sum + turn.content.length, 0)
    if (size > limit) {
      refused.push(size)
      throw SDK()
    }
    asked.push(history)
    return answer(history)
  }
  return { complete, asked, refused }
}

const talk = (n, text = (i) => 'Bruno said item number ' + i + ' costs 1234 euros') =>
  Array.from({ length: n }, (_, i) => ({ name: 'Ana', startMs: i * 5000, text: text(i) }))

const noRawError = (t, err) => {
  t.is(err.message, fit.TOO_LONG, 'a sentence a person reads')
  t.absent(/context units|ctx_size/.test(err.message), 'never the SDK’s words')
}

test('should guess tokens on the safe side for names, numbers and other scripts', (t) => {
  const english = 'we ship the beta on friday'
  t.ok(
    fit.tokensOf(english) >= english.length / 4,
    'plain English: about a third of a token a letter'
  )
  t.ok(fit.tokensOf(english) <= english.length / 2.5)
  t.ok(fit.tokensOf('12345678') >= 8, 'every digit a token, as Qwen reads them')
  t.ok(fit.tokensOf('[01:15] Ana:') > '[01:15] Ana:'.length / 3.5, 'more than the old guess')
  t.ok(fit.tokensOf('ação, café') > fit.tokensOf('acao, cafe'), 'accents cost more')
  t.ok(fit.tokensOf('привет мир') > fit.tokensOf('privet mir'), 'Cyrillic costs more')
  t.ok(fit.tokensOf('مرحبا بالعالم') >= 'مرحبا بالعالم'.length * 0.7, 'Arabic too')
  t.ok(fit.tokensOf('会议纪要') >= 4 * 1.5, 'CJK: more than a token a character')
  t.ok(fit.tokensOf('🎉') >= 1, 'an emoji')
  t.ok(fit.tokensOf('ＡＢ') >= 3, 'full-width forms: as wide as CJK')
  t.ok(fit.tokensOf('\t\n\r') >= 1, 'whitespace')
  t.is(fit.tokensOf(''), 0)
  t.is(fit.tokensOf(null), 0)
  t.is(fit.tokensOf(undefined), 0)
  t.is(fit.charsFor(100), 250)
  t.is(fit.charsFor(-5), 0)
})

test('should know a refusal for length, and say it in words', (t) => {
  t.ok(fit.isTooLong(SDK()))
  t.ok(fit.isTooLong(new Error('effective context exceeded')))
  t.ok(fit.isTooLong(new Error('please raise ctx_size')))
  t.ok(fit.isTooLong(new Error('please raise ctxSize')))
  t.ok(fit.isTooLong(new Error('context window is full')))
  t.ok(fit.isTooLong(new Error('Too many tokens')))
  t.ok(fit.isTooLong(fit.tooLongError()))
  t.absent(fit.isTooLong(new Error('The minutes are not JSON')))
  t.absent(fit.isTooLong(new Error('The context is too small for minutes')))
  t.absent(fit.isTooLong(null))
  t.is(fit.messageOf(SDK()), fit.TOO_LONG)
  t.is(fit.messageOf(new Error('Cancelled')), 'Cancelled')
  t.is(fit.messageOf('plain'), 'plain')
  t.is(fit.messageOf(null), 'Something went wrong')
  t.is(fit.messageOf({}), 'Something went wrong')
})

test('should ask in halves, trim, shrink, and give up in words', async (t) => {
  // fitting: halves until each fits, in order
  const sizes = []
  const out = await fit.fitting([1, 2, 3, 4, 5], async (items) => {
    if (items.length > 2) throw SDK()
    sizes.push(items.length)
    return items.map((n) => n * 10)
  })
  t.alike(out, [10, 20, 30, 40, 50])
  t.alike(sizes, [2, 1, 2])
  await t.exception(
    fit.fitting([1], () => Promise.reject(SDK())),
    /too long for the model/
  )
  await t.exception(
    fit.fitting([1, 2], () => Promise.reject(new Error('other'))),
    /other/
  )

  // trimming: the first half (best first), or the newest
  const first = await fit.trimming([1, 2, 3, 4], async (items) => {
    if (items.length > 1) throw SDK()
    return items
  })
  t.alike(first, [1])
  const last = await fit.trimming(
    [1, 2, 3, 4],
    async (items) => {
      if (items.length > 2) throw SDK()
      return items
    },
    { keep: 'last' }
  )
  t.alike(last, [3, 4])
  await t.exception(
    fit.trimming([1], () => Promise.reject(SDK())),
    /too long for the model/
  )
  await t.exception(
    fit.trimming([1, 2], () => Promise.reject(new Error('other'))),
    /other/
  )

  // shrinking: a smaller context each time, down to a quarter
  const tried = []
  t.is(
    await fit.shrinking(
      async (size) => {
        tried.push(size)
        if (size > 4000) throw SDK()
        return 'ok'
      },
      { ctxSize: 8192 }
    ),
    'ok'
  )
  t.alike(tried, [8192, 5734, 4013, 2809])
  await t.exception(
    fit.shrinking(() => Promise.reject(SDK()), { ctxSize: 8192 }),
    /too long for the model/
  )
  await t.exception(
    fit.shrinking(() => Promise.reject(new Error('other')), { ctxSize: 8192 }),
    /other/
  )

  // once: nothing to make smaller
  t.is(await fit.once(async () => 'fine'), 'fine')
  await t.exception(
    fit.once(() => Promise.reject(SDK())),
    /too long for the model/
  )
  await t.exception(
    fit.once(() => Promise.reject(new Error('other'))),
    /other/
  )
})

const MINUTES = JSON.stringify({
  title: 'Budget',
  summary: 'They went through the budget.',
  topics: [],
  decisions: [],
  actionItems: [],
  openQuestions: [],
  nextSteps: []
})

test('minutes: a part the model refuses is asked in halves, and every line is read', async (t) => {
  const transcript = talk(400)
  const parts = notes.partsOf(transcript, { ctxSize: 8192 })
  const m = model(3000, () => MINUTES)
  const results = []
  for (const [i, part] of parts.entries()) {
    results.push(
      ...(await fit.fitting(part, async (lines) => [
        notes.parseMinutes(
          await m.complete(notes.minutesHistory(lines, { part: i + 1, of: parts.length })),
          {}
        )
      ]))
    )
  }
  t.ok(m.refused.length > 0, 'the model refused the parts as they were cut')
  t.ok(results.length > parts.length, 'they were asked in halves')
  const read = m.asked.map((history) => history[1].content).join('\n')
  t.ok(
    transcript.every((entry) => read.includes(entry.text)),
    'every line was in a request the model answered'
  )
  // the merge of the part minutes, in halves too
  const merged = await fit.fitting(results, async (some) => [
    some.length === 1 ? some[0] : notes.parseMinutes(await m.complete(notes.mergeHistory(some)))
  ])
  t.ok(merged.length >= 1)
  // a single line the model can't take at all: words, not the SDK's
  try {
    await fit.fitting(['x'], async () => [
      await model(0, () => MINUTES).complete([{ content: 'x' }])
    ])
    t.fail('it should give up')
  } catch (err) {
    noRawError(t, err)
  }
})

test('findings, questions and the agenda follower: no raw error, the newest lines kept', async (t) => {
  const entries = talk(300, (i) => 'We decided number ' + i + '?')
  const m = model(2500, (history) =>
    history[0].content.includes('agenda') && !history[0].content.includes('question')
      ? JSON.stringify({ line: 0, title: '', item: 0 })
      : JSON.stringify({ decisions: [], tasks: [], answers: [] })
  )
  const found = await detection.detect(
    'findings',
    { entries },
    { complete: m.complete, ctxSize: 8192 }
  )
  t.alike(found, { decisions: [], tasks: [] })
  t.ok(m.refused.length > 0, 'refused, then asked in halves')
  const asked = await detection.detect(
    'questions',
    { entries },
    { complete: m.complete, ctxSize: 8192 }
  )
  t.ok(Array.isArray(asked.questions))
  // the follower reads the latest lines; refused, it asks with the newest half
  const follower = model(2000, () => JSON.stringify({ line: 0, title: '', item: 0 }))
  const followed = await detection.detect(
    'follow',
    { entries: talk(12, (i) => 'x'.repeat(150) + i), agenda: [{ title: 'Budget' }] },
    { complete: follower.complete, ctxSize: 8192 }
  )
  t.alike(followed, { match: null })
  t.ok(follower.refused.length > 0)
  t.ok(follower.asked[0][1].content.includes('x11'), 'the last line said is still there')
  // a model that refuses everything: words a person reads
  try {
    await detection.detect(
      'follow',
      { entries: talk(2), agenda: [{ title: 'Budget' }] },
      { complete: model(0).complete, ctxSize: 8192 }
    )
    t.fail('it should give up')
  } catch (err) {
    noRawError(t, err)
  }
})

const LIVE = JSON.stringify({
  topics: [{ title: 'Budget', summary: 'Costs.' }],
  decisions: [],
  openQuestions: []
})

test('the live summary and catch me up: parts in halves, merged, and words when nothing fits', async (t) => {
  const lines = talk(300)
  const parts = live.partsOf(lines, { ctxSize: 8192 })
  const m = model(3000, () => LIVE)
  const results = []
  for (const part of parts) {
    results.push(
      ...(await fit.fitting(part, async (some) => [
        live.parseLive(await m.complete(live.liveHistory(some)))
      ]))
    )
  }
  t.ok(m.refused.length > 0)
  t.ok(results.length > parts.length)
  t.ok(
    results.every((result) => result.topics.length === 1),
    'each half came back whole'
  )
  const merged = await fit.fitting(results.slice(0, 4), async (some) => [
    live.parseLive(await m.complete(live.liveMergeHistory(some)))
  ])
  t.is(merged.length, 1)
  // catch me up, from the summary of the parts: a refusal of that last request is words too
  try {
    await fit.once(() => model(10).complete(live.catchUpSummaryHistory(merged[0])))
    t.fail('it should give up')
  } catch (err) {
    noRawError(t, err)
  }
})

test('chapters: a part in halves keeps its own numbered lines and times', async (t) => {
  const lines = talk(200, (i) => 'Topic number ' + i + ' with a long explanation of things')
  const [part] = live.chapterParts(lines, { ctxSize: 8192 })
  const m = model(4000, (history) => {
    const first = Number(/\[(\d+)\] \[/.exec(history[1].content)[1])
    return JSON.stringify({ chapters: [{ line: first, title: 'A stretch' }] })
  })
  const indexes = part.lines.map((_, n) => n)
  const made = await fit.fitting(indexes, async (some) => {
    const piece =
      some.length === indexes.length
        ? part
        : live.slicePart(part, some[0], some[some.length - 1] + 1)
    t.ok(piece.lines[0].startsWith('[1] '), 'each half counts its lines from 1')
    return [live.parseChapters(await m.complete(live.chaptersHistory(piece)), piece)]
  })
  t.ok(m.refused.length > 0)
  const joined = live.joinChapters(made)
  t.is(joined[0].startMs, part.starts[0], 'the first chapter is where the call begins')
  t.ok(made.length > 1, 'the halves each have theirs')
  const half = live.slicePart(part, 2, 4)
  t.alike(half.starts, part.starts.slice(2, 4))
  t.is(half.endMs, part.starts[3])
  t.ok(half.lines[1].startsWith('[2] '))
})

test('prepare me, a check-in draft and the week: built again for a smaller context', async (t) => {
  const long = 'Can we get the Linux build today? It costs 4500 euros. '.repeat(4)
  const facts = {
    title: 'Standup',
    last: { date: '2026-10-21', minutes: { title: 'Beta', summary: 'x' }, decisions: [] },
    tasks: [],
    messages: Array.from({ length: 300 }, (_, i) => ({ name: 'Bea', at: 1e12 + i, text: long + i }))
  }
  const m = model(9000, () => JSON.stringify({ summary: 'They asked for the Linux build.' }))
  const sizes = []
  const out = await fit.shrinking(
    async (ctxSize) => {
      sizes.push(ctxSize)
      return prepare.parsePrepare(await m.complete(prepare.prepareHistory(facts, { ctxSize })))
    },
    { ctxSize: 8192 }
  )
  t.ok(out.summary)
  t.ok(sizes.length > 1, 'the prompt was built again, smaller')
  t.ok(m.asked[0][1].content.includes(long + '299'), 'the newest messages stay')

  const own = Array.from({ length: 400 }, (_, i) => ({
    startMs: i * 1000,
    text: 'I fixed bug ' + i
  }))
  const drafted = await fit.shrinking(
    async (ctxSize) => {
      await m.complete(daily.draftHistory(own, { ctxSize }))
      return 'drafted'
    },
    { ctxSize: 8192 }
  )
  t.is(drafted, 'drafted')

  const days = Array.from({ length: 5 }, (_, d) => ({
    date: '2026-10-2' + d,
    entries: Array.from({ length: 30 }, (_, i) => ({
      name: 'Person ' + i,
      yesterday: long,
      today: long,
      blockers: []
    }))
  }))
  const week = await fit.shrinking(
    async (ctxSize) => {
      await m.complete(daily.weekHistory(days, { ctxSize }))
      return 'summed'
    },
    { ctxSize: 8192 }
  )
  t.is(week, 'summed')
  try {
    await fit.shrinking((ctxSize) => model(10).complete(daily.weekHistory(days, { ctxSize })), {
      ctxSize: 8192
    })
    t.fail('it should give up')
  } catch (err) {
    noRawError(t, err)
  }
})

test('the canvas: notes trimmed to the first ones, the mind map made of less of the call', async (t) => {
  const list = Array.from({ length: 80 }, (_, i) => ({
    id: 'n' + i,
    text: 'A sticky note number ' + i
  }))
  const m = model(1500, (history) => {
    const ids = [...history[1].content.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]))
    return JSON.stringify({ groups: [{ theme: 'All', notes: ids }] })
  })
  const groups = await fit.trimming(list, async (some) => {
    const asked = boardAi.themesHistory(some)
    return boardAi.parseThemes(await m.complete(asked.history), asked.ids)
  })
  t.ok(m.refused.length > 0)
  t.ok(groups[0].ids.length > 0, 'the notes that fit are grouped')

  const map = model(6000, () =>
    JSON.stringify({ center: 'The call', branches: [{ title: 'Budget', points: ['Costs'] }] })
  )
  const out = await fit.shrinking(
    async (ctxSize) =>
      boardAi.parseMindmap(await map.complete(boardAi.mindmapHistory(talk(500), { ctxSize }))),
    { ctxSize: 8192 }
  )
  t.is(out.center, 'The call')
  t.ok(map.refused.length > 0)
})

test('ask: fewer pieces, the nearest kept, when the model finds them too long', async (t) => {
  const CALL = '001790000000000-0a1b2c3d'
  const pieces = Array.from({ length: 12 }, (_, i) => ({
    id: CALL + '/t/' + i,
    text: 'Call on 2025-10-19\n[0:06] Bea: ' + 'Linux right after. '.repeat(30) + i,
    meta: { callId: CALL, startMs: i * 1000, kind: 'transcript' }
  }))
  const m = model(3000, () => 'Linux right after [1].')
  const answer = await fit.trimming(pieces, async (some) =>
    m.complete(rag.answerHistory('What did we decide?', rag.promptOrder(some)))
  )
  t.is(answer, 'Linux right after [1].')
  t.ok(m.refused.length > 0)
  t.ok(m.asked[0][1].content.includes('after. 0'), 'the nearest piece is still there')
  t.absent(m.asked[0][1].content.includes('after. 11'), 'the farthest went')
})
