const { performance } = require('perf_hooks')
const test = require('brittle')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Room = require('../workers/lib/room')
const Account = require('../workers/lib/account')
const createIPCHandler = require('../workers/lib/ipc')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { KeyStore } = require('../workers/lib/shred')
const { MAX_AT } = require('../workers/lib/tasks')
const { createSwarms, newIdentity, linkKeys, storage } = require('./helpers')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const noop = () => {}
const CALL = '001760850000000-0a1b2c3d'
const FRIDAY = '001760850001000-0a1b2c3d'
const MONDAY = '001760850002000-0a1b2c3d'
const ref = (id) => CALL + '/' + id

async function until(fn, what = 'it') {
  const start = performance.now()
  while (!(await fn())) {
    if (performance.now() - start > 60000) throw new Error('timed out waiting for ' + what)
    await sleep(20)
  }
}

async function people(t, count) {
  const swarms = await createSwarms(t, count)
  const all = []
  for (let i = 0; i < count; i++) {
    const identity = await newIdentity()
    const invite = i === 0 ? null : await all[0].room.getInvite()
    const dir = await storage(t)
    const store = new Corestore(dir)
    swarms[i].on('connection', (connection) => {
      connection.on('error', noop)
      if (!store.closing) store.replicate(connection)
    })
    const keys = new KeyStore(dir + '-keys.json')
    const room = new Room(store, swarms[i], { invite, identity, name: 'Team', keys })
    t.teardown(async () => {
      await room.close()
      await store.close()
    })
    await room.ready()
    linkKeys(t, room)
    if (i === 0) {
      await room.setOwner()
      await room.details.addRoomInfo()
    }
    all.push({ room, identity })
  }
  return all
}

function signed(room, signer, op, kind, fields, { key = signer.key } = {}) {
  const data = { at: Date.now(), ...fields, key }
  data.proof = signer.sign(signable[kind](room.hex, data))
  return Dispatch.encode(op, data)
}
const review = (room, signer, fields, options) =>
  signed(room, signer, '@capy/set-decision-review', 'decisionReview', fields, options)
const dissent = (room, signer, fields, options) =>
  signed(room, signer, '@capy/set-dissent', 'dissent', fields, options)

async function append(person, blocks) {
  await person.room.base.append(blocks)
  await person.room.base.update()
}

async function reached(everyone, person) {
  const id = await person.room.addMessage('marker', { at: Date.now() })
  for (const other of everyone) {
    await until(async () => !!(await other.room.getMessage(id)), 'the marker')
  }
}

const decision = (id, text, deleted = false) => ({
  id,
  callId: CALL,
  text,
  momentMs: 1000,
  deleted,
  at: Date.now()
})

