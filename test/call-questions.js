const test = require('brittle')
const b4a = require('b4a')
const qa = require('../workers/lib/qa')
const { createSwarms, newIdentity, next } = require('./helpers')
const { openRoom, writer } = require('./helpers/room')
const { PER_PERSON } = require('../workers/lib/limits')
const AccountQa = require('../workers/lib/account-qa')
const {
  openAccount,
  twoPeople,
  callWith,
  until,
  signedInto,
  notesWhen
} = require('./helpers/account')

const texts = async (account, roomId, callId) =>
  (await account.qa.getQuestions(roomId, callId)).questions.map((question) => question.text)

const find = async (account, roomId, callId, text) =>
  (await account.qa.getQuestions(roomId, callId)).questions.find((q) => q.text === text)

test('questions in a call: ask, upvote, answer, pin, hide, anonymous, after the call', async (t) => {
  t.timeout(180000)
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  await t.exception(b.qa.ask(roomB, { text: 'Too soon?' }), /Join the call first/)
  const bothA = next(
    a,
    'call',
    callWith(roomA, (people) => people.length === 2)
  )
  const bothB = next(
    b,
    'call',
    callWith(roomB, (people) => people.length === 2)
  )
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  await Promise.all([bothA, bothB])
  const callId = a._live.get(roomA).call.id

  await t.exception(b.qa.ask(roomB, { text: 'Hm?', anon: 'yes' }), /anon must be true or false/)
  await t.exception(b.qa.ask(roomB, { text: '   ' }), /1 to 300/)
  await t.exception(b.qa.ask(roomB, { text: 'x'.repeat(301) }), /1 to 300/)
  const ship = await b.qa.ask(roomB, { text: '  How do we\nship it? ' })
  const docs = await a.qa.ask(roomA, { callId, text: 'Who owns the docs?' })
  await until(async () => (await texts(a, roomA, callId)).length === 2, 'both questions at A')
  await until(async () => (await texts(b, roomB, callId)).length === 2, 'both questions at B')
  const asked = await find(a, roomA, callId, 'How do we ship it?')
  t.is(asked.id, ship)
  t.is(asked.by, idB.hex)
  t.is(asked.anon, false)
  t.ok(asked.momentMs > 0, 'asked at a moment in the call')
  t.is((await find(b, roomB, callId, 'How do we ship it?')).mine, true)

  await b.qa.vote(roomB, { callId, id: docs, up: true })
  await b.qa.vote(roomB, { callId, id: docs, up: true })
  await until(async () => (await find(a, roomA, callId, 'Who owns the docs?')).votes === 1)
  t.is((await find(b, roomB, callId, 'Who owns the docs?')).voted, true)
  t.is((await a.qa.getQuestions(roomA, callId)).questions[0].id, docs, 'most votes first')
  await b.qa.vote(roomB, { callId, id: docs, up: false })
  await until(async () => (await find(a, roomA, callId, 'Who owns the docs?')).votes === 0)
  await t.exception(b.qa.vote(roomB, { callId, id: 'ab'.repeat(16), up: true }), /isn’t here/)
  await t.exception(b.qa.vote(roomB, { callId, id: 'nope', up: true }), /isn’t here/)

  await t.exception(b.qa.mark(roomB, { callId, id: docs, answered: true }), /host or a moderator/)
  await t.exception(b.qa.mark(roomB, { callId, id: ship, pinned: true }), /host or a moderator/)
  t.is((await b.qa.getQuestions(roomB, callId)).moderates, false)
  t.is((await a.qa.getQuestions(roomA, callId)).moderates, true)
  await t.exception(a.qa.mark(roomA, { callId, id: ship, pinned: 'yes' }), /pinned must be/)

  await a.qa.mark(roomA, { callId, id: ship, answered: true })
  await a.qa.mark(roomA, { callId, id: docs, pinned: true })
  await until(async () => (await find(b, roomB, callId, 'How do we ship it?')).answered)
  await until(async () => (await find(b, roomB, callId, 'Who owns the docs?')).pinned)
  const answered = await find(b, roomB, callId, 'How do we ship it?')
  t.ok(answered.answeredMs > 0, 'answered during the call: a moment in it')

  const anonymous = (await b.qa.getQuestions(roomB, callId)).anonymous
  t.is(anonymous, true, 'a host is in the call')
  const secret = await b.qa.ask(roomB, { text: 'Is the budget cut?', anon: true })
  await until(async () => !!(await find(a, roomA, callId, 'Is the budget cut?')), 'the relay')
  const relayed = await find(a, roomA, callId, 'Is the budget cut?')
  t.is(relayed.id, secret)
  t.is(relayed.anon, true)
  t.is(relayed.by, '')
  t.is(relayed.mine, false)
  const record = await a._live.get(roomA).room.calls.getQuestion(callId, secret)
  t.ok(b4a.equals(record.key, idA.key), 'the host wrote it, under their own key')
  await until(async () => !!(await find(b, roomB, callId, 'Is the budget cut?')))
  t.is((await find(b, roomB, callId, 'Is the budget cut?')).mine, true, 'the asker knows')

  await b.qa.mark(roomB, { callId, id: ship, hidden: true })
  await until(async () => (await find(a, roomA, callId, 'How do we ship it?')).hidden)
  await t.exception(b.qa.mark(roomB, { callId, id: ship, hidden: false }), /host or a moderator/)
  t.is(
    (await find(b, roomB, callId, 'How do we ship it?')).hidden,
    true,
    'its author still sees it'
  )
  const order = (await a.qa.getQuestions(roomA, callId)).questions.map((q) => q.text)
  t.alike(order, ['Who owns the docs?', 'Is the budget cut?', 'How do we ship it?'])

  const roomOfB = b._live.get(roomB).room
  await signedInto(roomOfB, '@capy/set-call-question', 'callQuestion', idB, {
    callId,
    id: qa.newQuestionId(),
    momentMs: 1,
    text: 'Forged anonymous',
    anon: true
  })
  await signedInto(roomOfB, '@capy/set-question-mark', 'questionMark', idB, {
    callId,
    id: docs,
    answered: true,
    answeredMs: 5,
    hidden: false,
    pinned: true,
    at: Date.now() + 1000
  })
  t.absent(await find(b, roomB, callId, 'Forged anonymous'), 'only a host relays an anonymous one')
  t.is((await find(b, roomB, callId, 'Who owns the docs?')).answered, false, 'nor marks a member')
  await signedInto(roomOfB, '@capy/set-call-question', 'callQuestion', idB, {
    callId,
    id: docs,
    momentMs: 1,
    text: 'Taken over',
    anon: false
  })
  for (const fields of [{ hidden: false }, { hidden: true, pinned: true }]) {
    await signedInto(roomOfB, '@capy/set-question-mark', 'questionMark', idB, {
      callId,
      id: ship,
      answered: true,
      answeredMs: answered.answeredMs,
      hidden: true,
      pinned: false,
      ...fields,
      at: Date.now() + 2000
    })
  }
  const kept = await find(b, roomB, callId, 'How do we ship it?')
  t.alike([kept.hidden, kept.pinned], [true, false], 'its author never shows nor pins it')
  t.ok(await find(b, roomB, callId, 'Who owns the docs?'), 'an id taken stays its own')

  const liveA = a._live.get(roomA)
  const relay = { callId, id: qa.newQuestionId(), text: 'From nowhere', momentMs: 1 }
  await t.exception(b.qa._write(b._live.get(roomB), idA.hex, relay), /host or a moderator/)
  liveA.banned.add(idB.hex)
  await t.exception(a.qa._write(liveA, idB.hex, relay), /muted or removed/)
  liveA.banned.delete(idB.hex)
  const changedAt = next(a, 'questions-changed', (id) => id === roomA)
  await a.qa._write(liveA, idB.hex, relay)
  await changedAt
  t.is((await find(a, roomA, callId, 'From nowhere')).anon, true, 'relayed straight in')
  const count = liveA.call.relayed.get(idB.hex)
  await a.qa._write(liveA, idB.hex, relay)
  t.is(liveA.call.relayed.get(idB.hex), count, 'a question the room holds is not written twice')
  const calls = liveA.room.calls
  const refusal = calls._questionRefusal
  calls._questionRefusal = () => Promise.resolve('This call has all the questions it can keep')
  await t.exception(a.qa.ask(roomA, { text: 'One more?' }), /all the questions it can keep/)
  const more = { ...relay, id: qa.newQuestionId() }
  await t.exception(a.qa._write(liveA, idB.hex, more), /all the questions it can keep/)
  calls._questionRefusal = refusal
  liveA.call.relayed.set(idB.hex, qa.PER_PERSON)
  await t.exception(a.qa._write(liveA, idB.hex, more), /past the questions one person may ask/)
  liveA.call.relayed.set(idB.hex, count)

  const notes = await notesWhen(a, roomA, callId, (n) => n.questions.length === 4)
  const mark = notes.marks.find((m) => m.kind === 'question')
  t.is(mark, undefined, 'a hidden answer is no mark')
  await a.qa.mark(roomA, { callId, id: ship, hidden: false })
  const shown = await notesWhen(a, roomA, callId, (n) => n.marks.some((m) => m.kind === 'question'))
  const linked = shown.marks.find((m) => m.kind === 'question')
  t.is(linked.text, 'How do we ship it?')
  t.is(linked.momentMs, answered.answeredMs)
  t.is(linked.by, idB.hex)

  await b.calls.leaveCall(roomB)
  await a.calls.leaveCall(roomA)
  await t.exception(b.qa.ask(roomB, { callId, text: 'Later?', anon: true }), /during the call/)
  await t.exception(b.qa.ask(roomB, { text: 'Which call?' }), /Join the call first/)
  await t.exception(
    b.qa.ask(roomB, { callId: '001700000000000-0a1b2c3d', text: 'Elsewhere?' }),
    /Not a call/
  )
  const later = await b.qa.ask(roomB, { callId, text: 'And after?' })
  await until(async () => !!(await find(a, roomA, callId, 'And after?')))
  t.is((await find(a, roomA, callId, 'And after?')).momentMs, 0, 'asked after the call')
  t.is((await a.qa.getQuestions(roomA, callId)).anonymous, false)
  await a.qa.mark(roomA, { callId, id: later, answered: true })
  await until(async () => (await find(b, roomB, callId, 'And after?')).answered)
  t.is((await find(b, roomB, callId, 'And after?')).answeredMs, null, 'answered after the call')

  await b.qa.vote(roomB, { callId, id: docs, up: true })
  await until(async () => (await find(a, roomA, callId, 'Who owns the docs?')).votes === 1)
  await a._live.get(roomA).room.people.setMute(idB.key, true)
  await until(async () => !(await find(a, roomA, callId, 'And after?')), 'the purge')
  t.is((await find(a, roomA, callId, 'Who owns the docs?')).votes, 0, 'their votes go too')
  t.ok(await find(a, roomA, callId, 'Is the budget cut?'), 'an anonymous one names nobody')
  await until(() => b._live.get(roomB).room.people.isMuted(idB.key), 'the mute at B')
  await t.exception(b.qa.ask(roomB, { callId, text: 'Muted?' }), /muted/i)
})

