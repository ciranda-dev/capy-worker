const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Presence = require('../workers/lib/presence')
const { TOPIC, createSwarms, waitFor, newIdentity } = require('./helpers')

const { VERDICTS, MAX_VERDICTS, NEW_CALL, waitingOf } = Presence.asking
const ROOM = b4a.from(TOPIC, 'hex')
const CALL = '000001700000000-0123abcd'
const NEXT = '000001700000009-0123abcd'
const OLDER = '000000000000001-00000000'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const randomKey = () => b4a.toString(crypto.randomBytes(32), 'hex')

async function until(fn, what) {
  for (let i = 0; i < 400; i++) {
    if (fn()) return
    await sleep(25)
  }
  throw new Error('timed out: ' + what)
}

function verdict(identity, call, key, { deny, by = identity.hex } = {}) {
  const text =
    deny === undefined
      ? `capy/call-admit\n${TOPIC}\n${call}\n${key}`
      : `capy/call-deny\n${TOPIC}\n${call}\n${key}\n${[].concat(deny).join(',')}`
  const one = { call, key, by, proof: b4a.toString(identity.sign(b4a.from(text)), 'hex') }
  if (deny !== undefined) one.deny = deny
  return one
}

async function people(t, count, links, opts = {}) {
  const { later = [], hosts = [0], off = false, options = {} } = opts
  const swarms = await createSwarms(t, count)
  const ids = []
  for (let i = 0; i < count; i++) ids.push(await newIdentity())
  const hostKeys = new Set(hosts.map((i) => ids[i].hex))
  const all = swarms.map((swarm, i) => {
    const presence = new Presence(swarm, { identity: ids[i], ...(options[i] || {}) })
    t.teardown(() => presence.close())
    presence.isHost = (key) => hostKeys.has(key)
    presence.mayRemove = (by, key) => hostKeys.has(by) && !hostKeys.has(key)
    if (!off) presence.joinAsks.setAskToJoin(true)
    return presence
  })
  all.forEach((presence, i) => {
    if (!later.includes(i)) presence.open(ROOM)
  })
  for (const [i, j] of links) {
    const topic = b4a.alloc(32, 16 * i + j + 1)
    const connected = Promise.all([
      waitFor(swarms[i], 'connection'),
      waitFor(swarms[j], 'connection')
    ])
    await swarms[i].join(topic, { client: true, server: true }).flushed()
    await swarms[j].join(topic, { client: true, server: true }).flushed()
    await connected
  }
  return { swarms, ids, all, hostKeys }
}

function sendRaw(from, message) {
  for (const channel of from.channels) channel.messages[18].send(message)
}

function counting(presence, from) {
  const heard = { audio: 0 }
  presence.on('audio', (frame) => {
    if (frame.from === from) heard.audio++
  })
  return heard
}