test('should take a "still true?" from anyone and a dissent from anyone but its author', async (t) => {
  const everyone = await people(t, 2)
  const [ana, bruno] = everyone
  await ana.room.calls.setDecision(decision(FRIDAY, 'We ship on Friday'))
  await ana.room.calls.setDecision(decision(MONDAY, 'We ship on Monday'))
  await until(async () => !!(await bruno.room.calls.getDecision(CALL, MONDAY)), 'the decisions')

  const at = Date.now()
  await bruno.room.calls.setDecisionReview({
    callId: CALL,
    id: FRIDAY,
    due: '',
    verdict: 'outdated',
    replacedBy: ref(MONDAY),
    at
  })
  await bruno.room.calls.setDissent({ callId: CALL, id: MONDAY, reason: 'Too soon', at })
  await ana.room.calls.setDecisionReview({
    callId: CALL,
    id: MONDAY,
    due: '2027-01-15',
    verdict: '',
    replacedBy: '',
    at
  })
  for (const person of everyone) {
    await until(async () => (await person.room.calls.getDissents()).length === 1, 'the dissent')
    await until(
      async () => (await person.room.calls.getDecisionReviews()).length === 2,
      'the reviews'
    )
  }
  t.is((await ana.room.calls.getDecisionReview(CALL, FRIDAY)).replacedBy, ref(MONDAY))
  t.is((await ana.room.calls.getDissent(CALL, MONDAY, bruno.identity.key)).reason, 'Too soon')

  const GONE = '001760850003000-0a1b2c3d'
  await ana.room.calls.setDecision(decision(GONE, '', true))
  await append(ana, [
    dissent(ana.room, ana.identity, { callId: CALL, id: MONDAY, reason: 'Mine' }),
    dissent(
      ana.room,
      ana.identity,
      { callId: CALL, id: FRIDAY, reason: 'x' },
      {
        key: bruno.identity.key
      }
    ),
    Dispatch.encode('@capy/set-dissent', {
      callId: CALL,
      id: FRIDAY,
      reason: 'x',
      at: Date.now(),
      key: ana.identity.key,
      proof: crypto.randomBytes(64)
    }),
    review(ana.room, ana.identity, {
      callId: CALL,
      id: FRIDAY,
      due: '',
      verdict: 'maybe',
      replacedBy: ''
    }),
    Dispatch.encode('@capy/set-decision-review', {
      callId: CALL,
      id: FRIDAY,
      due: '',
      verdict: 'true',
      replacedBy: '',
      at: Date.now(),
      key: ana.identity.key,
      proof: crypto.randomBytes(64)
    }),
    review(ana.room, ana.identity, {
      callId: CALL,
      id: '001760850009000-0a1b2c3d',
      due: '2027-01-15',
      verdict: '',
      replacedBy: ''
    }),
    review(ana.room, ana.identity, {
      callId: CALL,
      id: FRIDAY,
      due: '',
      verdict: 'outdated',
      replacedBy: ref(GONE),
      at: at + 5
    }),
    review(ana.room, ana.identity, {
      callId: CALL,
      id: FRIDAY,
      due: '',
      verdict: 'true',
      replacedBy: '',
      at: at - 1
    })
  ])
  await append(bruno, [
    dissent(bruno.room, bruno.identity, { callId: CALL, id: MONDAY, reason: 'Older', at: at - 1 }),
    dissent(bruno.room, bruno.identity, { callId: CALL, id: GONE, reason: 'Withdrawn' }),
    dissent(bruno.room, bruno.identity, {
      callId: CALL,
      id: '001760850009000-0a1b2c3d',
      reason: 'None'
    })
  ])
  for (const writer of everyone) await reached(everyone, writer)
  for (const person of everyone) {
    t.alike(
      (await person.room.calls.getDissents()).map((one) => [one.id, one.reason]),
      [[MONDAY, 'Too soon']],
      'one dissent, the newest of its author'
    )
    t.alike(
      (await person.room.calls.getDecisionReviews()).map((one) => [one.id, one.verdict]),
      [
        [FRIDAY, 'outdated'],
        [MONDAY, '']
      ]
    )
  }

  const tied = at + 10
  const [small, big] = [ana, bruno].sort((x, y) => Buffer.compare(x.identity.key, y.identity.key))
  const verdicts = { [small.identity.hex]: 'outdated', [big.identity.hex]: 'true' }
  for (const person of [big, small]) {
    await append(person, [
      review(person.room, person.identity, {
        callId: CALL,
        id: FRIDAY,
        due: '',
        verdict: verdicts[person.identity.hex],
        replacedBy: '',
        at: tied
      })
    ])
  }
  await bruno.room.calls.setDissent({ callId: CALL, id: MONDAY, reason: '', at: at + 10 })
  for (const writer of everyone) await reached(everyone, writer)
  for (const person of everyone) {
    t.is(
      (await person.room.calls.getDecisionReview(CALL, FRIDAY)).verdict,
      'true',
      'the bigger key'
    )
    t.is((await person.room.calls.getDissent(CALL, MONDAY, bruno.identity.key)).reason, '')
  }

  await bruno.room.calls.setDissent({ callId: CALL, id: MONDAY, reason: 'Far ahead', at: MAX_AT })
  await bruno.room.calls.setDissent({ callId: CALL, id: MONDAY, reason: '', at: MAX_AT })
  for (const writer of everyone) await reached(everyone, writer)
  for (const person of everyone) {
    t.is((await person.room.calls.getDissent(CALL, MONDAY, bruno.identity.key)).reason, '')
  }
})

