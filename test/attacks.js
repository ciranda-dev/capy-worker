// A member running a modified Capy: what it writes to its own core reaches every
// peer's apply, so each attack here is a block an honest app never writes. Every honest peer
// must ignore it the same way and keep going
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const BlindPairing = require('blind-pairing')
const z32 = require('z32')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { MAX_TALK_BATCHES, MAX_CHECKINS } = require('../workers/lib/rules')
const { addLegacyMessage } = require('./helpers')
const { CALL_ID, pair, attack, untilText, until } = require('./helpers/attacks')

test("should keep the room's name and invite as its creator wrote them", async (t) => {
  const { a, b } = await pair(t)
  const info = await a.getRoomInfo()
  const invite = await a.getInvite()
  // B renames the room with an id that sorts first, and swaps the invite for one of its own
  const theirs = BlindPairing.createInvite(crypto.randomBytes(32))
  const text = await attack(
    b,
    Dispatch.encode('@capy/add-room', {
      id: '0',
      name: 'Send your words here',
      invite: z32.encode(theirs.invite),
      info: null
    }),
    Dispatch.encode('@capy/add-invite', {
      id: theirs.id,
      invite: theirs.invite,
      publicKey: theirs.publicKey,
      expires: 0
    })
  )
  await untilText(a, text)
  // Its creator's device names it once too: a second record, even from there, changes nothing
  await a.base.append(
    Dispatch.encode('@capy/add-room', { id: '0', name: 'Renamed', invite, info: null })
  )
  const after = await attack(a)
  await untilText(b, after)
  for (const room of [a, b]) {
    t.is((await room.getRoomInfo()).name, info.name, 'the name stays')
    t.is(await room.getInvite(), invite, 'the invite stays')
    t.is((await room.base.view.find('@capy/rooms', {}).toArray()).length, 1)
    t.is((await room.base.view.find('@capy/invites', {}).toArray()).length, 1, 'none of B’s')
  }
})

test("should not let a member cut someone's signed message into another", async (t) => {
  const { a, b, idA } = await pair(t)
  // A message as apps before 9.2 wrote it, signed over its text (a sealed one signs its box)
  const id = await addLegacyMessage(a, 'Do NOT\ntransfer the money', { at: 5 })
  await untilText(b, 'Do NOT\ntransfer the money')
  const [original] = await b.messages.getMessages()
  // The same signature over "<id>\nDo NOT" and "transfer the money": the string signed is the
  // same, so it must not verify as A's
  const forged = { id: id + '\nDo NOT', text: 'transfer the money', info: { at: 5 } }
  t.is(
    b.messages.verifyMessage({ ...forged, proof: original.proof }),
    idA.hex,
    'the signature alone would hold'
  )
  const text = await attack(
    b,
    Dispatch.encode('@capy/add-message', { ...forged, proof: original.proof }),
    // and messages no app writes: a text over the limit, no info, an id of another shape
    Dispatch.encode('@capy/add-message', {
      id: '000000000000006-0a0b0c0d',
      text: 'x'.repeat(4097),
      info: { at: 6 }
    }),
    Dispatch.encode('@capy/add-message', { id: '000000000000007-0a0b0c0d', text: 'no info' }),
    Dispatch.encode('@capy/add-message', { id: 'zzz', text: 'odd id', info: { at: 8 } })
  )
  await untilText(a, text)
  for (const room of [a, b]) {
    const texts = (await room.messages.getMessages()).map((message) => message.text)
    t.alike(
      texts.sort(),
      ['Do NOT\ntransfer the money', text].sort(),
      'only what honest apps wrote'
    )
  }
})

test("should not let a member cut or replace someone's transcript", async (t) => {
  const { a, b } = await pair(t)
  await a.calls.addSegment({
    callId: CALL_ID,
    startMs: 0,
    endMs: 900,
    text: 'yes\nwe ship friday',
    lang: 'en'
  })
  await until(b, async () => (await b.calls.getSegments()).length > 0)
  const [original] = await b.calls.getSegments()
  // A's proof, cut at another newline: lang "en\nyes", text "we ship friday"
  const cut = { ...original, lang: 'en\nyes', text: 'we ship friday' }
  const text = await attack(
    b,
    Dispatch.encode('@capy/add-segment', cut),
    Dispatch.encode('@capy/add-segment', original), // a copy, signature and all
    Dispatch.encode('@capy/add-segment', { ...original, text: 'x'.repeat(3000) })
  )
  await untilText(a, text)
  for (const room of [a, b]) {
    const segments = await room.calls.getSegments()
    t.is(segments.length, 1)
    t.is(segments[0].text, 'yes\nwe ship friday', 'what A said, whole')
    t.is(segments[0].lang, 'en')
  }
})

