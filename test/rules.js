const test = require('brittle')
const b4a = require('b4a')
const {
  MAX_TEXT,
  MAX_NAME,
  MAX_STATUS,
  isValidInvite,
  isValidText,
  isValidName,
  nickProblem,
  isValidLook,
  isValidStatus,
  privacyOf,
  audioFrame,
  videoFrame,
  isClipId,
  clipChunk,
  clipKindOf,
  clipMetaOf,
  isVoiceEnd,
  voiceFits,
  isVoicePiece,
  MAX_VOICE_BYTES,
  isCallId,
  segmentOf,
  talkOf,
  MAX_TALK_INTERVALS,
  checkinOf,
  isCheckinText,
  MAX_CHECKIN,
  MAX_CHECKIN_LINES,
  minutesOf,
  canvasOpsOf,
  canvasLiveOf,
  ELEMENT_FIELDS,
  noteBlockOf,
  noteOpsOf,
  noteDraftOf,
  noteBetween,
  noteSpread,
  REACTION_EMOJI,
  isReactionEmoji,
  isCallControl,
  isDate,
  isTime,
  isZoneName,
  isMeetingId,
  isAnswer,
  agendaOf,
  meetingOf,
  occurrenceChangeOf,
  meetingRefOf,
  callAgendaOf,
  rangeOf,
  byPlace
} = require('../workers/lib/rules')

test('should accept an invite written in z32', (t) => {
  t.ok(isValidInvite('yry7nouawacxo5f7atne'))
})

test('should not accept any other invite', (t) => {
  t.absent(isValidInvite(''), 'empty')
  t.absent(isValidInvite('not-z32!'), 'characters outside z32')
  t.absent(isValidInvite('YRY7'), 'uppercase')
  t.absent(isValidInvite('y'.repeat(257)), 'too long')
  t.absent(isValidInvite(undefined), 'missing')
  t.absent(isValidInvite(42), 'not a string')
})

test('should accept a text of 1 to MAX_TEXT characters', (t) => {
  t.ok(isValidText('oi'))
  t.ok(isValidText('x'.repeat(MAX_TEXT)), 'exactly the limit')
})

test('should not accept an empty, blank, too long or non-string text', (t) => {
  t.absent(isValidText(''), 'empty')
  t.absent(isValidText('   '), 'only spaces')
  t.absent(isValidText('x'.repeat(MAX_TEXT + 1)), 'one over the limit')
  t.absent(isValidText(null), 'null')
  t.absent(isValidText({ text: 'oi' }), 'object')
})

test('should accept a room name of 1 to MAX_NAME characters', (t) => {
  t.ok(isValidName('Weekly sync'))
  t.ok(isValidName('x'.repeat(MAX_NAME)), 'exactly the limit')
})

test('should not accept an empty, blank, too long or non-string name', (t) => {
  t.absent(isValidName(''), 'empty')
  t.absent(isValidName('   '), 'only spaces')
  t.absent(isValidName('x'.repeat(MAX_NAME + 1)), 'one over the limit')
  t.absent(isValidName(undefined), 'missing')
})

test('should take nicknames of 3 to 24 characters', (t) => {
  t.is(nickProblem('lia'), null)
  t.is(nickProblem('  lia  '), null, 'spaces around do not count')
  t.is(nickProblem('x'.repeat(24)), null, 'exactly the limit')
  t.is(nickProblem('🦫🦫🦫'), null, 'characters, not bytes')
  t.is(nickProblem('li'), 'short')
  t.is(nickProblem('   '), 'short')
  t.is(nickProblem(undefined), 'short')
  t.is(nickProblem('x'.repeat(25)), 'long')
})

test('should take one of five looks and a short status', (t) => {
  t.ok(isValidLook(0))
  t.ok(isValidLook(4))
  t.absent(isValidLook(5), 'there are five')
  t.absent(isValidLook(-1))
  t.absent(isValidLook(1.5))
  t.absent(isValidLook('1'))
  t.ok(isValidStatus(''))
  t.ok(isValidStatus('x'.repeat(MAX_STATUS)))
  t.absent(isValidStatus('x'.repeat(MAX_STATUS + 1)))
  t.absent(isValidStatus(null))
})

test('should read the privacy switches as on unless they are false, and link previews as off', (t) => {
  t.alike(privacyOf(), {
    readReceipts: true,
    typing: true,
    online: true,
    linkPreviews: false,
    downloads: true
  })
  t.alike(privacyOf({ readReceipts: false, typing: undefined, online: 0, linkPreviews: false }), {
    readReceipts: false,
    typing: true,
    online: true,
    linkPreviews: false,
    downloads: true
  })
  t.is(privacyOf({ downloads: false }).downloads, false)
  t.is(privacyOf({ downloads: 0 }).downloads, true, 'only false turns it off')
  t.is(privacyOf({ linkPreviews: true }).linkPreviews, true)
  t.is(privacyOf({ linkPreviews: 1 }).linkPreviews, false, 'only true turns it on')
})

test('should take a live audio frame as base64 with whole-number seq and at', (t) => {
  const frame = audioFrame({ data: 'b3B1cw==', seq: 4, at: 4294967295 })
  t.is(frame.data.length, 4, 'decoded to bytes')
  t.is(frame.seq, 4)
  t.is(frame.at, 4294967295, 'the largest 32-bit clock value')
})