test('anonymous questions need someone who relays them', async (t) => {
  const { a, b, roomA, roomB } = await twoPeople(t)
  const bothB = next(
    b,
    'call',
    callWith(roomB, (people) => people.length === 2)
  )
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  await bothB
  await a.calls.leaveCall(roomA)
  await until(() => b._live.get(roomB).presence.call.size === 0, 'Lia gone')
  const callId = b._live.get(roomB).call.id
  t.is((await b.qa.getQuestions(roomB, callId)).anonymous, false)
  await t.exception(b.qa.ask(roomB, { text: 'Anyone?', anon: true }), /host or a moderator/)
  t.is(b._live.get(roomB).asked.size, 0)
})

test('a mark says what it may, and its author only withdraws', (t) => {
  const mark = { callId: '001700000000000-0a1b2c3d', id: 'ab'.repeat(16), at: 1 }
  const on = { ...qa.UNMARKED, ...mark }
  t.ok(qa.isMarkRecord(on))
  t.ok(qa.isMarkRecord({ ...on, answered: true, answeredMs: 5 }))
  t.absent(qa.isMarkRecord({ ...on, answeredMs: 5 }), 'no moment for what is not answered')
  t.absent(qa.isMarkRecord({ ...on, pinned: 'yes' }))
  t.ok(qa.withdraws(qa.UNMARKED, { ...qa.UNMARKED, hidden: true }))
  t.absent(qa.withdraws({ ...qa.UNMARKED, hidden: true }, qa.UNMARKED), 'never shows it again')
  t.absent(qa.withdraws(qa.UNMARKED, { ...qa.UNMARKED, hidden: true, pinned: true }))
  t.absent(qa.withdraws(qa.UNMARKED, qa.UNMARKED))
})

