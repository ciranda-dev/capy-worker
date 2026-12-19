const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const BlindPairing = require('blind-pairing')
const Autobase = require('autobase')
const z32 = require('z32')
const Room = require('../workers/lib/room')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { MAX_AT } = require('../workers/lib/tasks')
const { MAX_POLLS, MAX_POLLS_PER_WRITER } = require('../workers/lib/poll')
const { MAX_OP, record, replaces, nextAt, latestId } = require('../workers/lib/checks')
const { createSwarms, newIdentity } = require('./helpers')
const { CALL_ID, openRoom, pair, attack, untilText, until } = require('./helpers/attacks')

function signed(route, kind, roomKey, identity, fields) {
  const data = { ...fields, key: identity.key }
  const what = kind === 'profile' ? signable.profile(data) : signable[kind](roomKey, data)
  data.proof = identity.sign(what)
  return Dispatch.encode(route, data)
}

// A writer of the attacker's own in the room, the way a modified app makes one: it only needs
// the room's keys, which every member holds, and a member's add-writer
class Ghost extends Room {
  constructor(store, swarm, room, identity) {
    super(store, swarm, { invite: room.invite, identity })
    this._keys = { key: room.base.key, encryptionKey: room.base.encryptionKey }
  }

  _pair() {
    return Promise.resolve(this._keys)
  }
}