test('should refuse audio that is not small base64 or has odd numbers', (t) => {
  t.exception(() => audioFrame({ data: 42, seq: 0, at: 0 }), /base64 audio frame/)
  t.exception(() => audioFrame({ data: 'not base64!', seq: 0, at: 0 }), /base64 audio frame/)
  t.exception(() => audioFrame({ data: 'abc', seq: 0, at: 0 }), /base64 audio frame/)
  t.exception(() => audioFrame({ data: 'A'.repeat(1340), seq: 0, at: 0 }), /base64 audio frame/)
  t.exception(() => audioFrame({ data: 'b3B1cw==', seq: -1, at: 0 }), /whole numbers/)
  t.exception(() => audioFrame({ data: 'b3B1cw==', seq: 0, at: 1.5 }), /whole numbers/)
  t.exception(() => audioFrame({ data: 'b3B1cw==', seq: 2 ** 32, at: 0 }), /whole numbers/)
})

test('should read a video frame from base64, with whether it is a keyframe', (t) => {
  const frame = videoFrame({ data: 'dnA4', seq: 1, at: 2, key: true })
  t.is(b4a.toString(frame.data), 'vp8')
  t.is(frame.seq, 1)
  t.is(frame.at, 2)
  t.ok(frame.key)
  t.is(frame.track, 'camera', 'the camera, unless it says otherwise')
  t.is(videoFrame({ data: 'dnA4', seq: 1, at: 2, key: false, track: 'screen' }).track, 'screen')
  const big = videoFrame({ data: 'A'.repeat(1398104), seq: 0, at: 0, key: false })
  t.is(big.data.length, 1048578, 'about 1 MB is the most, a screen keyframe')
})

test('should refuse video that is not base64 of the right size or has odd fields', (t) => {
  const frame = (fields) => () => videoFrame({ data: 'dnA4', seq: 0, at: 0, key: false, ...fields })
  t.exception(frame({ data: 42 }), /base64 video frame/)
  t.exception(frame({ data: 'not base64!' }), /base64 video frame/)
  t.exception(frame({ data: 'abc' }), /base64 video frame/)
  t.exception(frame({ data: 'A'.repeat(1398108) }), /base64 video frame/)
  t.exception(frame({ seq: -1 }), /whole numbers/)
  t.exception(frame({ at: 1.5 }), /whole numbers/)
  t.exception(frame({ key: 'yes' }), /true or false/)
  t.exception(frame({ track: 'window' }), /camera or screen/)
})

test("should read a voice message's kind and what its end says", (t) => {
  t.is(clipKindOf({}), undefined, 'no kind: a video message')
  t.is(clipKindOf({ kind: 'voice' }), 'voice')
  t.exception(() => clipKindOf({ kind: 'gif' }), /kind must be voice/)
  t.is(clipMetaOf({}), null)
  t.is(clipMetaOf({ meta: null }), null)
  t.alike(clipMetaOf({ meta: { duration: 1200, waveform: [0, 100] } }), {
    duration: 1200,
    waveform: [0, 100]
  })
  t.exception(() => clipMetaOf({ meta: { duration: 1.5, waveform: [] } }), /duration/)
  t.ok(clipMetaOf({ meta: { duration: 5 * 60 * 1000 + 2000, waveform: [] } }))
  t.exception(
    () => clipMetaOf({ meta: { duration: 5 * 60 * 1000 + 2001, waveform: [] } }),
    /Voice messages are up to 5 minutes/
  )
  t.exception(() => clipMetaOf({ meta: { duration: 10 } }), /waveform/)
  t.exception(() => clipMetaOf({ meta: { duration: 10, waveform: [101] } }), /waveform/)
  t.exception(
    () => clipMetaOf({ meta: { duration: 10, waveform: new Array(65).fill(1) } }),
    /waveform/
  )
})

test('should hold a voice message to 5 minutes and to what its pieces may weigh (1.0.12)', (t) => {
  t.ok(isVoiceEnd({}), 'an end that says no length')
  t.ok(isVoiceEnd({ duration: 300000, waveform: [1, 2] }))
  t.absent(isVoiceEnd({ duration: 8 * 60 * 1000, waveform: [] }), 'eight minutes')
  t.absent(isVoiceEnd({ duration: -1, waveform: [] }))
  t.absent(isVoiceEnd({ duration: 1000 }), 'a length with no waveform')
  t.absent(isVoiceEnd({ waveform: [] }))
  t.absent(isVoiceEnd({ duration: 1000, waveform: [200] }))

  t.ok(voiceFits(2e6, 300000), '5 minutes of speech')
  t.ok(voiceFits(MAX_VOICE_BYTES), 'unsaid length: the most')
  t.absent(voiceFits(MAX_VOICE_BYTES + 1))
  t.ok(voiceFits(64000 + 32000, 1000), 'a second, with room for its start')
  t.absent(voiceFits(2e6, 10000), '2 MB for 10 seconds is no voice message')

  t.ok(isVoicePiece({ blockLength: 1, byteLength: 6000 }))
  t.ok(isVoicePiece({ blockLength: 4, byteLength: 256 * 1024 }))
  t.absent(isVoicePiece({ blockLength: 400, byteLength: 6000 }), 'blocks its bytes don’t need')
})