test('the relayed question and the view refuse what is no question', (t) => {
  const ok = { callId: '001700000000000-0a1b2c3d', id: 'ab'.repeat(16), text: 'Why?', momentMs: 5 }
  t.alike(qa.relayOf({ ...ok, extra: 1 }), ok)
  t.is(qa.relayOf({ ...ok, text: 'two\nlines' }), null)
  t.is(qa.relayOf({ ...ok, id: 'nope' }), null)
  t.is(qa.relayOf({ ...ok, momentMs: -1 }), null)
  t.is(qa.relayOf(null), null)
  const key = (n) => b4a.alloc(32, n)
  const question = (id, seq, anon = false) => ({
    id,
    seq,
    text: id,
    momentMs: 0,
    anon,
    key: key(1)
  })
  const view = qa.questionsView(
    [question('a', 0), question('b', 1), question('c', 2, true), question('d', 3)],
    [
      { id: 'b', answered: true, answeredMs: 0, hidden: false, pinned: false },
      { id: 'd', answered: false, answeredMs: 0, hidden: true, pinned: false }
    ],
    [
      { id: 'c', key: key(2), up: true },
      { id: 'c', key: key(3), up: false }
    ],
    { me: b4a.toString(key(2), 'hex'), moderates: false, asked: new Set(['c']), blocked: new Set() }
  )
  t.exception(() => qa.textOf(7), /1 to 300/)
  const blocked = qa.questionsView([question('a', 0), question('c', 2, true)], [], [], {
    me: '',
    moderates: false,
    asked: new Set(),
    blocked: new Set([b4a.toString(key(1), 'hex')])
  })
  t.alike(
    blocked.map((q) => q.id),
    ['c'],
    'a blocked person’s questions are left out, an anonymous one names nobody'
  )
  t.alike(
    view.map((q) => [q.id, q.votes, q.voted, q.mine, q.by]),
    [
      ['c', 1, true, true, ''],
      ['a', 0, false, false, b4a.toString(key(1), 'hex')],
      ['b', 0, false, false, b4a.toString(key(1), 'hex')]
    ],
    'open by votes, then answered; a hidden one only for moderators and its author'
  )
})

