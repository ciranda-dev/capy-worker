const test = require('brittle')
const phone = require('../workers/lib/phone')

test('should keep a phone on the models it takes, each kind on its default otherwise', (t) => {
  t.alike(phone.MODELS.asr, ['WHISPER_TINY_Q8_0', 'WHISPER_BASE_Q8_0', 'WHISPER_SMALL_Q8_0'])
  t.alike(phone.MODELS.llm, [
    'LLAMA_3_2_1B_INST_Q4_0',
    'QWEN3_1_7B_INST_Q4',
    'QWEN3_4B_INST_Q4_K_M'
  ])
  t.alike(phone.MODELS.embed, ['EMBEDDINGGEMMA_300M_Q4_0'])
  t.alike(phone.MODELS.ocr, ['OCR_DOCTR_RECOGNIZER'], 'the picture reader too')
  t.alike(phone.KINDS, ['asr', 'llm', 'embed', 'ocr'])
  t.is(phone.modelOf('asr', 'WHISPER_SMALL_Q8_0'), 'WHISPER_SMALL_Q8_0')
  t.is(phone.modelOf('asr', 'WHISPER_LARGE_V3_TURBO'), 'WHISPER_BASE_Q8_0', 'too big for a phone')
  t.is(phone.modelOf('asr', 'PARAKEET_TDT_0_6B_V3_Q8_0'), 'WHISPER_BASE_Q8_0', 'no Parakeet')
  t.is(phone.modelOf('llm', 'QWEN3_4B_INST_Q4_K_M'), 'QWEN3_4B_INST_Q4_K_M')
  t.is(
    phone.modelOf('llm', 'QWEN3_8B_INST_Q4_K_M'),
    'QWEN3_1_7B_INST_Q4',
    'the desktop’s 8B is not'
  )
  t.is(phone.modelOf('llm', undefined), 'QWEN3_1_7B_INST_Q4')
  t.is(phone.modelOf('embed', 'X'), 'EMBEDDINGGEMMA_300M_Q4_0')
  t.is(phone.modelOf('nmt', 'BERGAMOT_EN_PT'), null, 'a kind a phone has no list of')
})

test('should run a phone’s LLM with a 4,096-token context at most', (t) => {
  t.is(phone.CTX, 4096)
  t.is(phone.ctxOf(8192), 4096, 'the desktop’s context is cut down')
  t.is(phone.ctxOf(4096), 4096)
  t.is(phone.ctxOf(3072), 3072, 'a smaller one is kept')
  t.is(phone.ctxOf(2048), 2048)
  t.is(phone.ctxOf(1024), 4096, 'too small: the phone’s own')
  t.is(phone.ctxOf(3000.5), 4096, 'not a whole number')
  t.is(phone.ctxOf('8192'), 4096)
  t.is(phone.ctxOf(undefined), 4096)
})

test('should tell the model jobs from the others', (t) => {
  for (const type of [
    'minutes',
    'detect',
    'prepare',
    'missed',
    'follow-up',
    'week-summary',
    'ask',
    'index',
    'read-image',
    'photo-edit'
  ]) {
    t.ok(phone.isLlmJob({ t: type }), type)
  }
  t.ok(phone.isLlmJob({ t: 'chapters' }), 'chapters written')
  t.ok(phone.isLlmJob({ t: 'chapters', mode: 'redo' }))
  t.absent(phone.isLlmJob({ t: 'chapters', mode: 'cached' }), 'the ones kept need no model')
  t.ok(phone.isLlmJob({ t: 'load', kind: 'llm' }))
  t.ok(phone.isLlmJob({ t: 'load', kind: 'embed' }))
  t.ok(phone.isLlmJob({ t: 'delete', kind: 'llm' }))
  t.ok(phone.isLlmJob({ t: 'load', kind: 'ocr' }), 'the picture reader takes memory too')
  t.absent(phone.isLlmJob({ t: 'load', kind: 'asr' }), 'Whisper is no LLM')
  t.absent(phone.isLlmJob({ t: 'unload', kind: 'llm' }), 'letting one go is never refused')
  for (const type of ['transcribe', 'translate', 'my-minutes', 'status', 'config', 'cancel']) {
    t.absent(phone.isLlmJob({ t: type }), type)
  }
  t.absent(phone.isLlmJob(null))
  t.absent(phone.isLlmJob('minutes'))
})