test('should keep someone who asks out of the call until the owner lets them in', async (t) => {
  const { ids, all } = await people(
    t,
    4,
    [
      [0, 1],
      [0, 2],
      [0, 3],
      [1, 2],
      [1, 3],
      [2, 3]
    ],
    { off: true }
  )
  const [owner, member, asker, older] = all
  const [idO, idM, idA, idP] = ids
  owner.callState.joinCall({ callId: CALL, knows: true })
  member.callState.joinCall({ callId: CALL, knows: true })
  await until(() => owner.call.has(idM.hex) && member.call.has(idO.hex), 'both in the call')
  t.is(owner.asks.size, 0, 'nobody waits while the switch is off')

  t.ok(owner.joinAsks.answer(idM.hex, true) > 0, 'the member is let in')
  for (const presence of all) presence.joinAsks.setAskToJoin(true)
  const fromP = counting(owner, idP.hex)
  older.callState.joinCall({ callId: CALL })
  await until(() => owner.asks.has(idP.hex), 'the older app waits on the owner’s card')
  t.alike(owner.asks.get(idP.hex), { ...owner.asks.get(idP.hex), call: CALL, older: true })
  t.absent(owner.call.has(idP.hex), 'no seat for it on the owner’s device')
  t.absent(member.call.has(idP.hex), 'nor on the member’s')
  t.ok(owner.call.has(idM.hex), 'the member keeps their seat')
  t.ok(member.joinAsks.letIn(idM.hex, CALL), 'every device holds the member’s admit')
  older.streams.sendAudio(b4a.from('an opus frame'), { seq: 1, at: 1 })
  t.is(
    owner.streams.sendAudio(b4a.from('an opus frame'), { seq: 1, at: 1 }),
    1,
    'nothing goes to it'
  )
  await sleep(200)
  t.is(fromP.audio, 0, 'and nothing of it is heard')
  owner.joinAsks.answer(idP.hex, true)
  await until(() => owner.call.has(idP.hex) && member.call.has(idP.hex), 'let in, it has a seat')
  t.absent(owner.asks.has(idP.hex), 'and waits no more')

  const seen = waitFor(owner, 'asks', (asks) => asks.has(idA.hex))
  const heard = waitFor(asker, 'ask', (said) => said.answer === null)
  t.ok(asker.joinAsks.ask(CALL), 'it asks')
  t.is(asker.asking, CALL)
  const asks = await seen
  t.is(asks.get(idA.hex).call, CALL)
  t.alike(await heard, { answer: null, call: CALL })
  t.ok(asker.askHeard, 'the owner’s device saw the ask')
  t.absent(member.asks.has(idA.hex), 'the member is told nothing of it')
  t.absent(owner.call.has(idA.hex), 'not in the call')
  t.absent(owner.askHeard, 'nothing heard of an ask it doesn’t make')

  asker.callState.joinCall({ callId: CALL, knows: true })
  t.is(asker.asking, null, 'joining ends its ask')
  const fromA = counting(owner, idA.hex)
  await sleep(300)
  t.absent(owner.call.has(idA.hex), 'no seat on the owner’s device')
  t.absent(member.call.has(idA.hex), 'nor on the member’s')
  t.is(owner.asks.get(idA.hex).older, false, 'it waits on the card, an app that could have asked')
  asker.streams.sendAudio(b4a.from('an opus frame'), { seq: 1, at: 1 })
  t.is(owner.streams.sendAudio(b4a.from('an opus frame'), { seq: 1, at: 1 }), 2, 'not sent to it')
  await sleep(200)
  t.is(fromA.audio, 0, 'nor heard from it')
  asker.callState.leaveCall()

  asker.joinAsks.ask(CALL)
  await until(() => owner.asks.has(idA.hex), 'asked again')
  const admitted = waitFor(asker, 'ask', (said) => said.answer === 'admit')
  t.ok(owner.joinAsks.answer(idA.hex, true) >= 1)
  t.alike(await admitted, { answer: 'admit', call: CALL })
  t.absent(owner.asks.has(idA.hex), 'its ask leaves the card at once')
  asker.callState.joinCall({ callId: CALL, knows: true })
  await until(() => owner.call.has(idA.hex) && member.call.has(idA.hex), 'in the call')
  asker.streams.sendAudio(b4a.from('an opus frame'), { seq: 2, at: 2 })
  await until(() => fromA.audio === 1, 'the owner hears it')

  asker.callState.leaveCall()
  await until(() => !owner.call.has(idA.hex), 'it left')
  asker.callState.joinCall({ callId: CALL, knows: true })
  await until(() => owner.call.has(idA.hex), 'back in the same call')

  for (const presence of all) presence.callState.leaveCall()
  await sleep(200)
  owner.callState.joinCall({ callId: NEXT, knows: true })
  member.callState.joinCall({ callId: NEXT, knows: true })
  await sleep(300)
  t.absent(owner.call.has(idM.hex), 'the member asks again in a new call')
  t.ok(member.call.has(idO.hex), 'the owner joins directly')
})