test('should take a piece of video for a clip, as base64', (t) => {
  const clipId = '001700000000000-0a1b2c3d'
  t.ok(isClipId(clipId))
  t.absent(isClipId('1700-0a1b2c3d'))
  t.absent(isClipId(42))
  const chunk = clipChunk({ clipId, data: 'd2VibQ==' })
  t.is(chunk.clipId, clipId)
  t.is(chunk.data.toString(), 'webm', 'decoded to bytes')
  t.exception(() => clipChunk({ clipId: 'x', data: 'd2VibQ==' }), /video message id/)
  t.exception(() => clipChunk({ clipId, data: 42 }), /base64 piece of video/)
  t.exception(() => clipChunk({ clipId, data: '' }), /base64 piece of video/)
  t.exception(() => clipChunk({ clipId, data: 'abc' }), /base64 piece of video/)
  t.exception(() => clipChunk({ clipId, data: 'not base64!!' }), /base64 piece of video/)
  t.exception(() => clipChunk({ clipId, data: 'A'.repeat(1500004) }), /base64 piece of video/)
})

test('should take a call id with the shape of a message id', (t) => {
  t.ok(isCallId('001700000000000-0a1b2c3d'))
  t.absent(isCallId('1700-0a1b2c3d'))
  t.absent(isCallId(null))
})

test('should take an utterance of a call, and refuse a broken one', (t) => {
  const callId = '001700000000000-0a1b2c3d'
  t.alike(segmentOf({ callId, startMs: 0, endMs: 1200, text: 'Hi', lang: 'en' }), {
    callId,
    startMs: 0,
    endMs: 1200,
    text: 'Hi',
    lang: 'en'
  })
  t.is(segmentOf({ callId, startMs: 5, endMs: 5, text: '' }).lang, '', 'no language: ""')
  const bad = (fields) => () => segmentOf({ callId, startMs: 0, endMs: 1, text: '', ...fields })
  t.exception(bad({ callId: 'x' }), /call id/)
  t.exception(bad({ startMs: -1 }), /times in the call/)
  t.exception(bad({ endMs: 1.5 }), /times in the call/)
  t.exception(bad({ startMs: 10, endMs: 5 }), /times in the call/)
  t.exception(bad({ endMs: 6 * 60 * 60 * 1000 + 1 }), /times in the call/)
  t.exception(bad({ text: 42 }), /text must be up to 2000/)
  t.exception(bad({ text: 'x'.repeat(2001) }), /text must be up to 2000/)
  t.exception(bad({ lang: 7 }), /lang must be up to 8/)
  t.exception(bad({ lang: 'portuguese' }), /lang must be up to 8/)
})

test('should take a batch of when someone was heard, and refuse a broken one', (t) => {
  const callId = '001700000000000-0a1b2c3d'
  t.alike(
    talkOf({
      callId,
      intervals: [
        [0, 1200],
        [1200, 3000]
      ]
    }),
    {
      callId,
      intervals: [
        [0, 1200],
        [1200, 3000]
      ]
    }
  )
  const bad = (fields) => () => talkOf({ callId, intervals: [[0, 1]], ...fields })
  t.exception(bad({ callId: 'x' }), /call id/)
  t.exception(bad({ intervals: 'x' }), /1 to 64/)
  t.exception(bad({ intervals: [] }), /1 to 64/)
  t.exception(
    bad({
      intervals: Array.from({ length: MAX_TALK_INTERVALS + 1 }, (_, i) => [i * 2, i * 2 + 1])
    }),
    /1 to 64/
  )
  t.exception(bad({ intervals: [5] }), /\[start, end\]/)
  t.exception(bad({ intervals: [[1, 2, 3]] }), /\[start, end\]/)
  t.exception(bad({ intervals: [[-1, 2]] }), /in order/)
  t.exception(bad({ intervals: [[1.5, 2]] }), /in order/)
  t.exception(bad({ intervals: [[2, 2]] }), /in order/, 'a moment lasts')
  t.exception(bad({ intervals: [[0, 6 * 60 * 60 * 1000 + 1]] }), /in order/)
  t.exception(
    bad({
      intervals: [
        [5, 9],
        [1, 3]
      ]
    }),
    /in order/,
    'in order'
  )
  t.exception(
    bad({
      intervals: [
        [0, 5],
        [4, 9]
      ]
    }),
    /in order/,
    'none overlapping'
  )
  const full = Array.from({ length: MAX_TALK_INTERVALS }, (_, i) => [i * 2, i * 2 + 1])
  t.is(talkOf({ callId, intervals: full }).intervals.length, MAX_TALK_INTERVALS, 'a full batch')
})

test('should take the minutes of a call as an object of a few KB', (t) => {
  const callId = '001700000000000-0a1b2c3d'
  const minutes = { title: 'Standup', actionItems: [] }
  t.alike(minutesOf({ callId, minutes, model: 'QWEN3_1_7B_INST_Q4' }), {
    callId,
    minutes,
    model: 'QWEN3_1_7B_INST_Q4'
  })
  t.is(minutesOf({ callId, minutes }).model, '', 'no model: ""')
  const bad = (fields) => () => minutesOf({ callId, minutes, ...fields })
  t.exception(bad({ callId: 'x' }), /call id/)
  t.exception(bad({ minutes: null }), /must be an object/)
  t.exception(bad({ minutes: [] }), /must be an object/)
  t.exception(bad({ minutes: 'text' }), /must be an object/)
  t.exception(bad({ minutes: { summary: 'x'.repeat(33000) } }), /up to 32768 characters/)
  t.exception(bad({ model: 7 }), /model must be up to 64/)
  t.exception(bad({ model: 'm'.repeat(65) }), /model must be up to 64/)
})