test('should refuse on a phone what a computer does, and say so', (t) => {
  const refused = {
    message: 'A phone doesn’t do this: a computer in the room does',
    cancelled: false
  }
  t.is(phone.REFUSED, refused.message)
  for (const type of [
    'catchup',
    'catchup-prime',
    'catchup-drop',
    'live',
    'checkin-draft',
    'board',
    'similar',
    'related',
    'nope'
  ]) {
    t.alike(phone.refusal({ t: type }), refused, type)
  }
  t.alike(phone.refusal({ t: 'detect', kind: 'follow' }), refused, 'the agenda follows a live call')
  t.alike(phone.refusal({ t: 'detect' }), refused)
  t.is(phone.refusal({ t: 'detect', kind: 'findings' }), null)
  t.is(phone.refusal({ t: 'detect', kind: 'questions' }), null)
  t.alike(phone.refusal(null), refused)
  t.alike(phone.refusal('status'), refused, 'a frame of no shape')
  t.alike(phone.refusal({ t: 5 }), refused)
  for (const type of phone.JOBS) {
    const msg = type === 'detect' ? { t: type, kind: 'findings' } : { t: type }
    t.is(phone.refusal(msg), null, type + ' with no call on')
  }
  t.alike([...phone.DETECT_KINDS], ['findings', 'questions'])
})

test('should hold every model job on a phone while a call is on', (t) => {
  const waits = { message: 'Not during a call on this phone', cancelled: true }
  t.is(phone.IN_CALL, waits.message)
  const inCall = { inCall: true }
  for (const msg of [
    { t: 'minutes' },
    { t: 'detect', kind: 'findings' },
    { t: 'detect', kind: 'questions' },
    { t: 'prepare' },
    { t: 'missed' },
    { t: 'follow-up' },
    { t: 'week-summary' },
    { t: 'ask' },
    { t: 'index' },
    { t: 'chapters' },
    { t: 'load', kind: 'llm' },
    { t: 'load', kind: 'embed' },
    { t: 'delete', kind: 'llm' },
    { t: 'speak' },
    { t: 'speech-load' },
    { t: 'read-image' },
    { t: 'load', kind: 'ocr' },
    { t: 'delete', kind: 'ocr' },
    { t: 'photo-edit' }
  ]) {
    t.alike(phone.refusal(msg, inCall), waits, msg.t + ' ' + (msg.kind || ''))
  }
  for (const msg of [
    { t: 'chapters', mode: 'cached' },
    { t: 'my-minutes' },
    { t: 'transcribe' },
    { t: 'translate' },
    { t: 'translate-message' },
    { t: 'status' },
    { t: 'config' },
    { t: 'cancel' },
    { t: 'cancel-load', kind: 'llm' },
    { t: 'unload', kind: 'llm' },
    { t: 'load', kind: 'asr' },
    { t: 'in-call', on: false },
    { t: 'nmt-status' },
    { t: 'nmt-load' },
    { t: 'nmt-delete' },
    { t: 'speech-status' },
    { t: 'speech-delete' },
    { t: 'photo-fit' },
    { t: 'photo-delete' },
    { t: 'unload', kind: 'image' }
  ]) {
    t.is(phone.refusal(msg, inCall), null, msg.t + ' goes on in a call')
  }
  t.alike(
    phone.refusal({ t: 'catchup' }, inCall).cancelled,
    false,
    'what a phone never does is refused as such, call or not'
  )
})

test('should take the photo edit frames the phone sends, and hold the edit in a call', (t) => {
  const fit = { t: 'photo-fit', id: 'photo-fit:1' }
  const edit = { t: 'photo-edit', id: 'photo:2', photo: 'UklGRg==', instruction: 'add a hat' }
  const cancel = { t: 'cancel', id: 'photo:2' }
  const remove = { t: 'photo-delete', id: 'photo-delete:3' }
  for (const msg of [fit, edit, cancel, remove]) {
    t.is(phone.refusal(msg), null, msg.t)
  }
  t.ok(phone.isLlmJob(edit), 'a model job, which a call that starts cancels')
  t.alike(phone.refusal(edit, { inCall: true }), { message: phone.IN_CALL, cancelled: true })
  for (const msg of [fit, cancel, remove]) {
    t.is(phone.refusal(msg, { inCall: true }), null, msg.t + ' goes on in a call')
  }
})

test('should list the photo model among the kinds a call stops on a phone', (t) => {
  t.alike(phone.CALL_STOPS, ['llm', 'embed', 'ocr', 'image'])
})

test('should list only the models a phone takes as on it', (t) => {
  t.alike(phone.downloadedOn('asr', ['WHISPER_BASE_Q8_0', 'PARAKEET_TDT_0_6B_V3_Q8_0']), [
    'WHISPER_BASE_Q8_0'
  ])
  t.alike(phone.downloadedOn('llm', ['QWEN3_8B_INST_Q4_K_M', 'LLAMA_3_2_1B_INST_Q4_0']), [
    'LLAMA_3_2_1B_INST_Q4_0'
  ])
  t.alike(phone.downloadedOn('nmt', ['BERGAMOT_EN_PT']), [], 'no list: nothing')
  t.alike(phone.downloadedOn('asr', null), [])
})
