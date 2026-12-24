const test = require('brittle')
const b4a = require('b4a')
const c = require('compact-encoding')
const fs = require('fs')
const path = require('path')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { record } = require('../workers/lib/checks')
const { slideOf, MAX_SLIDES } = require('../workers/lib/rules')
const { PER_PERSON } = require('../workers/lib/limits')
const { decodeOp } = require('../workers/lib/room')
const { lineOf } = require('../workers/lib/minutes')
const { chunksOf, indexDocsOf, answerHistory } = require('../workers/lib/ask')
const { searchRoom } = require('../workers/lib/search')
const createIPCHandler = require('../workers/lib/ipc')
const ocr = require('../workers/lib/ocr')
const phone = require('../workers/lib/phone')
const { createSwarms, newIdentity } = require('./helpers')
const { openRoom } = require('./helpers/room')
const { twoPeople, until } = require('./helpers/account')

const CALL = '001700000000000-0a1b2c3d'
const OTHER = '001700000099999-ffffffff'

function jpeg(width, height, size = 64) {
  const head = b4a.from([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    height >> 8,
    height & 255,
    width >> 8,
    width & 255,
    3,
    1,
    0x22,
    0,
    2,
    0x11,
    1,
    3,
    0x11,
    1
  ])
  return b4a.concat([head, b4a.alloc(Math.max(0, size - head.length - 2)), b4a.from([0xff, 0xd9])])
}

test('should check a slide: its moment, page, text and picture', (t) => {
  const picture = jpeg(960, 540)
  t.alike(slideOf({ callId: CALL, startMs: 1000, page: 3, text: 'Roadmap', picture }), {
    callId: CALL,
    startMs: 1000,
    page: 3,
    text: 'Roadmap',
    picture
  })
  t.alike(
    slideOf({ callId: CALL, startMs: 0, picture }),
    {
      callId: CALL,
      startMs: 0,
      page: 0,
      text: '',
      picture
    },
    'a shared screen: page 0, its keyframe and no text'
  )
  t.exception(() => slideOf({ callId: 'x', startMs: 0, text: 'a' }), /callId/)
  t.exception(() => slideOf({ callId: CALL, startMs: -1, text: 'a' }), /startMs/)
  t.exception(() => slideOf({ callId: CALL, startMs: 0, page: 2001, text: 'a' }), /page/)
  t.exception(() => slideOf({ callId: CALL, startMs: 0, page: 1.5, text: 'a' }), /page/)
  t.exception(() => slideOf({ callId: CALL, startMs: 0, text: 'a'.repeat(2001) }), /text/)
  t.exception(() => slideOf({ callId: CALL, startMs: 0 }), /picture or its text/)
  t.exception(
    () => slideOf({ callId: CALL, startMs: 0, picture: jpeg(961, 10) }),
    /JPEG/,
    'too wide'
  )
  t.exception(
    () => slideOf({ callId: CALL, startMs: 0, picture: jpeg(10, 10, 48 * 1024 + 1) }),
    /JPEG/,
    'too big'
  )
  t.exception(
    () => slideOf({ callId: CALL, startMs: 0, picture: b4a.from('RIFF....WEBP') }),
    /JPEG/
  )
  t.exception(() => slideOf({ callId: CALL, startMs: 0, picture: 'abc' }), /JPEG/)
  t.exception(() => slideOf({ callId: CALL, startMs: 0, picture: [255, 216] }), /JPEG/)
  t.ok(record.slide({ ...slideOf({ callId: CALL, startMs: 0, text: 'a' }), key: b4a.alloc(32) }))
  t.absent(record.slide({ ...slideOf({ callId: CALL, startMs: 0, text: 'a' }), key: b4a.alloc(3) }))
})