// Resolves true once the room has signed its history up to `length`, false after `ms`
async function signs(room, length, ms = 10000) {
  const deadline = Date.now() + ms
  while (room.base.signedLength < length) {
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return true
}

// One writes, and the other has it
async function exchange(from, to, text, at) {
  await from.messages.addMessage(text, { at })
  await untilText(to, text)
}

test("should keep a member from taking over, cutting, replaying or flooding someone's decisions (11.8)", async (t) => {
  const { a, b, idA, idB } = await pair(t)
  await a.calls.setDecision({
    id: '001760000300001-0000000a',
    callId: CALL_ID,
    text: 'We ship Friday',
    momentMs: 4000,
    deleted: false,
    at: 10
  })
  await until(b, async () => (await b.calls.getDecisions()).length > 0)
  const [original] = await b.calls.getDecisions()

  const own = (fields) => {
    const data = { deleted: false, at: 20, ...fields, key: idB.key }
    data.proof = idB.sign(signable.decision(b.hex, data))
    return Dispatch.encode('@capy/set-decision', data)
  }
  const mine = '001760000300002-0000000b'
  const text = await attack(
    b,
    // B writing over A's: A's key with B's signature, A's own record cut and changed, B's key
    // on A's id, and a copy of the real one
    Dispatch.encode('@capy/set-decision', {
      ...original,
      text: 'We never ship',
      proof: idB.sign(signable.decision(b.hex, { ...original, text: 'We never ship' }))
    }),
    Dispatch.encode('@capy/set-decision', { ...original, text: 'cut\nlines' }),
    Dispatch.encode('@capy/set-decision', { ...original, deleted: true, text: '', at: 99 }),
    own({ id: original.id, callId: CALL_ID, text: 'B’s now', momentMs: 4000 }),
    Dispatch.encode('@capy/set-decision', original),
    // B's own, signed, but no app writes them
    own({ id: mine, callId: CALL_ID, text: 'x'.repeat(301), momentMs: 1 }),
    own({ id: mine, callId: CALL_ID, text: 'a\nb', momentMs: 1 }),
    own({ id: mine, callId: CALL_ID, text: '', momentMs: 21600001 }),
    own({ id: mine, callId: 'zzz', text: '', momentMs: 1 }),
    own({ id: 'nope', callId: CALL_ID, text: '', momentMs: 1 }),
    own({ id: mine, callId: CALL_ID, text: 'gone but spoken', momentMs: 1, deleted: true }),
    own({ id: mine, callId: CALL_ID, text: 'what B decided', momentMs: 1 })
  )
  await untilText(a, text)
  for (const room of [a, b]) {
    const decisions = await room.calls.getDecisions()
    t.alike(
      decisions.map((one) => [one.text, b4a.toString(one.key, 'hex')]).sort(),
      [
        ['We ship Friday', idA.hex],
        ['what B decided', idB.hex]
      ].sort(),
      'each in their own name, as they wrote it'
    )
  }

  // A decision is signed for one room: written into another, it counts for nothing
  const { a: c, b: d } = await pair(t)
  const text2 = await attack(d, Dispatch.encode('@capy/set-decision', original))
  await untilText(c, text2)
  t.is((await c.calls.getDecisions()).length, 0)
  t.is((await d.calls.getDecisions()).length, 0)
})

test("should keep a member from forging, replaying or flooding a call's poll results (11.16)", async (t) => {
  const { a, b, idA, idB } = await pair(t)
  const result = (fields = {}) => ({
    callId: CALL_ID,
    id: '00112233aabbccdd',
    kind: 'poll',
    question: 'Ship on Friday?',
    options: ['Yes', 'No'],
    anon: false,
    ref: '',
    starter: idA.hex,
    momentMs: 1000,
    tally: [1, 1],
    votes: [
      [idA.hex, 0],
      [idB.hex, 1]
    ],
    at: 10,
    ...fields
  })
  await a.calls.setPoll(result())
  await until(b, async () => (await b.calls.getPolls()).length > 0)
  const [original] = await b.calls.getPolls()
  const own = (fields) => {
    const data = { ...result(), ...fields, key: idB.key }
    data.proof = idB.sign(signable.poll(b.hex, data))
    return Dispatch.encode('@capy/set-poll', data)
  }
  const text = await attack(
    b,
    // the first copy of an id is the poll's: B's other numbers on it change nothing
    own({
      tally: [2, 0],
      votes: [
        [idA.hex, 0],
        [idB.hex, 0]
      ]
    }),
    // A's key with B's signature, a copy cut and changed
    Dispatch.encode('@capy/set-poll', {
      ...original,
      question: 'Never',
      proof: idB.sign(signable.poll(b.hex, { ...original, question: 'Never' }))
    }),
    Dispatch.encode('@capy/set-poll', { ...original, question: 'cut\nlines', id: 'ffffffff' }),
    // signed, but no app writes them
    own({ id: '11111111', tally: [0, 5] }),
    own({
      id: '11111111',
      tally: [1, 1],
      votes: [
        [idB.hex, 0],
        [idB.hex, 1]
      ]
    }),
    own({ id: '11111111', anon: true }),
    own({ id: '11111111', kind: 'poker' }),
    own({ id: '11111111', options: ['a'] }),
    own({ id: '11111111', question: '' }),
    own({ id: 'zz' }),
    own({ id: '11111111', callId: 'zzz' }),
    own({ id: '11111111', momentMs: 8 * 24 * 3600 * 1000 }),
    own({ id: '11111111', at: Number.MAX_SAFE_INTEGER }),
    // a real one of B's, in its own name
    own({ id: '22222222', question: 'Lunch?', tally: [0, 1], votes: [[idB.hex, 1]] })
  )
  await untilText(a, text)
  for (const room of [a, b]) {
    const polls = await room.calls.getPolls()
    t.alike(
      polls.map((poll) => [poll.id, poll.question, b4a.toString(poll.key, 'hex')]).sort(),
      [
        ['00112233aabbccdd', 'Ship on Friday?', idA.hex],
        ['22222222', 'Lunch?', idB.hex]
      ].sort(),
      'each in their own name, as they wrote it'
    )
  }

  // A device writes only so many for one call, and a call keeps only so many
  const many = []
  for (let i = 0; i < MAX_POLLS_PER_WRITER + 20; i++) {
    many.push(own({ id: (0x30000000 + i).toString(16), tally: [0, 0], votes: [] }))
  }
  const flooded = await attack(b, ...many)
  await untilText(a, flooded)
  for (const room of [a, b]) {
    const mine = (await room.calls.getPolls()).filter((poll) => b4a.equals(poll.key, idB.key))
    t.is(mine.length, MAX_POLLS_PER_WRITER, 'a bounded number a device writes')
  }
  const rest = []
  for (let i = 0; i < MAX_POLLS + 20; i++) {
    const data = result({ id: (0x40000000 + i).toString(16), tally: [0, 0], votes: [] })
    data.key = idA.key
    data.proof = idA.sign(signable.poll(a.hex, data))
    rest.push(Dispatch.encode('@capy/set-poll', data))
  }
  await a.base.append(rest)
  const done = await attack(a, ...[])
  await untilText(b, done)
  for (const room of [a, b]) {
    t.is((await room.calls.getPolls()).length, MAX_POLLS, 'and a call holds so many')
  }

  // Signed for one room: written into another, it counts for nothing
  const { a: c, b: d } = await pair(t)
  const text2 = await attack(d, Dispatch.encode('@capy/set-poll', original))
  await untilText(c, text2)
  t.is((await c.calls.getPolls()).length, 0)
  t.is((await d.calls.getPolls()).length, 0)
})

test("should keep a clip's pieces where its author put them", async (t) => {
  const { a, b } = await pair(t)
  const clipId = await a.clips.addClip({ at: 9 })
  await a.clips.addFragment(clipId, b4a.from('the real first piece'))
  await a.clips.endClip(clipId)
  await untilText(b, 'Video message')
  const theirs = await b.clips.addClip({ at: 10 })
  const piece = (await b.clips.getClip(clipId)).fragments[0]
  // A's own app writing a piece's id again: the first one stays
  await a.base.append(
    Dispatch.encode('@capy/add-video', {
      id: clipId + '/000000',
      blob: { ...piece.blob, byteLength: 1 },
      info: { clip: clipId, fragIdx: 0 }
    })
  )
  // B names its own clip, but the id of A's first piece; and a piece with no blob
  const text = await attack(
    b,
    Dispatch.encode('@capy/add-video', {
      id: clipId + '/000000',
      blob: piece.blob,
      info: { clip: theirs, fragIdx: 0 }
    }),
    Dispatch.encode('@capy/add-video', {
      id: theirs + '/000001',
      blob: { key: 'nope' },
      info: { clip: theirs, fragIdx: 1 }
    })
  )
  await untilText(a, text)
  for (const room of [a, b]) {
    const clip = await room.clips.getClip(clipId)
    t.is(clip.fragments.length, 1)
    t.alike(clip.fragments[0].blob, piece.blob, "A's piece, as A wrote it")
    t.ok(clip.done)
    t.is((await room.clips.getClip(theirs)).fragments.length, 0, 'nothing broken in theirs')
  }
})

test('should let the next honest change win over one signed far ahead', async (t) => {
  const { a, b, idB } = await pair(t)
  const id = await a.messages.addMessage('pin me', { at: 11 })
  await untilText(b, 'pin me')
  const element = { boardId: CALL_ID, id: 'svc', data: { x: 1 }, deleted: false }
  // B signs changes at the latest time there is, and one past it
  const text = await attack(
    b,
    signed('@capy/set-pin', 'pin', b.hex, idB, { id, pinned: true, at: MAX_AT }),
    signed('@capy/set-minutes', 'minutes', b.hex, idB, {
      callId: CALL_ID,
      at: MAX_AT,
      model: 'x',
      minutes: { title: 'Frozen' }
    }),
    signed('@capy/set-canvas', 'canvas', b.hex, idB, { ...element, at: MAX_AT }),
    signed('@capy/set-pin', 'pin', b.hex, idB, { id, pinned: false, at: MAX_AT + 1 })
  )
  await untilText(a, text)
  t.is((await a.messages.getPins()).length, 1, 'pinned at the end of time')
  t.is((await a.calls.getMinutes(CALL_ID)).minutes.title, 'Frozen')
  // A changes each of them again, from its own clock
  await a.messages.setPin(id, false)
  await a.calls.setMinutes({ callId: CALL_ID, model: 'm', minutes: { title: 'The real minutes' } })
  await a.calls.setCanvas(CALL_ID, [{ id: 'svc', data: { x: 2 }, at: Date.now(), deleted: false }])
  const done = await attack(a)
  await untilText(b, done)
  for (const room of [a, b]) {
    t.is((await room.messages.getPins()).length, 0, 'unpinned for everyone')
    t.is((await room.calls.getMinutes(CALL_ID)).minutes.title, 'The real minutes')
    t.is((await room.calls.getCanvas(CALL_ID))[0].data.x, 2, 'the board moves on')
  }
})

test('should wait to show a message dated far ahead', async (t) => {
  const { a, b, idB } = await pair(t)
  const ahead = String(Date.now() + 365 * 86400000).padStart(15, '0') + '-0a0b0c0d'
  const text = await attack(
    b,
    Dispatch.encode('@capy/add-message', {
      id: ahead,
      text: 'always last',
      info: { at: 1 },
      proof: idB.sign(signable.message(b.hex, ahead, 'always last'))
    })
  )
  await untilText(a, text)
  t.ok(await a.getMessage(ahead), 'it is in the room')
  t.absent(
    (await a.messages.getMessages()).some((m) => m.id === ahead),
    'but not shown until its time'
  )
  t.absent(
    (await a.messages.getMessages({ before: ahead + 'z' })).some((m) => m.id === ahead),
    'nor paging back from it'
  )
  t.ok(latestId() < ahead)
})

test('should refuse a pairing request that names no writer key, and keep the room', async (t) => {
  const { a, swarmC } = await pair(t)
  // A modified app asks with the room's invite, but what it says is its writer isn't a key:
  // letting it in would hand it the room's keys for nothing it could write with
  const pairing = new BlindPairing(swarmC)
  t.teardown(() => pairing.close())
  const invite = z32.decode(a.invite)
  const answer = await new Promise((resolve) => {
    const candidate = pairing.addCandidate({
      invite,
      userData: b4a.alloc(5),
      onadd: () => resolve('let in')
    })
    candidate.request.on('rejected', (err) => resolve(err.code))
  })
  t.is(answer, 'PAIRING_REJECTED')
  await a.messages.addMessage('the room goes on', { at: 12 })
  t.ok((await a.messages.getMessages()).some((m) => m.text === 'the room goes on'))
})

test('should keep signing the room after a member adds writers that go away', async (t) => {
  const swarms = await createSwarms(t, 6)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = await openRoom(t, swarms[0], { identity: idA })
  await a.people.setOwner()
  const b = await openRoom(t, swarms[1], { invite: a.invite, identity: idB })
  // B adds five writers nobody holds, and three it holds, which sign a claim with B's identity
  // and then go offline. As indexers, they'd be a quorum that never signs again
  for (let i = 0; i < 5; i++) {
    await b.base.append(Dispatch.encode('@capy/add-writer', { key: crypto.randomBytes(32) }))
  }
  const ghosts = []
  for (const swarm of swarms.slice(2, 5)) {
    const store = new Corestore(await t.tmp())
    swarm.on('connection', (connection) => {
      connection.on('error', () => {})
      if (!store.closing) store.replicate(connection)
    })
    const local = Autobase.getLocalCore(store)
    await local.ready()
    await b.base.append(Dispatch.encode('@capy/add-writer', { key: local.key }))
    await local.close()
    const ghost = new Ghost(store, swarm, a, idB)
    t.teardown(() => store.close())
    await ghost.ready()
    await ghost.members.claim(crypto.randomBytes(32), 1)
    ghosts.push(ghost)
  }
  const text = await attack(b)
  await untilText(a, text)
  for (const ghost of ghosts) await ghost.close()

  // A's new device comes in by invite, says it's A's with its claim, and both write
  const c = await openRoom(t, swarms[5], { invite: a.invite, identity: idA })
  t.ok(c.base.writable)
  await c.members.claim(crypto.randomBytes(32), 1)
  await exchange(c, a, 'from the new device', 20)
  await exchange(a, c, 'from the first one', 21)
  await untilText(b, 'from the first one')
  const written = Math.max(a.base.length, c.base.length)

  // Only the owner's devices index the room, so it goes on signing with the ghosts gone: what
  // was written gets signed once more is written after it
  // (a base rebooting for its new indexers has no system for that moment)
  for (const room of [a, b]) {
    while (!room.base.system) await new Promise((resolve) => setTimeout(resolve, 50))
  }
  const indexers = (room) => room.base.system.indexers.map((i) => b4a.toString(i.key, 'hex'))
  t.alike(indexers(a).sort(), [a.hex, b4a.toString(c.base.local.key, 'hex')].sort())
  t.alike(indexers(b).sort(), indexers(a).sort(), 'the same on every peer')
  await exchange(c, a, 'and on', 22)
  await exchange(a, c, 'and on again', 23)
  t.ok(await signs(a, written), 'A signs what came after the ghosts left')
  t.ok(await signs(c, written), 'and so does the new device')
  t.ok(await signs(b, written), 'and B sees it signed')
})

test('should skip a block bigger than any operation, and records out of bounds', async (t) => {
  const { a, b, idB } = await pair(t)
  const big = Dispatch.encode('@capy/add-message', {
    id: '000000000000013-0a0b0c0d',
    text: 'big',
    info: { pad: 'x'.repeat(MAX_OP) }
  })
  t.ok(big.byteLength > MAX_OP)
  const text = await attack(
    b,
    big,
    signed('@capy/set-profile', 'profile', null, idB, {
      name: 'Ana\n0\nOwner',
      look: 0,
      status: '',
      at: 1
    }),
    signed('@capy/set-profile', 'profile', null, idB, {
      name: 'Later',
      look: 0,
      status: '',
      at: MAX_AT + 1
    }),
    Dispatch.encode('@capy/add-writer', { key: b4a.alloc(0) }),
    signed('@capy/set-receipt', 'receipt', b.hex, idB, { until: 'a\nb', at: 1 }),
    signed('@capy/set-attendance', 'attendance', b.hex, idB, {
      callId: CALL_ID,
      joinedMs: 10,
      leftMs: 5
    })
  )
  await untilText(a, text)
  t.absent(await a.getMessage('000000000000013-0a0b0c0d'))
  t.absent(await a.people.getProfile(idB.key))
  t.absent(await a.people.getReceipt(idB.key))
  t.is((await a.calls.getAttendance()).length, 0)
})

test('should order changes the same on every peer, and write the next one after', (t) => {
  const key = (n) => b4a.alloc(32, n)
  t.ok(replaces(null, { at: 1 }))
  t.ok(replaces({ at: 1 }, { at: 2 }))
  t.absent(replaces({ at: 2 }, { at: 1 }))
  t.ok(replaces({ at: 2, key: key(1) }, { at: 2, key: key(2) }), 'a tie: the later in the log')
  t.absent(replaces({ at: 2, key: key(2) }, { at: 2, key: key(1) }, { keyTie: true }))
  t.ok(replaces({ at: MAX_AT, key: key(2) }, { at: MAX_AT, key: key(1) }, { keyTie: true }))
  t.is(nextAt(null, 5), 5)
  t.is(nextAt({ at: 9 }, 5), 10)
  t.is(nextAt({ at: MAX_AT }, 5), MAX_AT)
  t.absent(record.video({ id: 'x', info: null }))
  t.absent(record.video({ id: 'x', info: { clip: '000000000000001-0a0b0c0d', fragIdx: -1 } }))
})
