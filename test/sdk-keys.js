const test = require('brittle')
const ask = require('../workers/lib/ask')
const boardAi = require('../workers/lib/board-ai')
const daily = require('../workers/lib/daily')
const findings = require('../workers/lib/findings')
const follow = require('../workers/lib/follow')
const live = require('../workers/lib/live')
const minutes = require('../workers/lib/minutes')
const myNotes = require('../workers/lib/my-notes-expand')
const prepare = require('../workers/lib/prepare')
const questions = require('../workers/lib/questions')

test('should ask QVAC only with the keys its completion schemas take', async (t) => {
  const { generationParamsSchema, responseFormatSchema } = await import('@qvac/inference/surface')
  const part = { lines: ['a'], starts: [0], endMs: 60000 }
  const params = [
    ask.ANSWER_PARAMS,
    live.CATCHUP_PARAMS,
    live.LIVE_PARAMS,
    live.CHAPTER_PARAMS,
    myNotes.PARAMS
  ]
  const formats = [
    boardAi.THEMES_FORMAT,
    boardAi.MINDMAP_FORMAT,
    daily.DRAFT_FORMAT,
    daily.WEEK_FORMAT,
    findings.RESPONSE_FORMAT,
    follow.RESPONSE_FORMAT,
    live.CATCHUP_FORMAT,
    live.LIVE_FORMAT,
    live.chaptersFormat(part),
    minutes.RESPONSE_FORMAT,
    minutes.AGENDA_FORMAT,
    myNotes.FORMAT,
    prepare.RESPONSE_FORMAT,
    questions.RESPONSE_FORMAT
  ]
  for (const p of params) t.ok(generationParamsSchema.safeParse(p).success)
  for (const format of formats) t.ok(responseFormatSchema.safeParse(format).success)
  t.absent(generationParamsSchema.safeParse({ temp: 0 }).success, 'the old key is refused')
})