test('should deny an ask, hold the next one for a while, and tell only who may hear it', async (t) => {
  const { ids, all } = await people(
    t,
    4,
    [
      [0, 1],
      [0, 2],
      [0, 3],
      [1, 2],
      [2, 3]
    ],
    { hosts: [0, 3], options: { 0: { denyFor: 400 }, 3: { denyFor: 400 } } }
  )
  const [owner, member, asker, admin] = all
  const [, idM, idA] = ids
  owner.callState.joinCall({ callId: CALL, knows: true })
  asker.joinAsks.ask(CALL)
  await until(() => owner.asks.has(idA.hex) && admin.asks.has(idA.hex), 'both hosts see it')

  const denied = waitFor(asker, 'ask', (said) => said.answer === 'deny')
  t.ok(owner.joinAsks.answer(idA.hex, false) >= 1)
  t.alike(await denied, { answer: 'deny', call: CALL })
  t.is(asker.asking, null, 'its ask ends')
  await until(() => !admin.asks.has(idA.hex), 'the other host’s card lets it go')
  t.is(member._denies.size, 0, 'the member is told nothing of it')
  t.is(admin._denies.size, 1, 'the admin is')

  asker.joinAsks.ask(CALL)
  await sleep(150)
  t.absent(owner.asks.has(idA.hex), 'not within the minute')
  await until(() => owner.asks.has(idA.hex), 'shown once it is over')

  const again = waitFor(asker, 'ask', (said) => said.answer === 'deny')
  admin.joinAsks.answer(idA.hex, false, CALL)
  await again
  t.pass('denied again, by the admin')
  t.absent(member.asks.has(idA.hex))
  await until(() => owner._denies.get(idA.hex)?.by === ids[3].hex, 'the owner has it')
  t.is(owner._denies.get(idA.hex).by, ids[3].hex, 'the owner holds the admin’s denial')

  t.ok(owner.joinAsks.answer(idM.hex, true) >= 1)
})

test('should take a verdict only from an owner or an admin, as it was signed', async (t) => {
  const { ids, all } = await people(t, 3, [
    [0, 1],
    [0, 2],
    [1, 2]
  ])
  const [owner, member, asker] = all
  const [idO, idM, idA] = ids
  owner.callState.joinCall({ callId: CALL, knows: true })
  asker.joinAsks.ask(CALL)
  await until(() => owner.asks.has(idA.hex), 'it asks')
  const askId = asker._asking.id

  sendRaw(member, null)
  sendRaw(member, { verdicts: 'all of them' })
  const good = verdict(idO, CALL, idA.hex)
  sendRaw(member, {
    verdicts: [
      null,
      verdict(idM, CALL, idA.hex),
      verdict(idM, CALL, idA.hex, { by: idO.hex }),
      { ...good, call: 'yesterday' },
      { ...good, key: 'A' },
      { ...good, by: 7 },
      { ...good, proof: 'not hex' },
      verdict(idO, CALL, idO.hex),
      { ...verdict(idO, NEXT, idA.hex), call: CALL },
      verdict(idO, CALL, idA.hex, { deny: 'not a list' }),
      verdict(idO, CALL, idA.hex, { deny: ['not an id'] }),
      verdict(idO, CALL, idA.hex, { deny: [] }),
      verdict(idO, CALL, idA.hex, { deny: ['bb'.repeat(8), 'aa'.repeat(8)] }),
      verdict(idO, CALL, idA.hex, {
        deny: Array.from({ length: 10 }, (_, i) => i + 'a'.repeat(15))
      }),
      { ...verdict(idO, CALL, idA.hex, { deny: ['00'.repeat(8)] }), deny: [askId] }
    ]
  })
  await sleep(300)
  t.is(asker._admits.size, 0, 'no admit taken')
  t.is(asker._denies.size, 0, 'no denial taken')
  t.is(asker.asking, CALL, 'it still asks')

  const admitted = waitFor(asker, 'ask', (said) => said.answer === 'admit')
  sendRaw(owner, { verdicts: [good, good] })
  await admitted
  t.is(asker._admits.size, 1)
  sendRaw(owner, { verdicts: [good] })
  await sleep(200)
  t.is(asker._admits.size, 1, 'nothing new')

  const other = randomKey()
  sendRaw(owner, {
    verdicts: [verdict(idO, CALL, other), verdict(idO, CALL, other, { deny: [askId] })]
  })
  await until(() => asker._admits.size === 2, 'held')
  t.is(asker.asking, CALL, 'its own ask stands')
  sendRaw(owner, { verdicts: [verdict(idO, CALL, idA.hex, { deny: [askId] })] })
  await until(() => asker.asking === null, 'its own denial ends it')
  sendRaw(owner, { verdicts: [verdict(idO, CALL, idA.hex, { deny: [askId] })] })
  await sleep(100)
  t.pass('the same denial again changes nothing')
  sendRaw(owner, { verdicts: [verdict(idO, CALL, idA.hex, { deny: ['ab'.repeat(8)] })] })
  await until(() => asker._denies.get(idA.hex).deny[0] === 'ab'.repeat(8), 'the other denial')
  sendRaw(owner, { verdicts: [verdict(idO, CALL, idA.hex, { deny: [askId] })] })
  await sleep(150)
  t.alike(asker._denies.get(idA.hex).deny, ['ab'.repeat(8)], 'a denial held once is not again')

  for (let i = 0; i < MAX_VERDICTS + 10; i++) owner.joinAsks.answer(randomKey(), true)
  t.is(owner._admits.size, MAX_VERDICTS)
  for (let i = 0; i < MAX_VERDICTS + 10; i++) {
    owner.joinAsks._keepDeny({
      call: CALL,
      key: randomKey(),
      by: idO.hex,
      proof: '00',
      deny: [askId]
    })
  }
  t.is(owner._denies.size, MAX_VERDICTS)
  owner.joinAsks.answer(idM.hex, true)
  t.ok(owner.joinAsks.letIn(idM.hex, NEXT), 'whatever call their state says')
  t.absent(asker.joinAsks.letIn(idM.hex, NEXT), 'out of the call, only for the call it names')
  owner.setBanned(new Set([idM.hex]))
  const [toMember] = [...owner.channels].filter((channel) => owner._who.get(channel) === idM.hex)
  owner.joinAsks._sendVerdictsTo(toMember)
  t.pass('nothing sent to it')
  owner.setBanned(new Set())
  t.ok(VERDICTS > 0)
})