test("should keep a call's signed slides by moment, and nothing forged, broken or past the count", async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  const signed = (fields, { identity = idA, signer = identity } = {}) => {
    const data = { page: 0, text: '', picture: null, ...fields, key: identity.key }
    data.proof = signer.sign(signable.slide(room.hex, data))
    return room.base.append(Dispatch.encode('@capy/add-slide', data))
  }

  await room.calls.addSlide({ callId: CALL, startMs: 9000, page: 2, text: 'Hiring', picture: null })
  await room.calls.addSlide({
    callId: CALL,
    startMs: 1000,
    page: 1,
    text: 'Roadmap',
    picture: jpeg(640, 360)
  })
  await room.calls.addSlide({ callId: OTHER, startMs: 0, page: 0, text: '', picture: jpeg(10, 10) })
  await signed({ callId: CALL, startMs: 500, text: 'not hers' }, { identity: idB, signer: idA })
  await signed({ callId: CALL, startMs: 600, picture: b4a.from('not a picture at all') })
  await signed({ callId: CALL, startMs: 700, text: '' })
  await signed({ callId: CALL, startMs: 1000, page: 1, text: 'the same moment again' })
  const swapped = {
    callId: CALL,
    startMs: 800,
    page: 0,
    text: '',
    picture: jpeg(20, 20),
    key: idA.key
  }
  swapped.proof = idA.sign(signable.slide(room.hex, swapped))
  await room.base.append(Dispatch.encode('@capy/add-slide', { ...swapped, picture: jpeg(30, 30) }))
  const bare = { callId: CALL, startMs: 900, page: 0, text: 'x', picture: null, key: idA.key }
  bare.proof = idA.sign(signable.slide(room.hex, bare))
  await room.base.append(Dispatch.encode('@capy/add-slide', { ...bare, picture: jpeg(30, 30) }))
  await room.base.update()

  const slides = await room.calls.getSlides(CALL)
  t.alike(
    slides.map((slide) => [slide.startMs, slide.page, slide.text]),
    [
      [1000, 1, 'Roadmap'],
      [9000, 2, 'Hiring']
    ],
    "only this call's, by moment, the first at a moment, and nothing forged or broken"
  )
  t.is(slides[0].picture, null, 'the text apart from the picture')
  t.alike(
    (await room.calls.getSlidePictures(CALL)).map((kept) => [kept.startMs, kept.picture]),
    [[1000, jpeg(640, 360)]]
  )
  t.is((await room.calls.getSlides()).length, 3, 'every call’s')

  for (let i = 0; i < MAX_SLIDES; i++) {
    await room.calls.addSlide({
      callId: OTHER,
      startMs: 1000 + i,
      page: 0,
      text: 'frame ' + i,
      picture: null
    })
  }
  await signed({ callId: OTHER, startMs: 5000, text: 'someone else’s' }, { identity: idB })
  await room.base.update()
  const other = await room.calls.getSlides(OTHER)
  t.is(
    other.filter((slide) => b4a.equals(slide.key, idA.key)).length,
    MAX_SLIDES,
    'a person keeps 40 a call'
  )
  t.is(
    other.filter((slide) => b4a.equals(slide.key, idB.key)).length,
    1,
    'and each person their own 40'
  )
})

test('should keep up to PER_PERSON slides of a person in a room, across its calls', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { room } = await openRoom(t, swarm, { identity: await newIdentity() })
  const was = PER_PERSON.slides
  PER_PERSON.slides = 2
  try {
    for (const [callId, startMs] of [
      [CALL, 0],
      [OTHER, 0],
      [CALL, 1000]
    ]) {
      await room.calls.addSlide({ callId, startMs, page: 0, text: 'frame', picture: null })
    }
    await room.base.update()
  } finally {
    PER_PERSON.slides = was
  }
  t.alike(
    (await room.calls.getSlides()).map((slide) => [slide.callId, slide.startMs]),
    [
      [CALL, 0],
      [OTHER, 0]
    ]
  )
})