async function openAccount(t, swarm, identity) {
  const dir = await storage(t)
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  })
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    keysDir: dir + '-keys'
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return account
}

function next(emitter, name, filter = () => true) {
  return new Promise((resolve) => {
    emitter.on(name, function onevent(...args) {
      if (!filter(...args)) return
      emitter.removeListener(name, onevent)
      resolve(args)
    })
  })
}

test(
  'should hand a decision’s words to compare, and keep its review and dissents',
  { timeout: 120000 },
  async (t) => {
    const [swarmA, swarmB] = await createSwarms(t, 2)
    const [idA, idB] = [await newIdentity(), await newIdentity()]
    const a = await openAccount(t, swarmA, idA)
    const b = await openAccount(t, swarmB, idB)
    const roomA = await a.addRoom('Design', { at: 1 })
    const roomB = await b.joinRoom((await a.getRooms())[0].invite)
    a.calls.joinCall(roomA)
    await until(() => !!a._live.get(roomA).call, 'the call')
    const callId = a._live.get(roomA).call.id
    await until(() => b._live.get(roomB).presence.call.size === 1, 'the call, seen')
    b.calls.joinCall(roomB)
    t.is(b._live.get(roomB).call.id, callId)

    const written = []
    a.on('decision-written', (roomId, fields) => written.push([roomId, fields]))
    const friday = await a.tasks.markDecision(roomA, { text: 'We ship on Friday' })
    const bare = await a.tasks.markDecision(roomA)
    await until(() => written.length === 1, 'the first')
    t.alike(written[0], [roomA, { callId, id: friday.id, text: 'We ship on Friday', others: [] }])
    await until(async () => (await b.tasks.getDecisions(roomB)).groups[0]?.decisions.length === 2)
    const heard = next(b, 'decision-written')
    const monday = await b.tasks.markDecision(roomB, { text: 'We ship on Monday' })
    const [, mondayWritten] = await heard
    t.alike(mondayWritten.others, [
      {
        callId,
        id: friday.id,
        text: 'We ship on Friday',
        momentMs: friday.momentMs,
        by: idA.hex,
        startedAt: Number(callId.slice(0, 15))
      }
    ])
    await a.tasks.editDecision(roomA, { callId, id: bare.id, text: 'Bea owns the beta' })
    await a.tasks.editDecision(roomA, { callId, id: bare.id, text: 'Bea owns the beta' })
    await a.tasks.editDecision(roomA, { callId, id: friday.id }, { withdraw: true })
    await sleep(200)
    t.is(written.length, 2, 'new words only')
    t.is(written[1][1].id, bare.id)
    await b.calls.leaveCall(roomB)
    await a.calls.leaveCall(roomA)
    const room = a._live.get(roomA).room
    await until(async () => (await room.calls.getAttendance(callId)).length > 0, 'the attendance')
    const found = await a.tasks.addFoundDecision(roomA, {
      callId,
      text: 'Keep the beta small',
      momentMs: 9
    })
    await until(() => written.length === 3, 'a decision the AI found, added')
    await a.tasks.addFoundDecision(roomA, { callId, text: 'Keep the beta small', momentMs: 9 })
    await sleep(200)
    t.is(written.length, 3, 'nothing new when the room had it')
    t.is(written[2][1].id, found.id)
    await until(async () => (await a.tasks.getDecisions(roomA)).groups[0]?.decisions.length === 3)

    await t.exception(
      a.tasks.reviewDecision(roomA, { callId, id: friday.id, due: '2027-01-15' }),
      /Not a decision/
    )
    await t.exception(
      a.tasks.reviewDecision(roomA, {
        callId,
        id: bare.id,
        verdict: 'outdated',
        replacedBy: callId + '/' + friday.id
      }),
      /Not a decision/
    )
    await t.exception(
      a.tasks.reviewDecision(roomA, { callId, id: bare.id, due: 'soon' }),
      /a day to ask/
    )
    const waiting = next(a, 'decision-reviews', (roomId, reviews) => reviews.length === 1)
    await b.tasks.reviewDecision(roomB, { callId, id: monday.id, due: '2027-01-15' })
    const [, reviews] = await waiting
    t.alike(reviews, [{ callId, id: monday.id, due: '2027-01-15', text: 'We ship on Monday' }])
    const answered = next(a, 'decision-reviews', (roomId, list) => list.length === 0)
    await a.tasks.reviewDecision(roomA, {
      callId,
      id: monday.id,
      verdict: 'outdated',
      replacedBy: callId + '/' + bare.id
    })
    await answered

    await t.exception(
      a.tasks.dissentDecision(roomA, { callId, id: bare.id, reason: 'x' }),
      /your own/
    )
    const told = next(a, 'decisions-changed', (roomId) => roomId === roomA)
    await b.tasks.dissentDecision(roomB, { callId, id: bare.id, reason: 'Ana owns it' })
    await told
    t.pass('a dissent alone has the log asked again')
    await until(async () => {
      const log = await a.tasks.getDecisions(roomA)
      return log.groups[0].decisions.find((one) => one.id === bare.id).dissents.length === 1
    }, 'the dissent')
    const byId = new Map(
      (await a.tasks.getDecisions(roomA)).groups[0].decisions.map((d) => [d.id, d])
    )
    t.alike(
      byId.get(bare.id).dissents.map(({ by, reason }) => [by, reason]),
      [[idB.hex, 'Ana owns it']]
    )
    t.alike(byId.get(bare.id).replaces, [{ callId, id: monday.id }])
    t.is(byId.get(monday.id).review.verdict, 'outdated')
    t.is(byId.get(monday.id).review.by, idA.hex)

    const sent = []
    const handle = createIPCHandler({
      session: { requireAccount: () => b },
      write: (data) => sent.push(JSON.parse(data))
    })
    await handle(JSON.stringify({ type: 'dissent-decision', roomId: roomB, callId, id: bare.id }))
    await handle(
      JSON.stringify({
        type: 'review-decision',
        roomId: roomB,
        callId,
        id: bare.id,
        verdict: 'true'
      })
    )
    await handle(JSON.stringify({ type: 'dissent-decision', roomId: roomB, callId, id: monday.id }))
    t.is(sent.pop().message, 'You can’t disagree with your own decision')
    await until(async () => {
      const log = await a.tasks.getDecisions(roomA)
      const one = log.groups[0].decisions.find((d) => d.id === bare.id)
      return one.dissents.length === 0 && one.review?.verdict === 'true'
    }, 'taken back, and still true')

    const [swarm] = await createSwarms(t, 1)
    const anonymousStore = new Corestore(await t.tmp())
    const anonymous = new Account(anonymousStore.namespace('account'), swarm, {})
    t.teardown(async () => {
      await anonymous.close()
      await anonymousStore.close()
    })
    await anonymous.ready()
    const nobody = await anonymous.addRoom('Nobody', { at: 1 })
    await t.exception(
      anonymous.tasks.reviewDecision(nobody, { callId, id: bare.id }),
      /need an identity/
    )
    await t.exception(
      anonymous.tasks.dissentDecision(nobody, { callId, id: bare.id }),
      /need an identity/
    )
  }
)
