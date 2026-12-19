const test = require('brittle')
const g = require('../workers/lib/ground')
const findings = require('../workers/lib/findings')
const follow = require('../workers/lib/follow')
const questions = require('../workers/lib/questions')
const detection = require('../workers/lib/detect')
const { TALK, lines } = require('./helpers/found')

// A model that is only a function
const model = (answers) => {
  const asked = []
  const complete = (history, format) => {
    asked.push({ history, format })
    const answer = answers.shift()
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)
  }
  return { asked, complete }
}

// What the model says when a request doesn't fit its context
const TOO_LONG = () =>
  new Error(
    'Request uses 8759 context units and leaves no room to generate within the effective context capacity (8192 units) for model "x". Reduce the prompt size, start a new conversation, or raise ctx_size.'
  )

test('should follow the agenda only to an item the talk is about', (t) => {
  const agenda = [{ title: 'Release plan' }, { title: 'Installer' }, { title: 'Hiring' }]
  const ok = follow.parse('{"line":3,"title":"Installer","item":2}', { agenda, lines })
  t.alike(ok, {
    index: 1,
    n: 3,
    key: 'k-bruno',
    name: 'Bruno',
    momentMs: 12000,
    quote: TALK[2].text
  })
  t.is(follow.parse('{"line":0,"title":"","item":0}', { agenda, lines }), null, 'none')
  t.is(
    follow.parse('{"line":3,"title":"Pricing","item":4}', { agenda, lines }),
    null,
    'an item that is not there'
  )
  t.is(follow.parse('{"line":3,"title":"Installer","item":"2"}', { agenda, lines }), null)
  t.is(
    follow.parse('{"line":3,"title":"Release plan","item":2}', { agenda, lines }),
    null,
    'a title and a number of two items'
  )
  t.is(
    follow.parse('{"line":3,"title":"installer ","item":2}', { agenda, lines }).index,
    1,
    'the title as it was copied, give or take case'
  )
  t.is(
    follow.parse('{"line":99,"title":"Installer","item":2}', { agenda, lines }),
    null,
    'a line nobody said'
  )
  t.is(
    follow.parse('{"line":3,"title":"Hiring","item":3}', { agenda, lines }),
    null,
    'Hiring is not in those lines'
  )
  t.is(
    follow.parse('{"line":3,"title":"Release plan","item":1}', { agenda, lines }),
    null,
    'Release plan is not what lines 2 to 4 are about'
  )
  const crowd = [{ title: 'Beta Friday' }, { title: 'Beta shipping' }]
  t.is(
    follow.parse('{"line":2,"title":"Beta Friday","item":1}', { agenda: crowd, lines }),
    null,
    'two items that match alike: none'
  )
  const closer = [{ title: 'Friday beta shipping' }, { title: 'Beta' }]
  t.is(
    follow.parse('{"line":2,"title":"beta","item":2}', { agenda: closer, lines }),
    null,
    'another item is there more'
  )
  t.exception(() => follow.parse('nope', { agenda, lines }))
  const chat = follow.history([{ title: 'A <b>tag</b>' }, { title: '' }], lines.slice(0, 1))
  t.ok(chat[1].content.startsWith('Agenda:\n1. A tag\n2. -\n\n<transcript>'))
  t.ok(chat[0].content.endsWith('/no_think'))
  t.ok(follow.RESPONSE_FORMAT.json_schema.strict)
})