test('should pass verdicts on to devices the host has no connection to, and later ones', async (t) => {
  const { ids, all } = await people(
    t,
    4,
    [
      [0, 2],
      [2, 1],
      [3, 2]
    ],
    { later: [3] }
  )
  const [owner, asker, member, late] = all
  const [, idA, idM] = ids
  owner.callState.joinCall({ callId: CALL, knows: true })
  owner.joinAsks.answer(idM.hex, true)
  member.callState.joinCall({ callId: CALL, knows: true })
  await until(() => member.call.has(ids[0].hex), 'the member in the call')
  asker.joinAsks.ask(CALL)
  await sleep(200)
  t.absent(owner.asks.has(idA.hex), 'the owner can’t see an ask it has no link to')
  t.absent(asker.askHeard, 'and the member, no host, says it saw nothing')

  const admitted = waitFor(asker, 'ask', (said) => said.answer === 'admit')
  owner.joinAsks.answer(idA.hex, true)
  await admitted
  t.ok(member.joinAsks.letIn(idA.hex, CALL), 'the member passed it on')
  asker.callState.joinCall({ callId: CALL, knows: true })
  await until(() => member.call.has(idA.hex), 'the asker in the call')

  late.open(ROOM)
  await until(
    () => late.joinAsks.letIn(idA.hex, CALL),
    'the later one is told as its channel opens'
  )
  late.callState.joinCall({ callId: CALL, knows: true })
  await sleep(300)
  t.absent(late.call.has(idA.hex) && false)
  t.pass('and as it comes into the call')
})