test('a room keeps no forged question, mark or vote, nor one from a muted person', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const { room } = await openRoom(t, swarm, { identity: idA })
  await room.people.setOwner()
  const write = writer(room)
  const callId = '001700000000000-0a1b2c3d'
  const asked = { callId, id: qa.newQuestionId(), momentMs: 0, text: 'Why?', anon: false }
  await room.calls.setQuestion(asked)
  const question = (text) => ({ ...asked, id: qa.newQuestionId(), text })
  await write('@capy/set-call-question', 'callQuestion', idB, question(''))
  await write('@capy/set-call-question', 'callQuestion', idB, question('Forged'), idA)
  const mark = { ...qa.UNMARKED, callId, id: asked.id, at: Date.now() }
  await write('@capy/set-question-mark', 'questionMark', idA, { ...mark, pinned: 'yes' })
  await write('@capy/set-question-mark', 'questionMark', idA, { ...mark, pinned: true }, idB)
  const vote = { callId, id: asked.id, up: true, at: Date.now() }
  await write('@capy/set-question-vote', 'questionVote', idB, { ...vote, up: 'yes' })
  await write('@capy/set-question-vote', 'questionVote', idB, vote, idA)
  await room.calls.setQuestionVote(vote)
  await room.people.setMute(idB.key, true)
  await write('@capy/set-call-question', 'callQuestion', idB, question('Muted?'))
  await write('@capy/set-question-vote', 'questionVote', idB, vote)
  await room.base.update()

  t.alike(
    (await room.calls.getQuestions()).map((one) => one.text),
    ['Why?']
  )
  t.is((await room.calls.getQuestionMarks()).length, 0)
  const votes = await room.calls.getQuestionVotes()
  t.alike(
    votes.map((one) => one.key),
    [idA.key],
    'a muted person’s vote goes, the owner’s stays'
  )
})