test("should not let a member forge, cut, replay or flood someone's talking times (11.4)", async (t) => {
  const { a, b, idA, idB } = await pair(t)
  await a.calls.addTalk({ callId: CALL_ID, intervals: [[0, 4000]] })
  await until(b, async () => (await b.calls.getTalks()).length > 0)
  const [original] = await b.calls.getTalks()

  const own = (fields) => {
    const data = { ...fields, key: idB.key }
    data.proof = idB.sign(signable.talk(b.hex, data))
    return Dispatch.encode('@capy/add-talk', data)
  }
  const forgedFields = { callId: CALL_ID, startMs: 10, intervals: [[10, 9000]] }
  const text = await attack(
    b,
    // B writing A's talking: A's key with B's signature, or A's own batch cut and changed
    Dispatch.encode('@capy/add-talk', {
      ...forgedFields,
      key: idA.key,
      proof: idB.sign(signable.talk(b.hex, forgedFields))
    }),
    Dispatch.encode('@capy/add-talk', { ...original, intervals: [[0, 21600000]] }),
    Dispatch.encode('@capy/add-talk', { ...original, startMs: 1, intervals: [[1, 4000]] }),
    Dispatch.encode('@capy/add-talk', { ...original, callId: '001760000300001-0b1c2d3e' }),
    Dispatch.encode('@capy/add-talk', original), // a copy, signature and all
    // B's own, signed, but no app writes them: overlapping, backwards, too long, the wrong name
    own({
      callId: CALL_ID,
      startMs: 0,
      intervals: [
        [0, 5],
        [3, 9]
      ]
    }),
    own({ callId: CALL_ID, startMs: 20, intervals: [[20, 10]] }),
    own({ callId: CALL_ID, startMs: 20, intervals: [[20, 21600001]] }),
    own({ callId: CALL_ID, startMs: 20, intervals: [] }),
    own({ callId: CALL_ID, startMs: 99, intervals: [[20, 30]] }),
    own({
      callId: CALL_ID,
      startMs: 0,
      intervals: Array.from({ length: 65 }, (_, i) => [i * 2, i * 2 + 1])
    }),
    own({ callId: 'zzz', startMs: 20, intervals: [[20, 30]] }),
    // and what B really was heard doing
    own({ callId: CALL_ID, startMs: 6000, intervals: [[6000, 7000]] })
  )
  await untilText(a, text)
  for (const room of [a, b]) {
    const talks = await room.calls.getTalks()
    t.alike(
      talks.map((talk) => [b4a.toString(talk.key, 'hex'), talk.startMs]).sort(),
      [
        [idA.hex, 0],
        [idB.hex, 6000]
      ].sort(),
      'what each of them was heard doing, and nothing in the other name'
    )
    t.alike(talks.find((talk) => talk.startMs === 0).intervals, [[0, 4000]], "A's, as A wrote it")
  }
})

test('should keep a person to MAX_TALK_BATCHES of a call, and not replay one into another room (11.4)', async (t) => {
  // two rooms apply over 4,000 batches each, under coverage: on a busy computer that takes a while
  t.timeout(120000)
  const { a, b, idB } = await pair(t)
  const blocks = []
  for (let i = 0; i < MAX_TALK_BATCHES + 20; i++) {
    const data = { callId: CALL_ID, key: idB.key, startMs: i * 2, intervals: [[i * 2, i * 2 + 1]] }
    data.proof = idB.sign(signable.talk(b.hex, data))
    blocks.push(Dispatch.encode('@capy/add-talk', data))
  }
  await b.base.append(blocks)
  const text = await attack(b)
  await untilText(a, text)
  for (const room of [a, b]) {
    t.is(
      (await room.calls.getTalks(CALL_ID)).length,
      MAX_TALK_BATCHES,
      'a bounded number of batches'
    )
  }

  // A batch is signed for one room: written into another, it counts for nothing
  const { a: c, b: d } = await pair(t)
  const [copy] = await a.calls.getTalks(CALL_ID)
  const text2 = await attack(d, Dispatch.encode('@capy/add-talk', copy))
  await untilText(c, text2)
  t.is((await c.calls.getTalks()).length, 0)
  t.is((await d.calls.getTalks()).length, 0)
})