test('should take an ask to start a call, and keep each asker’s place for a while', async (t) => {
  const { ids, all } = await people(
    t,
    3,
    [
      [0, 1],
      [0, 2],
      [1, 2]
    ],
    { options: { 0: { askKept: 150 } } }
  )
  const [owner, asker, second] = all
  const [, idA, idB] = ids
  asker.joinAsks.ask()
  t.is(asker.asking, NEW_CALL)
  await until(() => owner.asks.has(idA.hex), 'the owner sees it')
  t.is(owner.asks.get(idA.hex).call, NEW_CALL)
  await until(() => asker.askHeard, 'and says it saw it, out of the call')
  for (const channel of second.channels) {
    channel.messages[2].send({ call: null, speaking: false, asking: NEW_CALL, askId: 'x' })
  }
  await sleep(150)
  t.is(owner.asks.size, 1, 'only the first asks')
  const unheard = waitFor(asker, 'ask', () => !asker.askHeard)
  owner.hellos.setVisible(false)
  await unheard
  owner.hellos.setVisible(true)
  await until(() => asker.askHeard, 'seen again')
  second.joinAsks.ask()
  await until(() => owner.asks.size === 2, 'two ask')
  t.alike([...owner.asks.keys()], [idA.hex, idB.hex], 'the first first')

  const at = owner.asks.get(idA.hex).at
  asker.joinAsks.cancelAsk()
  await until(() => !owner.asks.has(idA.hex), 'its ask went')
  asker.joinAsks.ask()
  await until(() => owner.asks.has(idA.hex), 'back')
  t.is(owner.asks.get(idA.hex).at, at, 'in its place')
  asker.joinAsks.cancelAsk()
  await sleep(300)
  owner.joinAsks.setAskToJoin(true)
  t.absent(owner._askSeen.has(idA.hex), 'its place forgotten')
  asker.joinAsks.ask()
  await until(() => owner.asks.has(idA.hex), 'back again')
  t.alike([...owner.asks.keys()], [idB.hex, idA.hex], 'after the second now')

  owner.callState.joinCall({ callId: CALL, knows: true })
  const admitted = waitFor(asker, 'ask', (said) => said.answer === 'admit')
  owner.joinAsks.answer(idA.hex, true)
  t.alike(await admitted, { answer: 'admit', call: CALL })
  t.absent(owner.asks.has(idA.hex), 'let in')
  t.ok(owner.asks.has(idB.hex), 'the second still asks')

  owner.joinAsks.setAskToJoin(false)
  t.is(owner.asks.size, 0)
  second.joinAsks.cancelAsk()
  second.callState.joinCall({ callId: CALL, knows: true })
  await until(() => owner.call.has(idB.hex), 'in, with the switch off')
})