test('should take the elements of a canvas, and refuse what is not one', (t) => {
  const element = { id: 'svc_1', data: { type: 'rect' }, at: 5 }
  t.alike(canvasOpsOf([element]), [{ ...element, deleted: false }], 'not removed by default')
  t.alike(canvasOpsOf([{ ...element, deleted: true }])[0].deleted, true)
  t.exception(() => canvasOpsOf('svc'), /1 to 200 elements/)
  t.exception(() => canvasOpsOf([]), /1 to 200 elements/)
  t.exception(() => canvasOpsOf(new Array(201).fill(element)), /1 to 200 elements/)
  t.exception(() => canvasOpsOf([undefined]), /element id/)
  t.exception(() => canvasOpsOf([{ ...element, id: 'no spaces' }]), /element id/)
  t.exception(() => canvasOpsOf([{ ...element, data: null }]), /an object/)
  t.exception(() => canvasOpsOf([{ ...element, data: [] }]), /an object/)
  t.exception(() => canvasOpsOf([{ ...element, data: 'x' }]), /an object/)
  t.exception(() => canvasOpsOf([{ ...element, data: { text: 'x'.repeat(17000) } }]), /16384/)
  t.exception(() => canvasOpsOf([{ ...element, at: -1 }]), /a time/)
  t.exception(() => canvasOpsOf([{ ...element, at: 1.5 }]), /a time/)
  t.exception(() => canvasOpsOf([{ ...element, deleted: 'yes' }]), /true or false/)
})

test('should keep only the fields the canvas knows on an element (14.26)', (t) => {
  const data = { type: 'card', x: 1, y: 2, w: 268, h: 64, owner: 'k', labels: ['bug'], text: 'A' }
  const [kept] = canvasOpsOf([{ id: 'c1', data, at: 5 }])
  t.is(kept.data, data, 'an element with known fields only comes through as it is')
  const odd = JSON.parse(
    '{"type":"rect","x":3,"payload":"' + 'x'.repeat(9000) + '","__proto__":{"a":1}}'
  )
  const [clean] = canvasOpsOf([{ id: 'r1', data: odd, at: 5 }])
  t.alike(Object.keys(clean.data), ['type', 'x'], 'only the known fields')
  t.is(Object.getPrototypeOf(clean.data), Object.prototype, 'nothing set as its prototype')
  t.is(clean.data.a, undefined, 'nor read through one')
  t.ok(Object.prototype.hasOwnProperty.call(odd, 'payload'), 'what came is left as it came')
  for (const field of ['countdown', 'revealed', 'checklist', 'goal', 'column', 'emoji', 'n']) {
    t.ok(ELEMENT_FIELDS.has(field), field)
  }
  const live = canvasLiveOf({
    boardId: '001700000000000-0a1b2c3d',
    ops: [{ id: 'r1', data: odd, at: 5 }]
  })
  t.alike(live.ops[0].data, { type: 'rect', x: 3 }, 'a live message keeps the known fields too')
})

test('should take ink on a shared screen: a laser, a line or a clear, anywhere in the call', (t) => {
  const screen = 'ab'.repeat(32)
  t.alike(canvasLiveOf({ ink: { screen, kind: 'laser', point: [0.5, 1] } }), {
    ink: { screen, kind: 'laser', point: [0.5, 1] }
  })
  t.alike(canvasLiveOf({ ink: { screen, kind: 'clear', point: [2, 2] } }), {
    ink: { screen, kind: 'clear' }
  })
  t.alike(canvasLiveOf({ ink: { screen, kind: 'line', id: 'l1', points: [[0, 0]] } }).ink, {
    screen,
    kind: 'line',
    id: 'l1',
    points: [[0, 0]],
    end: false,
    pinned: false
  })
  const line = { screen, kind: 'line', id: 'l1', points: [], end: true, pinned: true }
  t.alike(canvasLiveOf({ boardId: 'not a call', ink: line }), { ink: line }, 'no board')
  t.exception(() => canvasLiveOf({ ink: null }), /identity key/)
  t.exception(
    () => canvasLiveOf({ ink: { screen: 'AB'.repeat(32), kind: 'clear' } }),
    /identity key/
  )
  t.exception(() => canvasLiveOf({ ink: { screen, kind: 'pen' } }), /laser, line or clear/)
  for (const point of [[0.5], [1.1, 0], [0, -0.1], [NaN, 0], 'x', null]) {
    t.exception(() => canvasLiveOf({ ink: { screen, kind: 'laser', point } }), /from 0 to 1/)
  }
  t.exception(() => canvasLiveOf({ ink: { ...line, id: 'a b' } }), /line id/)
  t.exception(() => canvasLiveOf({ ink: { ...line, points: 'x' } }), /up to 64 points/)
  const many = new Array(65).fill([0, 0])
  t.exception(() => canvasLiveOf({ ink: { ...line, points: many } }), /up to 64 points/)
  t.exception(() => canvasLiveOf({ ink: { ...line, end: 1 } }), /true or false/)
  t.exception(() => canvasLiveOf({ ink: { ...line, pinned: 'yes' } }), /true or false/)
})