test('should find the questions in the lines and what came after', (t) => {
  t.is(questions.questionOf('Who owns the migration budget?'), 'Who owns the migration budget?')
  t.is(questions.questionOf('I think so. Can you send it? Thanks'), 'Can you send it?')
  t.is(questions.questionOf('Right?'), '', 'too short')
  t.is(questions.questionOf('No idea.'), '')
  t.is(questions.questionOf('Why not now?'), 'Why not now?')
  t.is(questions.questionOf('Is it ok?'), '', 'under three words... and short')
  t.is(questions.questionOf('What? ' + 'x'.repeat(400) + '?').length <= 300, true)
  // a question in any script that has a question mark
  t.is(questions.questionOf('Vamos lançar o beta na sexta?'), 'Vamos lançar o beta na sexta?')
  t.is(questions.questionOf('Listo. ¿Quién paga el viaje?'), '¿Quién paga el viaje?')
  t.is(questions.questionOf('Wer übernimmt das Budget?'), 'Wer übernimmt das Budget?')
  t.is(questions.questionOf('حسناً. من سيدفع ميزانية النقل؟'), 'من سيدفع ميزانية النقل؟')
  t.is(questions.questionOf('好的。谁负责迁移预算？'), '谁负责迁移预算？', 'no spaces, still words')
  t.is(questions.questionOf('谁？'), '', 'one word is no question to keep')
  t.is(questions.questionOf('Ok?! Sure.'), '', 'too short, whatever its end')
  const found = questions.candidatesOf(lines)
  t.is(found.length, 2)
  t.is(found[0].n, 1)
  t.is(found[0].question, 'Okay, so are we shipping the beta?')
  t.is(found[0].after.length, 4)
  t.is(found[1].n, 4)
  t.is(found[1].after.length, 1)
  t.is(found[1].source, '[4] [00:20] Ana: Who owns the migration budget?')
  t.is(found[1].quote, TALK[3].text)
  const long = g.linesOf([
    { name: 'A', startMs: 0, text: 'Is this question long enough to count?' },
    ...Array.from({ length: 20 }, (_, i) => ({ name: 'B', startMs: i + 1, text: 'answer ' + i }))
  ])
  t.is(questions.candidatesOf(long)[0].after.length, 14, 'only so many lines after')
  const wordy = g.linesOf([
    { name: 'A', startMs: 0, text: 'Is this question long enough to count?' },
    { name: 'B', startMs: 1, text: 'w'.repeat(390) },
    { name: 'B', startMs: 2, text: 'w'.repeat(390) },
    { name: 'B', startMs: 3, text: 'w'.repeat(390) },
    { name: 'B', startMs: 4, text: 'w'.repeat(390) }
  ])
  t.is(questions.candidatesOf(wordy)[0].after.length, 3, 'or so many characters')
})

test('should report as unanswered only what the model says so about', (t) => {
  const batch = questions.candidatesOf(lines)
  const out = questions.parse(
    '{"answers":[{"question":1,"line":2},{"question":2,"line":0},{"question":2,"line":0},{"question":7,"line":0},{"question":"1","line":0},null]}',
    batch
  )
  t.alike(out, [
    {
      n: 4,
      key: 'k-ana',
      name: 'Ana',
      momentMs: 20000,
      question: 'Who owns the migration budget?',
      quote: TALK[3].text
    }
  ])
  // a line that isn't one said after the question is no answer
  const open = (answer) => questions.parse(JSON.stringify({ answers: [answer] }), batch)
  t.is(open({ question: 2, line: 0 }).length, 1, 'the model says nothing answered it')
  t.is(open({ question: 1, line: 4 }).length, 0, 'a later line answers the first question')
  t.is(open({ question: 1, line: 1 }).length, 1, 'its own line is not an answer')
  t.is(open({ question: 1, line: 'x' }).length, 1)
  // The model's verdict is the answer, whatever the language: no list of words overrides it
  for (const reply of [
    'No idea, we need to check.',
    'Não sei',
    'No lo sé',
    'لا أعرف',
    'Keine Ahnung'
  ]) {
    const said = [{ ...batch[1], after: [{ n: 9, text: reply }] }]
    t.is(questions.parse('{"answers":[{"question":1,"line":0}]}', said).length, 1, reply + ': open')
    t.is(questions.parse('{"answers":[{"question":1,"line":9}]}', said).length, 0, reply + ': not')
  }
  t.ok(questions.SYSTEM.includes('in any language, are not answers'))
  t.exception(() => questions.parse('nope', batch))
  const chat = questions.history(batch)
  t.ok(chat[1].content.includes('Question 2:\n[4] [00:20] Ana: Who owns'))
  t.ok(chat[1].content.includes('Said after it:\n[5] [00:24] Bruno'))
  t.ok(questions.history([{ ...batch[1], after: [] }])[1].content.includes('(nothing)'))
  t.ok(questions.RESPONSE_FORMAT.json_schema.strict)
  t.is(questions.batchesOf(batch, { ctxSize: 8192 }).length, 1)
  const many = Array.from({ length: 60 }, () => batch[0])
  const batches = questions.batchesOf(many, { ctxSize: 3000 })
  t.ok(batches.length > 1)
  t.is(batches.flat().length, questions.CAP)
})

