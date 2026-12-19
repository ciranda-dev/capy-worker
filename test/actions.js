const test = require('brittle')
const b4a = require('b4a')
const {
  MAX_MENTIONS,
  CAPY,
  isMessageId,
  isSticker,
  isEmoji,
  isCapyEmoji,
  isReactionEmoji,
  mentionsOf,
  extrasOf,
  extrasIn,
  isMessageInfo,
  signedExtras,
  isReactionRecord,
  reactionsView,
  quoteOf
} = require('../workers/lib/actions')

const ID = '001760000000000-0a1b2c3d'
const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)

test('should tell message ids, stickers and emoji by their shape', (t) => {
  t.ok(isMessageId(ID))
  for (const id of [42, '', 'x', ID + 'x', '00176-0a1b2c3d', ID.toUpperCase().replace('-', '_')]) {
    t.absent(isMessageId(id), 'not an id: ' + id)
  }

  for (const sticker of ['hi', 'lets-go', 'coffee2']) t.ok(isSticker(sticker), sticker)
  for (const sticker of ['', "let's go", 'Hi', '-hi', 'hi-', 'a--b', 'x'.repeat(33), 7, null]) {
    t.absent(isSticker(sticker), 'not a sticker: ' + sticker)
  }

  for (const emoji of ['👍', '❤️', '🎉', '👍🏽', '🇧🇷', '1️⃣', '👨‍👩‍👧‍👦', '🏳️‍🌈', '☕']) {
    t.ok(isEmoji(emoji), emoji)
  }
  // What the full picker sends: every flag, every skin tone and the sequences the
  // joiners make. A subdivision flag carries its tags after the black flag
  for (const emoji of ['🇧🇷', '🇵🇹', '🏴󠁧󠁢󠁳󠁣󠁴󠁿', '🏳️‍⚧️', '👋🏿', '👍🏽', '🧑🏽‍💻', '👩🏾‍❤️‍💋‍👨🏿']) {
    t.ok(isEmoji(emoji), 'emoji: ' + emoji)
  }
  for (const emoji of ['👨‍👩‍👧‍👦', '👩‍🚀', '🧑‍🦰', '🐻‍❄️', '❤️‍🔥', '😮‍💨', '🫩', '🪉']) {
    t.ok(isEmoji(emoji), 'a sequence: ' + emoji)
  }
  for (const emoji of ['0️⃣', '#️⃣', '*️⃣', '↔️', '⤴️', '©️', '™️', '☺️']) {
    t.ok(isEmoji(emoji), 'a symbol or keycap: ' + emoji)
  }
  const notEmoji = [
    '',
    'a',
    'ok',
    '1',
    '#',
    '👍 ',
    ' 👍',
    '👍\n',
    '👍a',
    '<b>',
    7,
    null,
    '👍'.repeat(17)
  ]
  for (const emoji of notEmoji) t.absent(isEmoji(emoji), 'not one emoji: ' + JSON.stringify(emoji))
})

test('should read mentions as names in the text, in order and apart', (t) => {
  const text = '@lia and @victor, look'
  const mentions = [
    { key: KEY_A, start: 0, end: 4 },
    { key: KEY_B, start: 9, end: 16 }
  ]
  t.alike(mentionsOf(mentions, text), mentions)
  t.alike(mentionsOf([{ key: KEY_A, start: 0, end: 4, extra: 1 }], text), [mentions[0]], 'as read')
  t.alike(mentionsOf(mentions), mentions, 'by shape alone, without the text')

  const wrong = [
    [[], /1 to 20/],
    ['@lia', /1 to 20/],
    [Array.from({ length: MAX_MENTIONS + 1 }, () => mentions[0]), /1 to 20/],
    [[null], /needs a key/],
    [[{ key: 'me', start: 0, end: 4 }], /needs a key/],
    [[{ key: KEY_A.toUpperCase(), start: 0, end: 4 }], /needs a key/],
    [[{ key: KEY_A, start: '0', end: 4 }], /in order/],
    [[{ key: KEY_A, start: 0, end: 1 }], /in order/],
    [[{ key: KEY_A, start: 4, end: 2 }], /in order/],
    [[{ key: KEY_A, start: -1, end: 4 }], /in order/],
    [[{ key: KEY_A, start: 0, end: 99 }], /in order/],
    [[{ key: KEY_A, start: 0, end: 0.5 }], /in order/],
    [[mentions[1], mentions[0]], /in order/],
    [[mentions[0], { key: KEY_B, start: 2, end: 6 }], /in order/],
    [[{ key: KEY_A, start: 4, end: 9 }], /starts with '@'/]
  ]
  for (const [value, error] of wrong) t.exception(() => mentionsOf(value, text), error)
  t.exception(() => mentionsOf([{ key: KEY_A, start: 0, end: 82 }]), /in order/, 'too long')
  t.exception(
    () => mentionsOf([{ key: KEY_A, start: 4090, end: 4100 }]),
    /in order/,
    'past the end'
  )
})