test('should take live canvas messages: edits or a cursor, on a call board', (t) => {
  const boardId = '001700000000000-0a1b2c3d'
  const op = { id: 'a', data: {}, at: 1, deleted: false }
  t.alike(canvasLiveOf({ boardId, ops: [op] }), { boardId, ops: [op] })
  t.alike(canvasLiveOf({ boardId, cursor: { x: 1, y: -2 } }), {
    boardId,
    cursor: { x: 1, y: -2, sel: [] }
  })
  t.alike(canvasLiveOf({ boardId, cursor: { x: 0, y: 0, sel: ['a'] } }).cursor.sel, ['a'])
  t.alike(canvasLiveOf({ boardId, cursor: null }), { boardId, cursor: null }, 'left the board')
  t.exception(() => canvasLiveOf(), /call id/)
  t.exception(() => canvasLiveOf({ boardId: 'x', cursor: null }), /call id/)
  t.exception(() => canvasLiveOf({ boardId }), /ops, a cursor or a note/)
  t.exception(() => canvasLiveOf({ boardId, cursor: {} }), /x and y/)
  t.exception(() => canvasLiveOf({ boardId, cursor: false }), /x and y/)
  t.exception(() => canvasLiveOf({ boardId, cursor: { x: Infinity, y: 0 } }), /x and y/)
  t.exception(() => canvasLiveOf({ boardId, cursor: { x: 0, y: 0, sel: 'a' } }), /element ids/)
  t.exception(() => canvasLiveOf({ boardId, cursor: { x: 0, y: 0, sel: [1] } }), /element ids/)
  const many = new Array(101).fill('a')
  t.exception(() => canvasLiveOf({ boardId, cursor: { x: 0, y: 0, sel: many } }), /element ids/)
  const lead = { x: -10, y: 20, w: 800, h: 450 }
  t.alike(canvasLiveOf({ boardId, cursor: { x: 1, y: 2, laser: true, lead } }).cursor, {
    x: 1,
    y: 2,
    sel: [],
    laser: true,
    lead
  })
  t.alike(
    canvasLiveOf({ boardId, cursor: { x: 1, y: 2, laser: false, lead: null } }).cursor,
    { x: 1, y: 2, sel: [] },
    'no laser, nobody to follow: a plain cursor'
  )
  t.exception(() => canvasLiveOf({ boardId, cursor: { x: 0, y: 0, laser: 'yes' } }), /laser/)
  for (const bad of [{ ...lead, w: 0 }, { ...lead, h: -1 }, { ...lead, x: 1e8 }, 'x', {}, false]) {
    t.exception(() => canvasLiveOf({ boardId, cursor: { x: 0, y: 0, lead: bad } }), /lead/)
  }
})

test('should take live notes messages: where someone types, or that they left', (t) => {
  const boardId = '001700000000000-0a1b2c3d'
  t.alike(canvasLiveOf({ boardId, note: { id: 'b1', text: 'hi' } }), {
    boardId,
    note: { id: 'b1', text: 'hi' }
  })
  t.alike(canvasLiveOf({ boardId, note: null }), { boardId, note: null }, 'left the block')
  t.alike(noteDraftOf(null), null)
  t.exception(() => noteDraftOf(undefined), /block id/)
  t.exception(() => noteDraftOf({ id: 'no spaces', text: '' }), /block id/)
  t.exception(() => noteDraftOf({ id: 'a', text: 5 }), /one line/)
  t.exception(() => noteDraftOf({ id: 'a', text: 'a\nb' }), /one line/)
  t.exception(() => noteDraftOf({ id: 'a', text: 'x'.repeat(501) }), /500/)
})

test('should take the blocks of the call’s shared notes, and refuse what is not one', (t) => {
  const block = { id: 'b1', kind: 'check', text: 'Send it', pos: 'i' }
  t.alike(noteBlockOf(block), {
    id: 'b1',
    kind: 'check',
    text: 'Send it',
    done: false,
    owner: '',
    task: '',
    pos: 'i',
    deleted: false,
    base: 0
  })
  const owner = 'ab'.repeat(32)
  const task = '001700000000000-0a1b2c3d.0a1b2c3d'
  t.is(noteBlockOf({ ...block, done: true, owner, task, base: 7 }).owner, owner)
  t.exception(() => noteBlockOf(null), /an object/)
  t.exception(() => noteBlockOf({ ...block, id: 'a b' }), /block id/)
  t.exception(() => noteBlockOf({ ...block, kind: 'video' }), /kind must be one of/)
  t.exception(() => noteBlockOf({ ...block, text: 1 }), /one line/)
  t.exception(() => noteBlockOf({ ...block, text: 'a\nb' }), /one line/)
  t.exception(() => noteBlockOf({ ...block, text: 'x'.repeat(501) }), /500/)
  t.exception(() => noteBlockOf({ ...block, done: 'yes' }), /true or false/)
  t.exception(() => noteBlockOf({ ...block, deleted: 1 }), /true or false/)
  t.exception(() => noteBlockOf({ ...block, kind: 'text', done: true }), /only a checkbox/)
  t.exception(() => noteBlockOf({ ...block, owner: 'ana' }), /identity key/)
  t.exception(() => noteBlockOf({ ...block, owner: 7 }), /identity key/)
  t.exception(() => noteBlockOf({ ...block, task: 'x' }), /task of the call/)
  t.exception(() => noteBlockOf({ ...block, task: 7 }), /task of the call/)
  t.exception(() => noteBlockOf({ ...block, pos: 'I' }), /a place/)
  t.exception(() => noteBlockOf({ ...block, pos: undefined }), /a place/)
  t.exception(() => noteBlockOf({ ...block, base: -1 }), /base/)
  t.exception(() => noteBlockOf({ ...block, base: 1.5 }), /base/)

  t.is(noteOpsOf([block]).length, 1)
  t.exception(() => noteOpsOf('x'), /1 to 50/)
  t.exception(() => noteOpsOf([]), /1 to 50/)
  t.exception(() => noteOpsOf(new Array(51).fill(block)), /1 to 50/)
  t.exception(() => noteOpsOf([block, block]), /once/)
})