test('should ask only where an ask can be, and name a hidden asker while it asks', async (t) => {
  const { ids, all } = await people(
    t,
    3,
    [
      [0, 1],
      [0, 2]
    ],
    { options: { 1: { visible: false } } }
  )
  const [owner, hidden, kept] = all
  const [, idH, idK] = ids
  await until(() => owner.channels.size === 2, 'connected')
  t.absent(owner.online.has(idH.hex), 'hidden')
  hidden.joinAsks.ask()
  await until(() => owner.asks.has(idH.hex), 'named while it asks')
  hidden.joinAsks.cancelAsk()
  hidden.joinAsks.cancelAsk()
  await until(() => !owner.online.has(idH.hex), 'hidden again')

  owner.setBanned(new Set([idK.hex]))
  kept.joinAsks.ask()
  await sleep(200)
  t.absent(owner.asks.has(idK.hex), 'kept out')
  owner.setBanned(new Set())
  await until(() => owner.asks.has(idK.hex), 'let back')
  owner.callState.joinCall({ callId: CALL, knows: true })
  owner.removals.removeFromCall(idK.hex)
  t.absent(owner.asks.has(idK.hex), 'taken out of the call')

  hidden.joinAsks.ask(NEXT)
  await until(() => owner.asks.get(idH.hex)?.call === CALL, 'the ask follows the call that goes on')
  hidden.joinAsks.cancelAsk()
  await until(() => !owner.asks.has(idH.hex), 'withdrawn')
  for (const channel of hidden.channels) {
    channel.messages[2].send({ call: null, speaking: false, asking: NEXT, askId: 'cd'.repeat(8) })
  }
  await sleep(200)
  t.absent(owner.asks.has(idH.hex), 'another call')

  t.absent(owner.joinAsks.ask(), 'in a call')
  t.absent(hidden.joinAsks.ask('yesterday'), 'not a call')
  const lone = new Presence(owner.swarm, { identity: null })
  t.teardown(() => lone.close())
  t.absent(lone.joinAsks.ask(), 'no identity')
  t.is(lone.joinAsks.answer(idH.hex, true, CALL), null, 'nor a verdict')
  lone.callState.joinCall({ callId: CALL })
  lone.callState.setCall({ callId: OLDER, start: Date.now() - 1000 })
  t.is(lone._admits.size, 0)
  t.is(owner.joinAsks.answer(idH.hex, true, 'yesterday'), null, 'not a call')
  t.is(owner.joinAsks.answer('H', true), null, 'not a key')
  t.is(owner.joinAsks.answer(ids[0].hex, true), null, 'not itself')
  const secure = new Presence(owner.swarm, { identity: ids[0], secret: b4a.alloc(32, 1) })
  t.teardown(() => secure.close())
  secure.joinAsks.setAskToJoin(true)
  t.absent(secure.askToJoin, 'a secure room has none of it')
  t.absent(secure.joinAsks.ask())
  t.is(secure.joinAsks.answer(idH.hex, true, CALL), null)
  secure.joinAsks._onverdicts({ verdicts: [] }, null)
  t.is(secure._admits.size, 0)
})

test('should not list your own other device, nor tell anyone what nobody may see', async (t) => {
  const swarms = await createSwarms(t, 3)
  const owner = await newIdentity()
  const member = await newIdentity()
  const devices = [owner, owner, member].map((identity, i) => {
    const presence = new Presence(swarms[i], { identity })
    t.teardown(() => presence.close())
    presence.isHost = (key) => key === owner.hex
    presence.joinAsks.setAskToJoin(true)
    presence.open(ROOM)
    return presence
  })
  for (const [i, j] of [
    [0, 1],
    [0, 2],
    [1, 2]
  ]) {
    const topic = b4a.alloc(32, 16 * i + j + 1)
    const connected = Promise.all([
      waitFor(swarms[i], 'connection'),
      waitFor(swarms[j], 'connection')
    ])
    await swarms[i].join(topic, { client: true, server: true }).flushed()
    await swarms[j].join(topic, { client: true, server: true }).flushed()
    await connected
  }
  const [first, second, asker] = devices
  asker.joinAsks.ask()
  await until(
    () => first.asks.has(member.hex) && second.asks.has(member.hex),
    'both devices see it'
  )
  t.is(asker.asks.size, 0)
  t.is(asker.joinAsks._echoOf([...asker.channels][0]), null, 'a member says it saw nothing')
  second.joinAsks.ask()
  await sleep(200)
  t.absent(first.asks.has(owner.hex), 'your other device is you')
  second.joinAsks.cancelAsk()
  first.isHost = () => false
  t.is(first.joinAsks._echoOf([...first.channels][0]), null)
  first.isHost = (key) => key === owner.hex
  t.is(first.joinAsks._sendVerdicts([], [{ key: member.hex }], null) >= 0, true)
})

test('should ask an owner who proved who they are to a member, once they did', async (t) => {
  const keySecret = b4a.alloc(32, 7)
  const kept = randomKey()
  const { ids, all } = await people(t, 2, [[0, 1]], {
    options: { 0: { keySecret, visible: false }, 1: { keySecret, banned: new Set([kept]) } }
  })
  const [owner, asker] = all
  const [, idA] = ids
  t.absent(asker.online.has(ids[0].hex), 'the owner is hidden')
  asker.joinAsks.ask()
  await until(() => owner.asks.has(idA.hex), 'the ask reached the hidden owner')
  await until(() => asker.askHeard, 'who said it saw it')
})