test("should check a message's extras from the view, and keep only what it gives", (t) => {
  t.alike(extrasOf({}, 'hi'), {})
  t.alike(extrasOf(undefined, 'hi'), {})
  t.alike(extrasOf({ at: 5, reply: ID }, 'hi'), { reply: ID })
  t.alike(extrasOf({ sticker: 'lets-go' }, "let's go"), { sticker: 'lets-go' })
  t.alike(extrasOf({ reply: ID, mentions: [{ key: KEY_A, start: 3, end: 7 }] }, 'hi @lia'), {
    reply: ID,
    mentions: [{ key: KEY_A, start: 3, end: 7 }]
  })
  t.exception(() => extrasOf({ reply: 'x' }, 'hi'), /reply must be a message id/)
  t.exception(() => extrasOf({ reply: null }, 'hi'), /reply must be a message id/)
  t.exception(() => extrasOf({ sticker: '<svg>' }, 'hi'), /sticker must be/)
  t.exception(() => extrasOf({ sticker: 'hi' }, 'hi', { files: true }), /sticker must be/)
  t.exception(() => extrasOf({ mentions: [{ key: KEY_A, start: 0, end: 3 }] }, 'hi you'), /'@'/)

  t.alike(extrasIn({ type: 'add-message', roomId: 'r', text: 'x' }), {})
  t.alike(extrasIn({ reply: 1, mentions: 2, sticker: 3, other: 4 }), {
    reply: 1,
    mentions: 2,
    sticker: 3
  })
})

test('should tie a reply to its thread, and an older app sees a plain reply', (t) => {
  const OTHER = '001700000000001-1a2b3c4d'
  // a thread reply answers the thread's first message unless it answers another
  t.alike(extrasOf({ thread: ID }, 'hi'), { reply: ID, thread: ID })
  t.alike(extrasOf({ thread: ID, reply: OTHER }, 'hi'), { reply: OTHER, thread: ID })
  t.alike(extrasOf({ thread: ID, also: true }, 'hi'), { reply: ID, thread: ID, also: true })
  t.alike(extrasOf({ thread: ID, sticker: 'lets-go' }, 'x'), {
    reply: ID,
    thread: ID,
    sticker: 'lets-go'
  })
  t.exception(() => extrasOf({ thread: 'x' }, 'hi'), /thread must be a message id/)
  t.exception(() => extrasOf({ thread: null }, 'hi'), /thread must be a message id/)
  t.exception(() => extrasOf({ also: true }, 'hi'), /also needs a thread/)
  t.exception(() => extrasOf({ thread: ID, also: 'yes' }, 'hi'), /also needs a thread/)
  t.exception(() => extrasOf({ thread: ID, also: false }, 'hi'), /also needs a thread/)
  t.alike(extrasIn({ thread: ID, also: true, reply: OTHER, other: 1 }), {
    reply: OTHER,
    thread: ID,
    also: true
  })
  t.ok(isMessageInfo({ at: 1, reply: ID, thread: ID, also: true }))
  t.absent(isMessageInfo({ at: 1, thread: 'x' }))
  t.absent(isMessageInfo({ at: 1, thread: ID, also: 1 }))
  t.absent(isMessageInfo({ at: 1, also: true }), 'also without a thread')
  // an app from before threads signs and reads what it knows: the reply, as always
  t.alike(
    signedExtras({ reply: ID, thread: ID }),
    { reply: ID },
    'the thread link is not signed here'
  )
})

test('should take the info a peer wrote only when its extras keep their shape', (t) => {
  for (const info of [null, undefined, 'text', 7, [], { at: 1 }, { at: 1, files: [] }]) {
    t.ok(isMessageInfo(info), 'nothing of 9.1 in ' + JSON.stringify(info))
  }
  t.ok(isMessageInfo({ at: 1, reply: ID, sticker: 'hi' }))
  t.ok(isMessageInfo({ at: 1, mentions: [{ key: KEY_A, start: 0, end: 4 }] }))
  const broken = [
    { reply: 'x'.repeat(10000) },
    { reply: null },
    { mentions: 'everyone' },
    { mentions: [{ key: KEY_A, start: 9, end: 4 }] },
    { sticker: 'hi', files: [{}] },
    { sticker: 'hi', clip: true },
    { sticker: 'x'.repeat(100) }
  ]
  for (const info of broken) t.absent(isMessageInfo(info), JSON.stringify(info).slice(0, 60))
})