test('should find a place between two others, and spread the places of a document', (t) => {
  t.is(noteBetween(null, null), '1')
  let last = null
  const run = []
  for (let i = 0; i < 300; i++) {
    last = noteBetween(last, null)
    run.push(last)
  }
  t.alike([...run].sort(), run, 'a long run at the end stays in order')
  t.ok(run.at(-1).length < 12, 'and short')
  t.is(noteBetween('a', 'c'), 'b')
  let hi = 'b'
  for (let i = 0; i < 20; i++) {
    const place = noteBetween('a', hi)
    t.ok(place > 'a' && place < hi, 'between: ' + place)
    hi = place
  }
  t.ok(noteBetween(null, 'a') < 'a', 'before the first')
  t.ok(noteBetween('a', 'a1') > 'a', 'a place that only differs in length')
  hi = 'b'
  let gone = null
  for (let i = 0; i < 200 && gone === null; i++) {
    const place = noteBetween('a', hi)
    if (place === null) gone = i
    else hi = place
  }
  t.ok(gone !== null, 'a gap that is used up says so')
  t.is(noteBetween('', '0'), null, 'nothing goes before the lowest place')
  const places = noteSpread(250)
  t.is(places.length, 250)
  t.alike([...places].sort(), places, 'in order')
  t.ok(
    places.every((place) => !place.endsWith('0')),
    'with room between them'
  )
})

test('should take the reactions and the owner controls a call has', (t) => {
  for (const emoji of REACTION_EMOJI) t.ok(isReactionEmoji(emoji), emoji)
  t.absent(isReactionEmoji('💩'))
  t.absent(isReactionEmoji(''))
  t.absent(isReactionEmoji(1))
  t.ok(isCallControl('mute'))
  t.ok(isCallControl('lower'))
  t.ok(isCallControl('remove'))
  t.absent(isCallControl('end'))
  t.absent(isCallControl(undefined))
})

const KEY = 'ab'.repeat(32)

function aMeeting(fields = {}) {
  return {
    title: 'Standup',
    date: '2026-10-19',
    time: '09:30',
    tz: 'America/Sao_Paulo',
    minutes: 15,
    repeat: { freq: 'weekdays' },
    ...fields
  }
}

test('should accept real dates from 1970 to 2199, and times of the day', (t) => {
  t.ok(isDate('2026-10-19'))
  t.ok(isDate('2028-02-29'), 'a leap day')
  t.absent(isDate('2026-02-29'), 'not in 2026')
  t.absent(isDate('2026-04-31'))
  t.absent(isDate('2026-13-01'))
  t.absent(isDate('1969-12-31'), 'too early')
  t.absent(isDate('2200-01-01'), 'too late')
  t.absent(isDate('2026-1-9'))
  t.absent(isDate(20261019))
  t.ok(isTime('00:00'))
  t.ok(isTime('23:59'))
  t.absent(isTime('24:00'))
  t.absent(isTime('9:30'))
  t.absent(isTime(930))
})

test('should take a time zone by the shape of its name alone', (t) => {
  t.ok(isZoneName('America/Sao_Paulo'))
  t.ok(isZoneName('America/Argentina/Buenos_Aires'))
  t.ok(isZoneName('Etc/GMT+3'))
  t.ok(isZoneName('UTC'))
  t.ok(isZoneName('Mars/Olympus_Mons'), 'a zone some runtime may know')
  t.absent(isZoneName('America/New_York\nX'), 'no line breaks')
  t.absent(isZoneName('America/New York'), 'no spaces')
  t.absent(isZoneName('A/b;c'), 'nothing that ends an .ics parameter')
  t.absent(isZoneName('A/' + 'b'.repeat(64)), 'too long')
  t.absent(isZoneName(null))
})

test("should know a meeting's id and an answer", (t) => {
  t.ok(isMeetingId('001760000000000-0a1b2c3d'))
  t.absent(isMeetingId('nope'))
  t.ok(isAnswer('yes'))
  t.ok(isAnswer('maybe'))
  t.ok(isAnswer('no'))
  t.absent(isAnswer('YES'))
  t.absent(isAnswer(undefined))
})