test('should find decisions and tasks in the whole talk, part by part', async (t) => {
  const answer = JSON.stringify({
    decisions: [{ line: 2, text: 'Ship the beta on Friday' }],
    tasks: [{ line: 3, task: 'Write the installer', owner: 'Bruno', due: 'Monday' }]
  })
  const m = model([answer])
  const progress = []
  const out = await detection.detect(
    'findings',
    {
      entries: TALK,
      people: ['Ana', 'Bruno'],
      known: { decisions: [5, 'a'.repeat(400)], tasks: null }
    },
    { complete: m.complete, ctxSize: 8192, progress: (p, counts) => progress.push([p, counts]) }
  )
  t.is(out.decisions.length, 1)
  t.is(out.tasks[0].owner, 'Bruno')
  t.alike(progress, [[100, { done: 1, total: 1 }]], 'one request: said once, when done')
  t.is(m.asked[0].format, findings.RESPONSE_FORMAT)

  const known = await detection.detect(
    'findings',
    { entries: TALK, known: { decisions: ['ship the beta friday'] } },
    { complete: model([answer]).complete, ctxSize: 8192 }
  )
  t.is(known.decisions.length, 0, 'what is known is not offered again')

  // with the call's day the model is told it, and a due day the words name is kept
  const dated = model([
    JSON.stringify({
      decisions: [],
      tasks: [
        { line: 3, task: 'Write the installer', owner: 'Bruno', due: 'Monday', day: '2025-10-27' }
      ]
    })
  ])
  const day = await detection.detect(
    'findings',
    { entries: TALK, people: ['Ana', 'Bruno'], day: '2025-10-24T00:00' },
    { complete: dated.complete, ctxSize: 8192 }
  )
  t.is(day.tasks[0].day, '2025-10-27', 'the Monday after a Friday call')
  t.ok(dated.asked[0].history[1].content.includes('The call was on Friday, 2025-10-24.'))

  const empty = await detection.detect(
    'findings',
    { entries: [] },
    { complete: m.complete, ctxSize: 8192 }
  )
  t.alike(empty, { decisions: [], tasks: [] })

  const big = Array.from({ length: 60 }, (_, i) => ({
    name: 'Ana',
    startMs: i * 1000,
    text: 'we talk about things number ' + i + ' ' + 'blah '.repeat(60)
  }))
  const parts = model(Array.from({ length: 20 }, () => '{"decisions":[],"tasks":[]}'))
  const longRun = []
  await detection.detect(
    'findings',
    { entries: big },
    { complete: parts.complete, ctxSize: 3000, progress: (p, counts) => longRun.push([p, counts]) }
  )
  t.ok(parts.asked.length > 1, 'a long talk goes in parts')
  t.alike(longRun[0], [0, { done: 0, total: parts.asked.length }], 'the parts counted before')
  t.alike(longRun.at(-1), [100, { done: parts.asked.length, total: parts.asked.length }])
  t.is(longRun.length, parts.asked.length + 1, 'and after each one')
  await t.exception(
    detection.detect(
      'findings',
      { entries: big },
      { complete: () => Promise.resolve(''), ctxSize: 600 }
    ),
    /too small/
  )
})

test('should ask a part as two halves when the model says it is too long', async (t) => {
  // the first request of every part is refused; the halves answer
  const talk = Array.from({ length: 8 }, (_, i) => ({
    name: 'Ana',
    startMs: i * 1000,
    text: 'we decided number ' + i
  }))
  const asked = []
  const complete = (history) => {
    asked.push(history)
    return asked.length === 1
      ? Promise.reject(TOO_LONG())
      : Promise.resolve('{"decisions":[],"tasks":[]}')
  }
  const out = await detection.detect('findings', { entries: talk }, { complete, ctxSize: 8192 })
  t.alike(out, { decisions: [], tasks: [] })
  t.is(asked.length, 3, 'the whole part, then its two halves')

  // a question batch too: the batch is split too
  const asks = Array.from({ length: 4 }, (_, i) => ({
    name: 'Ana',
    startMs: i * 20000,
    text: 'Who owns the budget number ' + i + ' for this?'
  }))
  const sent = []
  const answer = (history) => {
    sent.push(history)
    return sent.length === 1 ? Promise.reject(TOO_LONG()) : Promise.resolve('{"questions":[]}')
  }
  const found = await detection.detect(
    'questions',
    { entries: asks },
    { complete: answer, ctxSize: 8192 }
  )
  t.alike(found, { questions: [] })
  t.ok(sent.length >= 3, 'a batch too long is split')

  // a single line that is still too long gives up in words a person reads, and no other error is split
  await t.exception(
    detection.detect(
      'findings',
      { entries: talk.slice(0, 1) },
      { complete: () => Promise.reject(TOO_LONG()), ctxSize: 8192 }
    ),
    /too long for the model on this computer/,
    'a person reads a sentence, never the SDK’s "context units"'
  )
  const other = []
  await t.exception(
    detection.detect(
      'findings',
      { entries: talk },
      {
        complete: () => (other.push(1), Promise.reject(new Error('the model stopped'))),
        ctxSize: 8192
      }
    ),
    /model stopped/
  )
  t.is(other.length, 1, 'an error that is not about size is not asked again')
})