test('a question past what a call, a person or a room keeps is refused', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const idA = await newIdentity()
  const { room } = await openRoom(t, swarm, { identity: idA })
  const callId = '001700000000000-0a1b2c3d'
  const data = { callId, id: qa.newQuestionId(), momentMs: 0, text: 'Why?', anon: false }
  const all = 'questions/' + callId
  const refusal = (counts) =>
    room.calls._questionRefusal(
      {
        get: async (name, key) => (key.name in counts ? { count: counts[key.name] } : null),
        findOne: async () => null
      },
      { ...data, key: idA.key },
      room.base.local.key
    )
  t.is(await refusal({}), null)
  t.is(await refusal({ [all]: qa.PER_CALL }), 'This call has all the questions it can keep')
  t.is(
    await refusal({ [all + '/' + idA.hex]: qa.PER_PERSON }),
    'You asked all the questions one person can in this call'
  )
  t.is(
    await refusal({ ['person/questions/' + idA.hex]: PER_PERSON.questions }),
    'You have all the questions you can keep'
  )
})

test(
  'should say an anonymous question may still show up when the moderators got it but wrote nothing',
  { timeout: 120000 },
  async (t) => {
    const relay = {
      callId: '001700000000000-0a1b2c3d',
      id: qa.newQuestionId(),
      text: 'Why?',
      momentMs: 0
    }
    const sent = []
    const live = {
      call: { id: relay.callId },
      asked: new Set([relay.id]),
      presence: {
        messages: {
          sendQuestionTo: (key) => {
            sent.push(key)
            return key === 'away' ? 0 : 1
          }
        }
      }
    }
    const room = { calls: { getQuestion: () => Promise.resolve(null) } }
    const asking = new AccountQa({ identity: null })
    asking._moderatorsIn = () => Promise.resolve(['away', 'host', 'moderator', 'late'])
    await t.exception(asking._relay(room, live, relay), /It may still show up/)
    t.alike(sent, ['away', 'host', 'moderator'], 'nobody asked past the wait')
    t.ok(live.asked.has(relay.id), 'still the asker’s')
    const write = await asking._write({ call: live.call, room: { secure: false } }, 'ab', relay)
    t.is(write, undefined, 'a device with no identity relays nothing')
  }
)

test('should need an identity to ask a question', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm)
  const roomId = await account.roomList.addRoom('Design', { at: 1 })
  await t.exception(account.qa.ask(roomId, { text: 'Why?' }), /Questions need an identity/)
})