test('should read a meeting with its defaults, trimmed', (t) => {
  t.alike(meetingOf(aMeeting({ title: '  Standup  ' })), {
    title: 'Standup',
    description: '',
    date: '2026-10-19',
    time: '09:30',
    tz: 'America/Sao_Paulo',
    minutes: 15,
    repeat: { freq: 'weekdays', days: [], until: null },
    agenda: [],
    template: 'meeting',
    cancelled: false
  })
  const weekly = meetingOf(
    aMeeting({
      repeat: { freq: 'biweekly', days: [5, 1, 5], until: '2026-12-18' },
      agenda: [{ id: 'a1', title: ' News ', minutes: 5, owner: KEY, notes: ' read it ' }],
      template: 'standup',
      cancelled: true,
      description: ' Daily '
    })
  )
  t.alike(weekly.repeat, { freq: 'biweekly', days: [1, 5], until: '2026-12-18' }, 'days sorted')
  t.alike(weekly.agenda, [{ id: 'a1', title: 'News', minutes: 5, owner: KEY, notes: 'read it' }])
  t.is(weekly.template, 'standup')
  t.ok(weekly.cancelled)
  t.is(weekly.description, 'Daily')
  const once = meetingOf(aMeeting({ repeat: { freq: 'none', days: [1], until: '2026-12-01' } }))
  t.alike(once.repeat, { freq: 'none', days: [], until: null }, 'a single meeting repeats never')
  t.alike(meetingOf(aMeeting({ repeat: undefined })).repeat, {
    freq: 'none',
    days: [],
    until: null
  })
})

test('should refuse a meeting that breaks the rules', (t) => {
  const refuse = (fields, pattern, message) =>
    t.exception(() => meetingOf(aMeeting(fields)), pattern, message)
  refuse({ date: '2026-02-30' }, /date/)
  refuse({ time: '25:00' }, /time/)
  refuse({ tz: 'Not a zone' }, /tz/)
  refuse({ template: 'party' }, /template/)
  refuse({ cancelled: 'yes' }, /cancelled/)
  refuse({ title: '   ' }, /title must be 1 to 120/)
  refuse({ title: 'x'.repeat(121) }, /title/)
  refuse({ title: 7 }, /title must be text/)
  refuse({ description: 'x'.repeat(2001) }, /description/)
  refuse({ minutes: 4 }, /5 to 720/)
  refuse({ minutes: 721 }, /5 to 720/)
  refuse({ minutes: 15.5 }, /minutes/)
  refuse({ repeat: { freq: 'yearly' } }, /repeat/)
  refuse({ repeat: { freq: 'weekly', days: [7] } }, /days/)
  refuse({ repeat: { freq: 'weekly', days: 'mon' } }, /days/)
  refuse({ repeat: { freq: 'daily', until: '2026-10-18' } }, /until/, 'before the first date')
  refuse({ repeat: { freq: 'daily', until: 'soon' } }, /until/)
  refuse({ agenda: 'talk' }, /agenda/)
  refuse({ agenda: Array.from({ length: 31 }, (_, i) => ({ id: 'a' + i, title: 'x' })) }, /30/)
  refuse({ agenda: [{ title: 'no id' }] }, /needs an id/)
  refuse({ agenda: [{ id: 'a', title: '' }] }, /agenda item/)
  refuse({ agenda: [{ id: 'a', title: 'x', minutes: 241 }] }, /length/)
  refuse({ agenda: [{ id: 'a', title: 'x', owner: 'me' }] }, /owner/)
  refuse({ agenda: [{ id: 'a', title: 'x', notes: 'x'.repeat(501) }] }, /notes/)
  refuse(
    {
      agenda: [
        { id: 'a', title: 'x' },
        { id: 'a', title: 'y' }
      ]
    },
    /different ids/
  )
  refuse({ junk: 'x'.repeat(70000) }, /up to 65536 characters/, 'nothing that big')
  t.exception(() => meetingOf(null), /date/)
  t.exception(() => meetingOf(undefined), /date/)
})

test('should read a change to one occurrence, and only what it may change', (t) => {
  t.alike(occurrenceChangeOf({ cancelled: true, junk: 1 }), { cancelled: true })
  t.alike(
    occurrenceChangeOf({
      date: '2026-10-21',
      time: '10:00',
      minutes: 30,
      title: ' Retro ',
      description: '',
      agenda: [{ id: 'a', title: 'Wins' }]
    }),
    {
      date: '2026-10-21',
      time: '10:00',
      minutes: 30,
      title: 'Retro',
      description: '',
      agenda: [{ id: 'a', title: 'Wins', minutes: 0, owner: null, notes: '' }]
    }
  )
  t.exception(() => occurrenceChangeOf(null), /object/)
  t.exception(() => occurrenceChangeOf([]), /object/)
  t.exception(() => occurrenceChangeOf({}), /change something/)
  t.exception(() => occurrenceChangeOf({ cancelled: 1 }), /cancelled/)
  t.exception(() => occurrenceChangeOf({ date: 'tomorrow' }), /date/)
  t.exception(() => occurrenceChangeOf({ time: '7pm' }), /time/)
  t.exception(() => occurrenceChangeOf({ minutes: 0 }), /minutes/)
  t.exception(() => occurrenceChangeOf({ title: '' }), /title/)
  t.exception(() => occurrenceChangeOf({ agenda: {} }), /agenda/)
  t.exception(() => occurrenceChangeOf({ title: 'x', junk: 'x'.repeat(70000) }), /65536/)
})