test('should leave a slide to a worker that came before slides, which reads past it', (t) => {
  const routes = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'spec', 'dispatch', 'dispatch.json'))
  ).schema
  t.is(
    routes[routes.length - 1].name,
    '@capy/add-slide',
    'the newest route, so every older id stays'
  )
  const id = routes.length - 1
  const slide = Dispatch.encode('@capy/add-slide', {
    callId: CALL,
    key: b4a.alloc(32),
    startMs: 0,
    page: 0,
    text: 'a',
    picture: null,
    proof: b4a.alloc(64)
  })
  t.is(c.decode(c.uint, slide.subarray(0, 1)), id)
  const unknown = b4a.concat([c.encode(c.uint, id + 1), slide.subarray(1)])
  t.is(decodeOp(unknown), null, 'an id its spec does not know is no op: the apply goes on past it')
  t.is(decodeOp(slide).name, '@capy/add-slide')
})

test('should keep slides of a call this device is in, by the room’s recording rule, and show, search and cite them', async (t) => {
  const { a, b, roomA, roomB } = await twoPeople(t)
  await until(async () => (await a.members.getMembers(roomA)).length === 2, 'the members')
  a.calls.joinCall(roomA)
  const live = a._live.get(roomA)
  await live.call.linking
  const callId = live.call.id
  const picture = jpeg(640, 360)

  await t.exception(
    a.tasks.addSlide(roomA, { callId: OTHER, startMs: 0, text: 'x' }),
    /Not a call you were in/
  )
  await t.exception(a.tasks.addSlide(roomA, { callId, startMs: 0 }), /picture or its text/)
  const identity = a.identity
  a.identity = null
  await t.exception(
    a.tasks.addSlide(roomA, { callId, startMs: 0, text: 'x' }),
    /Slides need an identity/
  )
  a.identity = identity

  const sent = []
  const handle = createIPCHandler({
    session: { requireAccount: () => a },
    write: (data) => sent.push(JSON.parse(data))
  })
  await handle(
    JSON.stringify({
      type: 'add-slide',
      roomId: roomA,
      callId,
      startMs: 4000,
      page: 2,
      text: 'Roadmap 2027: beta, installer, launch',
      picture: b4a.toString(picture, 'base64')
    })
  )
  t.alike(sent, [], 'kept, with nothing to answer')
  await a.tasks.addSlide(roomA, { callId, startMs: 1000, page: 0, picture })
  await a.tasks.addSegment(roomA, {
    callId,
    startMs: 2000,
    endMs: 3000,
    text: 'Look at the plan',
    lang: 'en'
  })

  const notes = await a.history.getNotes(roomA, callId)
  t.alike(
    notes.slides,
    [
      { key: a.identity.hex, startMs: 1000, page: 0, text: '' },
      { key: a.identity.hex, startMs: 4000, page: 2, text: 'Roadmap 2027: beta, installer, launch' }
    ],
    'the notes carry the text, never the pictures'
  )
  await handle(JSON.stringify({ type: 'get-slide-pictures', roomId: roomA, callId }))
  const url = 'data:image/jpeg;base64,' + b4a.toString(picture, 'base64')
  t.alike(
    sent.pop(),
    {
      type: 'slide-pictures',
      roomId: roomA,
      callId,
      pictures: [
        { key: a.identity.hex, startMs: 1000, picture: url },
        { key: a.identity.hex, startMs: 4000, picture: url }
      ]
    },
    'the pictures come when the window asks for them'
  )

  const found = await a.tasks.search(roomA, 'installer')
  t.alike(
    found.calls[0].hits.map((hit) => [hit.kind, hit.startMs, hit.page]),
    [['slide', 4000, 2]],
    'the room’s search finds a slide’s text'
  )
  const docs = await a.tasks.getIndexDocs(roomA)
  const shown = docs.find((doc) => doc.meta.kind === 'slides')
  t.is(shown.id, callId + '/s/4000', 'ask past meetings reads it')
  t.ok(shown.text.includes('(showed a slide) Roadmap 2027'))

  const moments = await a.history.getMoments(roomA, callId, {
    topics: [{ title: 'Roadmap', summary: 'The beta and the installer before the launch' }]
  })
  t.alike(moments.topics, [{ key: a.identity.hex, startMs: 4000, page: 2 }], 'the minutes cite it')

  for (let i = 2; i < MAX_SLIDES; i++) {
    await a.tasks.addSlide(roomA, { callId, startMs: 10000 + i, text: 'frame ' + i })
  }
  await t.exception(
    a.tasks.addSlide(roomA, { callId, startMs: 90000, text: 'one too many' }),
    /keeps up to 40 slides of each person/
  )

  await a.roomSettings.setRecordingRule(roomA, 'owner')
  await until(async () => !(await b.roomSettings.getRecordingRule(roomB)).mayRecord, 'the rule')
  b.calls.joinCall(roomB)
  const theirs = b._live.get(roomB)
  await theirs.call.linking
  await t.exception(
    b.tasks.addSlide(roomB, { callId: theirs.call.id, startMs: 0, text: 'x' }),
    /rule doesn't let you keep its slides/
  )
})