test('should sign the same extras whoever reads them, and none for a plain message', (t) => {
  t.is(signedExtras(null), null)
  t.is(signedExtras('text'), null)
  t.is(signedExtras({ at: 1, from: 'ab', files: [] }), null, 'what came before 9.1 signs as before')
  const info = {
    sticker: 'hi',
    at: 3,
    mentions: [{ end: 4, key: KEY_A, start: 0 }],
    reply: ID,
    from: 'ab'
  }
  const extras = signedExtras(info)
  t.alike(extras, { reply: ID, mentions: [[KEY_A, 0, 4]], sticker: 'hi' })
  t.is(JSON.stringify(Object.keys(extras)), '["reply","mentions","sticker"]', 'in one order')
  t.alike(signedExtras({ mentions: 'x' }), { mentions: 'x' })
  t.alike(signedExtras({ mentions: [null, {}] }), {
    mentions: [
      [null, null, null],
      [null, null, null]
    ]
  })
})

test('should read a reaction record by its shape', (t) => {
  const key = b4a.alloc(32, 1)
  t.ok(isReactionRecord({ id: ID, emoji: '👍', key }))
  t.absent(isReactionRecord({ id: 'x', emoji: '👍', key }))
  t.absent(isReactionRecord({ id: ID, emoji: 'lol', key }))
  t.absent(isReactionRecord({ id: ID, emoji: '👍', key: b4a.alloc(5) }))
})

test('should take Capy’s own emoji as a reaction (10.12)', (t) => {
  const key = b4a.alloc(32, 1)
  t.is(CAPY.size, 50, 'the fifty names')
  for (const id of CAPY) {
    t.ok(isCapyEmoji(`capy:${id}`), 'a Capy reaction: ' + id)
    t.ok(isReactionEmoji(`capy:${id}`), 'and one the app takes: ' + id)
    t.ok(isReactionRecord({ id: ID, emoji: `capy:${id}`, key }), 'in a record: ' + id)
  }
  t.ok(isReactionEmoji('👍🏽'), 'a toned emoji too')
  for (const emoji of ['capy:made-up', 'capy:', 'capy:Laugh', 'laugh', 'capy:laugh ']) {
    t.absent(isReactionEmoji(emoji), 'not a reaction: ' + emoji)
    t.absent(isReactionRecord({ id: ID, emoji, key }), 'not in a record: ' + emoji)
  }
})

test('should sum up reactions: counts, who, mine, in the order they came', (t) => {
  const a = b4a.alloc(32, 0xaa)
  const b = b4a.alloc(32, 0xbb)
  const records = [
    { id: ID, emoji: '🎉', key: b, on: true, at: 5 },
    { id: ID, emoji: '👍', key: a, on: true, at: 3 },
    { id: ID, emoji: '👍', key: b, on: true, at: 2 },
    { id: ID, emoji: '😮', key: a, on: false, at: 1 },
    { id: ID, emoji: 'capy:laugh', key: b, on: true, at: 6 },
    { id: 'other', emoji: '❤️', key: a, on: true, at: 9 }
  ]
  t.alike(reactionsView(records, KEY_A), {
    [ID]: [
      { emoji: '👍', count: 2, keys: [KEY_B, KEY_A], mine: true },
      { emoji: '🎉', count: 1, keys: [KEY_B], mine: false },
      { emoji: 'capy:laugh', count: 1, keys: [KEY_B], mine: false }
    ],
    other: [{ emoji: '❤️', count: 1, keys: [KEY_A], mine: true }]
  })
  t.alike(reactionsView([records[3]], KEY_A), {}, 'one taken back is gone')
})

test('should quote what a reply answers, short', (t) => {
  const view = { id: ID, from: KEY_A, mine: false, verified: true, text: 'hello' }
  t.alike(quoteOf(view), view)
  t.is(quoteOf({ ...view, text: 'x'.repeat(400) }).text, 'x'.repeat(280) + '…')
  t.alike(quoteOf({ ...view, sticker: 'hi' }), { ...view, sticker: 'hi' })
  t.alike(quoteOf({ ...view, clip: true, voice: true }), { ...view, voice: true })
  t.alike(quoteOf({ ...view, clip: true }), { ...view, clip: true })
  t.alike(
    quoteOf({ ...view, files: [{ name: 'a.png', type: 'image/png', size: 3, preview: 'data:' }] }),
    { ...view, files: [{ name: 'a.png', type: 'image/png' }] },
    'no previews in a quote'
  )
})