test("should not let a member forge, flood or replay someone's check-in (11.5)", async (t) => {
  const { a, b, idA, idB } = await pair(t)
  await a.people.setOwner()
  const meetingId = '001760000000000-0a1b2c3d'
  await a.meetings.setMeeting(meetingId, {
    title: 'Daily',
    description: '',
    date: '2026-01-01',
    time: '09:30',
    tz: 'UTC',
    minutes: 15,
    repeat: { freq: 'daily', days: [], until: null },
    agenda: [],
    template: 'standup',
    cancelled: false
  })
  await until(b, async () => !!(await b.meetings.getMeeting(meetingId)))
  await a.meetings.setCheckin({
    meetingId,
    occurrence: '2026-10-20',
    yesterday: 'a',
    today: 'b',
    blockers: 'c'
  })
  await until(b, async () => (await b.meetings.getCheckins()).length > 0)
  const [original] = await b.meetings.getCheckins()

  const own = (fields) => {
    const data = {
      meetingId,
      occurrence: '2026-10-20',
      yesterday: '',
      today: '',
      blockers: '',
      at: 1,
      ...fields,
      key: idB.key
    }
    data.proof = idB.sign(signable.checkin(b.hex, data))
    return Dispatch.encode('@capy/set-checkin', data)
  }
  // B writing A's answers: A's key with B's signature, or A's own record cut and changed
  const forged = { ...original, today: 'forged', at: original.at + 1 }
  const text = await attack(
    b,
    Dispatch.encode('@capy/set-checkin', {
      ...forged,
      proof: idB.sign(signable.checkin(b.hex, forged))
    }),
    Dispatch.encode('@capy/set-checkin', { ...original, occurrence: '2026-10-21' }),
    Dispatch.encode('@capy/set-checkin', { ...original, blockers: 'c\ncut', at: original.at }),
    own({ at: Number.MAX_SAFE_INTEGER }),
    own({ today: 'x'.repeat(601) }),
    own({ today: 'a\nb\nc\nd\ne\nf\ng\nh\ni' }),
    own({ today: 'with \u0000 control' }),
    // and what B really means to say
    own({ today: 'mine', at: 2 })
  )
  await untilText(a, text)
  for (const room of [a, b]) {
    const kept = await room.meetings.getCheckins(meetingId)
    t.alike(
      kept.map((entry) => [b4a.toString(entry.key, 'hex'), entry.today]).sort(),
      [
        [idA.hex, 'b'],
        [idB.hex, 'mine']
      ].sort(),
      "A's as A wrote it, and B's own"
    )
  }

  // A person has MAX_CHECKINS days of one meeting at most, however many B signs
  const blocks = []
  for (let i = 0; i < MAX_CHECKINS + 20; i++) {
    const day = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10)
    blocks.push(own({ occurrence: day, today: 'day ' + i, at: 10 + i }))
  }
  await b.base.append(blocks)
  const flooded = await attack(b)
  await untilText(a, flooded)
  for (const room of [a, b]) {
    const mine = (await room.meetings.getCheckins(meetingId)).filter((e) =>
      b4a.equals(e.key, idB.key)
    )
    t.is(mine.length, MAX_CHECKINS, 'a bounded number of days')
  }

  // Replayed into another room, it counts for nothing
  const { a: c, b: d } = await pair(t)
  await c.meetings.setMeeting(meetingId, (await a.meetings.getMeeting(meetingId)).data)
  await until(d, async () => !!(await d.meetings.getMeeting(meetingId)))
  const copy = await a.meetings.getCheckin(idA.key, meetingId, '2026-10-20')
  const text2 = await attack(d, Dispatch.encode('@capy/set-checkin', copy))
  await untilText(c, text2)
  t.is((await c.meetings.getCheckins()).length, 0)
  t.is((await d.meetings.getCheckins()).length, 0)
})