test('should give the minutes and the index a slide as a line of its own', (t) => {
  t.is(
    lineOf({ name: 'ana', startMs: 6000, text: ' Roadmap ', slide: true }),
    '[00:06] ana: (showed a slide) Roadmap'
  )
  t.is(
    lineOf({ name: 'ana', startMs: 6000, text: 'Hi' }),
    '[00:06] ana: Hi',
    'speech stays as it was'
  )
  const docs = chunksOf({
    callId: CALL,
    startedAt: 0,
    slides: [
      { key: 'k', startMs: 65000, text: 'Hiring\nplan' },
      { key: 'k', startMs: 1000, text: '' }
    ],
    nameOf: () => 'Ana'
  })
  t.alike(
    docs.map((doc) => [doc.id, doc.meta.kind, doc.text]),
    [
      [
        CALL + '/s/65000',
        'slides',
        'Call on 1970-01-01, slides\n[1:05] Ana: (showed a slide) Hiring plan'
      ]
    ]
  )
  t.alike(indexDocsOf(docs), docs, 'the index keeps a slide')
  t.ok(answerHistory('Who hires?', docs)[1].content.includes('[1] Slides excerpt'), 'and names it')
  const result = searchRoom({
    query: 'hiring',
    calls: [
      {
        callId: CALL,
        startedAt: 0,
        slides: [{ key: 'k', startMs: 65000, page: 4, text: 'Hiring plan' }]
      }
    ]
  })
  t.alike(result.calls[0].hits[0], {
    kind: 'slide',
    key: 'k',
    startMs: 65000,
    page: 4,
    text: 'Hiring plan',
    ranges: [[0, 6]]
  })
})

test('should read a screen’s text as one plain line, cut to what a slide keeps', (t) => {
  t.is(
    ocr.textOf([{ text: 'Roadmap' }, { text: ' 2027\n' }, { text: 7 }, null, { text: 'beta' }]),
    'Roadmap 2027 beta'
  )
  t.exception(() => ocr.textOf(undefined), /no blocks/, 'a reply of another shape is no text')
  t.is(ocr.textOf([{ text: 'w'.repeat(1999) + '😀' }]), 'w'.repeat(1999), 'never half a pair')
  t.is(ocr.textOf([{ text: 'a'.repeat(3000) }]).length, 2000)
  const picture = jpeg(10, 10)
  t.alike(ocr.imageOf(b4a.toString(picture, 'base64')), picture)
  t.exception(() => ocr.imageOf(''), /JPEG of up to 1 MB/)
  t.exception(() => ocr.imageOf(5), /JPEG of up to 1 MB/)
  t.exception(
    () => ocr.imageOf(b4a.toString(b4a.from('a PNG, say'), 'base64')),
    /JPEG/,
    'only a JPEG'
  )
  t.exception(
    () => ocr.imageOf('a'.repeat(ocr.MAX_IMAGE + 4)),
    /JPEG of up to 1 MB/,
    'no bigger than a screenshot'
  )
  t.is(phone.refusal({ t: 'read-image' }), null, 'a phone reads pictures too')
  t.ok(phone.refusal({ t: 'read-image' }, { inCall: true }).cancelled, 'not during a call')
})