test('should ask again once when the answer is no JSON, then give up', async (t) => {
  const good = '{"decisions":[],"tasks":[]}'
  const again = model(['not json', good])
  t.alike(
    await detection.detect(
      'findings',
      { entries: TALK },
      { complete: again.complete, ctxSize: 8192 }
    ),
    {
      decisions: [],
      tasks: []
    }
  )
  t.is(again.asked.length, 2)
  const twice = model(['no', 'still no'])
  await t.exception(
    detection.detect('findings', { entries: TALK }, { complete: twice.complete, ctxSize: 8192 }),
    /not JSON/
  )
  const failing = model([new Error('boom')])
  await t.exception(
    detection.detect('findings', { entries: TALK }, { complete: failing.complete, ctxSize: 8192 }),
    /boom/
  )
  let stop = false
  const cancelling = model(['{"decisions":[],"tasks":[]}'])
  stop = true
  const error = await detection
    .detect(
      'findings',
      { entries: TALK },
      { complete: cancelling.complete, ctxSize: 8192, cancelled: () => stop }
    )
    .catch((err) => err)
  t.ok(error.cancelled)
  await t.exception(
    detection.detect('guess', {}, { complete: () => Promise.resolve(''), ctxSize: 8192 }),
    /kind must be/
  )
  t.alike(
    await detection.detect('findings', null, {
      complete: () => Promise.resolve('{}'),
      ctxSize: 8192
    }),
    {
      decisions: [],
      tasks: []
    }
  )
})

test('should say which agenda item the latest talk is on', async (t) => {
  const agenda = [{ title: 'Release plan' }, { title: 'Installer' }, 5, { title: 7 }]
  const m = model(['{"line":3,"title":"Installer","item":2}'])
  const out = await detection.detect(
    'follow',
    { entries: TALK, agenda },
    { complete: m.complete, ctxSize: 8192 }
  )
  t.is(out.match.index, 1)
  t.is(m.asked[0].format, follow.RESPONSE_FORMAT)
  t.alike(
    await detection.detect(
      'follow',
      { entries: TALK, agenda: [] },
      { complete: m.complete, ctxSize: 8192 }
    ),
    { match: null }
  )
  t.alike(
    await detection.detect(
      'follow',
      { entries: [], agenda },
      { complete: m.complete, ctxSize: 8192 }
    ),
    { match: null }
  )
  t.alike(
    await detection.detect('follow', { entries: TALK }, { complete: m.complete, ctxSize: 8192 }),
    { match: null }
  )
  await t.exception(
    detection.detect('follow', { entries: TALK, agenda }, { complete: m.complete, ctxSize: 500 }),
    /too small/
  )
  // only the latest lines that fit go in
  const big = Array.from({ length: 80 }, (_, i) => ({
    name: 'Ana',
    startMs: i,
    text: 'talking about the installer ' + i + ' ' + 'blah '.repeat(30)
  }))
  const tight = model(['{"line":0,"title":"","item":0}'])
  await detection.detect(
    'follow',
    { entries: big, agenda },
    { complete: tight.complete, ctxSize: 1500 }
  )
  const sent = tight.asked[0].history[1].content
  t.ok(
    sent.includes(' ' + 80 + ']') ||
      sent.includes('[' + 80 + '] '.slice(0, 0)) ||
      sent.includes('installer 79'),
    'the last line is in'
  )
  t.absent(sent.includes('installer 0 '), 'the first is not')
})

test('should list the questions nobody answered, in the order asked', async (t) => {
  const m = model(['{"answers":[{"question":2,"line":0},{"question":1,"line":0}]}'])
  const progress = []
  const out = await detection.detect(
    'questions',
    { entries: TALK },
    { complete: m.complete, ctxSize: 8192, progress: (p, counts) => progress.push([p, counts]) }
  )
  t.alike(
    out.questions.map((q) => q.n),
    [1, 4]
  )
  t.alike(progress, [[100, { done: 1, total: 1 }]])
  // many questions go in batches: counted before the first and after each
  const asked = Array.from({ length: 60 }, (_, i) => ({
    name: i % 2 ? 'Bruno' : 'Ana',
    startMs: i * 20000,
    text: 'Who owns the budget number ' + i + ' for this quarter, and when?'
  }))
  const batched = model(Array.from({ length: 30 }, () => '{"answers":[]}'))
  const counts = []
  await detection.detect(
    'questions',
    { entries: asked },
    { complete: batched.complete, ctxSize: 3000, progress: (p, c) => counts.push([p, c]) }
  )
  const total = batched.asked.length
  t.ok(total > 1, 'in batches')
  t.alike(counts[0], [0, { done: 0, total }])
  t.alike(counts.at(-1), [100, { done: total, total }])
  t.alike(
    await detection.detect(
      'questions',
      { entries: [{ name: 'A', startMs: 0, text: 'No questions here.' }] },
      { complete: m.complete, ctxSize: 8192 }
    ),
    { questions: [] }
  )
})