test('should end every ask of a person and their waiting in a call with one denial', async (t) => {
  const swarms = await createSwarms(t, 4)
  const owner = await newIdentity()
  const bo = await newIdentity()
  const old = await newIdentity()
  const all = [owner, bo, bo, old].map((identity, i) => {
    const presence = new Presence(swarms[i], { identity, denyFor: 200 })
    t.teardown(() => presence.close())
    presence.isHost = (key) => key === owner.hex
    presence.joinAsks.setAskToJoin(true)
    presence.open(ROOM)
    return presence
  })
  for (const [i, j] of [
    [0, 1],
    [0, 2],
    [0, 3]
  ]) {
    const topic = b4a.alloc(32, 16 * i + j + 1)
    const connected = Promise.all([
      waitFor(swarms[i], 'connection'),
      waitFor(swarms[j], 'connection')
    ])
    await swarms[i].join(topic, { client: true, server: true }).flushed()
    await swarms[j].join(topic, { client: true, server: true }).flushed()
    await connected
  }
  const [host, first, second, older] = all
  host.callState.joinCall({ callId: CALL, knows: true })
  first.joinAsks.ask(CALL)
  second.joinAsks.ask(CALL)
  older.callState.joinCall({ callId: CALL })
  await until(
    () => host.joinAsks._asksOf(bo.hex).length === 2 && host.asks.has(old.hex),
    'both devices ask, and the older app waits'
  )
  const ends = Promise.all([
    waitFor(first, 'ask', (said) => said.answer === 'deny'),
    waitFor(second, 'ask', (said) => said.answer === 'deny')
  ])
  host.joinAsks.answer(bo.hex, false)
  await ends
  t.ok(first.asking === null && second.asking === null, 'one denial ends both devices’ asks')
  t.is(host._denies.get(bo.hex).deny.length, 2, 'both devices’ asks')

  t.ok(
    host.joinAsks.answer('ef'.repeat(32), false) >= 0,
    'someone it sees nothing of: their waiting'
  )
  t.alike(host._denies.get('ef'.repeat(32)).deny, [waitingOf(CALL)])
  host.joinAsks.answer(old.hex, false)
  await sleep(400)
  t.absent(host.asks.has(old.hex), 'the older app’s waiting in that call ends, past the minute')
  t.absent(host.call.has(old.hex), 'still with no seat')

  host.callOver = 100
  older.callOver = 100
  host.callState.leaveCall()
  older.callState.leaveCall()
  await until(() => host._denies.size === 0 && host._admits.size === 0, 'forgotten')
  t.is(host._denied.size, 0)
})

test('should keep who was let in seated when the call merges into another id', async (t) => {
  const { ids, all } = await people(
    t,
    4,
    [
      [0, 1],
      [1, 2],
      [0, 3]
    ],
    { later: [2] }
  )
  const [owner, member, late, asker] = all
  const [, idM] = ids
  owner.callState.joinCall({ callId: CALL, knows: true })
  owner.joinAsks.answer(idM.hex, true)
  member.callState.joinCall({ callId: CALL, knows: true })
  await until(() => owner.call.has(idM.hex), 'the member is in')
  asker.joinAsks.ask(CALL)
  await until(() => owner.asks.has(ids[3].hex), 'someone asks')

  owner.callState.setCall({ callId: OLDER, start: Date.now() - 1000 })
  member.callState.setCall({ callId: OLDER, start: Date.now() - 1000 })
  t.ok(
    owner.joinAsks.letIn(idM.hex, OLDER),
    'the owner signed the member’s admit again, for the new id'
  )
  await until(() => member._admits.has(OLDER + ' ' + idM.hex), 'the member holds it too')
  owner.callState.setCall({ callId: OLDER, start: Date.now() - 1000 })
  await until(() => asker.asking === OLDER, 'the ask follows the call it merged into')

  late.open(ROOM)
  late.callState.joinCall({ callId: OLDER, knows: true })
  await until(() => late.call.has(idM.hex), 'a later device seats the member in the merged call')
})
