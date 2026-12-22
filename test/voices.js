const test = require('brittle')
const b4a = require('b4a')
const { linesOf } = require('../workers/lib/voices')
const { heardOnce, voiceOf } = require('../workers/lib/rules-calls')

test('should number the voices a recording holds by who spoke first, at their moments in the call', (t) => {
  const pieces = [
    { text: 'Shall we start?', startMs: 1200.4, endMs: 2500, speakerId: 3 },
    { text: '[MUSIC]', startMs: 2600, endMs: 2700, speakerId: 0 },
    { text: 'Yes.', startMs: 2600, endMs: 3000, speakerId: 0 },
    { text: 'No speaker', startMs: 3100, endMs: 3200 },
    { text: 'Me again', startMs: 3300, endMs: 4000, speakerId: 3 }
  ]
  t.alike(linesOf(pieces, 60000), [
    { voice: 1, startMs: 61200, endMs: 62500, text: 'Shall we start?' },
    { voice: 2, startMs: 62600, endMs: 63000, text: 'Yes.' },
    { voice: 1, startMs: 63300, endMs: 64000, text: 'Me again' }
  ])
  t.alike(linesOf([], 0), [], 'nothing heard')
  t.exception(() => linesOf(null, 0), /shape/, 'an answer of another shape is no empty call')
})

test('should keep at most eight voices and cut a long turn into lines the room keeps', (t) => {
  const many = Array.from({ length: 10 }, (_, i) => ({
    text: 'hi',
    startMs: i * 1000,
    endMs: i * 1000 + 500,
    speakerId: i
  }))
  t.is(new Set(linesOf(many, 0).map((line) => line.voice)).size, 8)
  const long = 'word '.repeat(900).trim()
  const lines = linesOf([{ text: long, startMs: 0, endMs: 90000, speakerId: 0 }], 0)
  t.is(lines.length, 3)
  t.ok(lines.every((line) => line.text.length <= 2000 && line.voice === 1))
  t.is(lines.map((line) => line.text).join(' '), long, 'nothing lost')
  t.ok(lines[1].startMs > lines[0].startMs && lines[2].endMs <= 90000, 'in order, inside the turn')
})

test("should hide only the plain lines a person's own voices cover, in that call", (t) => {
  const [a, b] = [b4a.alloc(32, 1), b4a.alloc(32, 2)]
  const one = '001700000000000-0a1b2c3d'
  const two = '001700000099999-ffffffff'
  const line = (key, callId, startMs, endMs, text, voice = 0) => ({
    key,
    callId,
    startMs,
    endMs,
    text,
    voice
  })
  const kept = heardOnce([
    line(a, one, 0, 5000, 'voice, long', 1),
    line(a, one, 100, 200, 'voice, short', 2),
    line(a, one, 3000, 3500, 'plain under the long voice'),
    line(a, one, 5000, 6000, 'plain right after it'),
    line(a, one, 9000, 9000, 'plain, no length'),
    line(b, one, 3000, 3500, 'someone else'),
    line(a, two, 3000, 3500, 'another call')
  ]).map((segment) => segment.text)
  t.alike(kept, [
    'voice, long',
    'voice, short',
    'plain right after it',
    'plain, no length',
    'someone else',
    'another call'
  ])
  const plain = [line(a, one, 0, 1, 'x')]
  t.is(heardOnce(plain), plain, 'no voices, the same list')
})

test('should find a plain line before, between or under several voices', (t) => {
  const key = b4a.alloc(32, 1)
  const callId = '001700000000000-0a1b2c3d'
  const line = (startMs, endMs, text, voice = 0) => ({ key, callId, startMs, endMs, text, voice })
  const kept = heardOnce([
    line(1000, 2000, 'one', 1),
    line(3000, 4000, 'two', 2),
    line(5000, 6000, 'three', 1),
    line(0, 500, 'before them'),
    line(2500, 2800, 'between'),
    line(3500, 3600, 'under two'),
    line(4500, 4800, 'between again')
  ]).map((segment) => segment.text)
  t.alike(kept, ['one', 'two', 'three', 'before them', 'between', 'between again'])
})

test('should take a voice name only on one line, 1 to 24 characters', (t) => {
  t.alike(voiceOf({ voice: 2 }), { voice: 2, name: null })
  t.alike(voiceOf({ voice: 2, name: 'Rui' }), { voice: 2, name: 'Rui' })
  t.exception(() => voiceOf({ voice: 2, name: 7 }), /one line/)
  t.exception(() => voiceOf({ voice: 2, name: ' Rui' }), /one line/)
  t.exception(() => voiceOf({ voice: 2, name: '' }), /1 to 24/)
  t.exception(() => voiceOf({ voice: 2, name: 'a'.repeat(25) }), /1 to 24/)
})