test('should name an occurrence by its meeting and its date', (t) => {
  const ref = { meetingId: '001760000000000-0a1b2c3d', occurrence: '2026-10-19' }
  t.alike(meetingRefOf({ ...ref, junk: 1 }), ref)
  t.exception(() => meetingRefOf({ ...ref, meetingId: 'x' }), /meetingId/)
  t.exception(() => meetingRefOf({ ...ref, occurrence: '19/10' }), /occurrence/)
  t.exception(() => meetingRefOf(), /meetingId/)
})

test("should read a call's agenda as it goes", (t) => {
  const items = [
    { id: 'a', title: 'News', minutes: 5, done: true, spent: 360000 },
    { id: 'b', title: 'Blockers' }
  ]
  t.alike(callAgendaOf({ items, current: 1, since: 1760000000000 }), {
    items: [
      { id: 'a', title: 'News', minutes: 5, owner: null, notes: '', done: true, spent: 360000 },
      { id: 'b', title: 'Blockers', minutes: 0, owner: null, notes: '', done: false, spent: 0 }
    ],
    current: 1,
    since: 1760000000000
  })
  t.alike(callAgendaOf({ items: [] }), { items: [], current: -1, since: 0 }, 'not started')
  t.exception(() => callAgendaOf({ items, current: 2 }), /current/)
  t.exception(() => callAgendaOf({ items, current: -2 }), /current/)
  t.exception(() => callAgendaOf({ items, since: -1 }), /since/)
  t.exception(() => callAgendaOf({ items: [{ id: 'a', title: 'x', done: 1 }] }), /done/)
  t.exception(() => callAgendaOf({ items: [{ id: 'a', title: 'x', spent: -5 }] }), /spent/)
  t.exception(() => callAgendaOf({ items: 'all' }), /agenda/)
  t.exception(() => callAgendaOf(null), /agenda/)
  t.exception(() => callAgendaOf({ items: [], junk: 'x'.repeat(70000) }), /65536/)
  t.alike(agendaOf([]), [])
})

test('should take a span of up to 400 days', (t) => {
  t.alike(rangeOf({ from: 1, to: 2 }), { from: 1, to: 2 })
  t.exception(() => rangeOf({ from: 2, to: 1 }), /after/)
  t.exception(() => rangeOf({ from: '1', to: 2 }), /times/)
  t.exception(() => rangeOf({ from: 0, to: 401 * 86400000 }), /400 days/)
  t.exception(() => rangeOf(), /times/)
})

test('should take a daily check-in, tidy it, and refuse a broken one (11.5)', (t) => {
  const ref = { meetingId: '001700000000000-0a1b2c3d', occurrence: '2026-10-20' }
  t.alike(checkinOf({ ...ref, yesterday: 'Shipped  the\tfix', today: '  Review\r\n\r\n docs ' }), {
    ...ref,
    yesterday: 'Shipped the fix',
    today: 'Review\ndocs',
    blockers: ''
  })
  t.alike(checkinOf(ref), { ...ref, yesterday: '', today: '', blockers: '' }, 'an empty one clears')
  const bad = (fields) => () => checkinOf({ ...ref, ...fields })
  t.exception(() => checkinOf(), /meeting id/)
  t.exception(() => checkinOf({ meetingId: 'x', occurrence: '2026-10-20' }), /meeting id/)
  t.exception(() => checkinOf({ ...ref, occurrence: '2026-02-30' }), /YYYY-MM-DD/)
  t.exception(bad({ today: 5 }), /today must be text/)
  t.exception(bad({ blockers: 'a'.repeat(MAX_CHECKIN + 1) }), /up to 600 characters and 8 lines/)
  t.exception(
    bad({
      yesterday: Array(MAX_CHECKIN_LINES + 1)
        .fill('x')
        .join('\n')
    }),
    /8 lines/
  )
  t.exception(bad({ today: 'a\u0007b' }), /characters/, 'no control characters')
  t.is(bad({ today: 'a'.repeat(MAX_CHECKIN) })().today.length, MAX_CHECKIN, 'a full one')
  t.is(checkinOf({ ...ref, today: Array(MAX_CHECKIN_LINES).fill('x').join('\n') }).today.length, 15)

  t.ok(isCheckinText('') && isCheckinText('one\ntwo'))
  t.absent(isCheckinText(' padded'), 'what apply reads is already tidy')
  t.absent(isCheckinText('a\r\nb'))
  t.absent(isCheckinText(7))
})

test('should order the blocks of a call’s notes by place, and the same place by id', (t) => {
  const blocks = [
    { id: 'b2', pos: 'i' },
    { id: 'b9', pos: 'a' },
    { id: 'b1', pos: 'i' }
  ]
  t.alike(
    blocks.sort(byPlace).map((block) => block.id),
    ['b9', 'b1', 'b2']
  )
  t.is(byPlace({ id: 'a', pos: 'b' }, { id: 'a', pos: 'a' }), 1)
  t.is(byPlace({ id: 'b', pos: 'a' }, { id: 'a', pos: 'a' }), 1)
})
