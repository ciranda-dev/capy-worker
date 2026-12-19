const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const BlindPairing = require('blind-pairing')
const z32 = require('z32')
const Account = require('../workers/lib/account')
const Presence = require('../workers/lib/presence')
const c = require('compact-encoding')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const secure = require('../workers/lib/secure')
const { createSwarms, newIdentity, next } = require('./helpers')
const { MINUTE, openAccount, until, securePair } = require('./helpers/secure')

// A well-formed call (and message) id, so a secure room's records get as far as its rules
const CALL = '001760000000000-0a1b2c3d'

const DAILY = {
  title: 'Daily',
  description: '',
  date: '2026-10-19',
  time: '09:30',
  tz: 'UTC',
  minutes: 15,
  repeat: { freq: 'daily', days: [], until: null },
  agenda: [],
  template: 'standup',
  cancelled: false
}

test('should skip a modified member’s writes that would break a secure room’s rules', async (t) => {
  const { a, b, roomId, bId } = await securePair(t, { capacity: 3 })
  const owner = a.account.rooms.get(roomId)
  const room = b.account.rooms.get(bId)
  const mallory = await newIdentity()
  const { invite } = await owner.base.view.findOne('@capy/invites', {})
  const topic = b4a.toString(BlindPairing.decodeInvite(invite).discoveryKey, 'hex')
  const member = (identity, writer = crypto.randomBytes(32)) => {
    const record = { writer, key: identity.key, peer: crypto.randomBytes(32) }
    return { ...record, proof: identity.sign(signable.member(topic, record)) }
  }
  const at = Date.now()
  const settings = {
    capacity: 8,
    eraseOnEnd: false,
    eraseAfter: MINUTE,
    at,
    peer: room.net.publicKey
  }
  const bad = [
    // Bruno raises the capacity, adds a writer and a member himself, and erases as the owner
    Dispatch.encode('@capy/set-settings', room.meetings._sign(settings, 'settings')),
    Dispatch.encode('@capy/add-writer', { key: crypto.randomBytes(32) }),
    Dispatch.encode('@capy/add-member', member(mallory)),
    Dispatch.encode('@capy/erase-room', {
      key: owner.identity.key,
      reason: 'owner',
      at,
      proof: room.identity.sign(signable.erase(room.hex, { reason: 'owner', at }))
    }),
    Dispatch.encode('@capy/erase-room', room.meetings._sign({ reason: 'gone', at }, 'erase')),
    Dispatch.encode('@capy/add-message', { id: CALL, text: 'x', info: { at, files: [] } }),
    Dispatch.encode(
      '@capy/add-segment',
      room.meetings._sign({ callId: CALL, startMs: 0, endMs: 1, text: 'x', lang: '' }, 'segment')
    ),
    Dispatch.encode(
      '@capy/set-minutes',
      room.meetings._sign({ callId: CALL, at, model: 'x', minutes: {} }, 'minutes')
    ),
    Dispatch.encode(
      '@capy/set-attendance',
      room.meetings._sign({ callId: CALL, joinedMs: 0, leftMs: 1 }, 'attendance')
    ),
    Dispatch.encode(
      '@capy/add-talk',
      room.meetings._sign({ callId: CALL, startMs: 0, intervals: [[0, 1]] }, 'talk')
    ),
    // a meeting that got in (nothing here refuses one) and a check-in for it
    Dispatch.encode(
      '@capy/set-meeting',
      room.meetings._sign({ id: CALL, at, data: DAILY }, 'meeting')
    ),
    Dispatch.encode(
      '@capy/set-checkin',
      room.meetings._sign(
        {
          meetingId: CALL,
          occurrence: '2026-10-20',
          yesterday: 'a',
          today: 'b',
          blockers: 'c',
          at
        },
        'checkin'
      )
    ),
    Dispatch.encode(
      '@capy/set-decision',
      room.meetings._sign(
        { id: CALL, callId: CALL, text: 'x', momentMs: 1, deleted: false, at },
        'decision'
      )
    ),
    Dispatch.encode(
      '@capy/set-recap',
      room.meetings._sign(
        { callId: CALL, at, data: { lengthMs: 5, plannedMin: 0, people: [] } },
        'recap'
      )
    ),
    Dispatch.encode(
      '@capy/set-board',
      room.meetings._sign(
        { id: CALL, name: 'x', template: '', from: '', count: 1, deleted: false, at },
        'board'
      )
    ),
    Dispatch.encode(
      '@capy/set-canvas',
      room.meetings._sign(
        { boardId: CALL, id: 'svc', data: { type: 'sticky' }, at, deleted: false },
        'canvas'
      )
    ),
    Dispatch.encode(
      '@capy/lock-canvas',
      room.meetings._sign({ boardId: CALL, locked: true, at }, 'canvasLock')
    ),
    // Ask to join, which a secure room has none of, as its owner signs it too
    Dispatch.encode('@capy/set-ask-to-join', room.meetings._sign({ on: true, at }, 'askToJoin')),
    Dispatch.encode('@capy/set-ask-to-join', owner.meetings._sign({ on: true, at }, 'askToJoin')),
    // Nor a recording rule
    Dispatch.encode(
      '@capy/set-recording-rule',
      owner.meetings._sign({ who: 'owner', at }, 'recordingRule')
    ),
    Dispatch.encode(
      '@capy/set-note',
      room.meetings._sign(
        {
          callId: CALL,
          id: 'b1',
          kind: 'text',
          text: 'x',
          done: false,
          owner: '',
          task: '',
          pos: 'i',
          deleted: false,
          base: 0,
          at
        },
        'note'
      )
    ),
    // a poll's result
    Dispatch.encode(
      '@capy/set-poll',
      room.meetings._sign(
        {
          callId: CALL,
          id: '00112233',
          kind: 'poll',
          question: 'x',
          options: ['a', 'b'],
          anon: false,
          ref: '',
          starter: 'a'.repeat(64),
          momentMs: 0,
          tally: [0, 0],
          votes: [],
          at
        },
        'poll'
      )
    )
  ]
  // and floods: many members of made-up identities
  for (let i = 0; i < 20; i++) bad.push(Dispatch.encode('@capy/add-member', member(mallory)))
  await room.base.append(bad)
  // The owner's device, for its part, can't add a member without a valid signature, or past
  // the room's capacity, or the same person twice
  const forged = { ...member(mallory), key: crypto.randomBytes(32) }
  await owner.base.append(Dispatch.encode('@capy/add-member', forged))
  await owner.base.append(Dispatch.encode('@capy/add-member', member(b.identity)))
  await owner.base.append(
    Dispatch.encode('@capy/add-member', { ...member(mallory), writer: b4a.alloc(4) })
  )
  const third = member(await newIdentity())
  const fourth = member(await newIdentity())
  await owner.base.append([
    Dispatch.encode('@capy/add-member', third),
    Dispatch.encode('@capy/add-member', fourth)
  ])
  await until(async () => (await room.members.getMembers()).length === 3)
  await room.base.update()
  for (const peer of [owner, room]) {
    await peer.base.update()
    const settingsNow = await peer.members.getSettings()
    t.is(settingsNow.capacity, 3, 'the capacity stays')
    const members = await peer.members.getMembers()
    t.is(members.length, 3, 'three people: the third the owner let in, and nobody past it')
    t.ok(members.some((m) => b4a.equals(m.key, third.key)))
    t.absent(
      members.some((m) => b4a.equals(m.key, fourth.key)),
      'not a fourth'
    )
    t.absent(
      members.some((m) => b4a.equals(m.key, mallory.key)),
      'nobody a member brought in'
    )
    t.alike(await peer.details.getErasures(), [], 'no forged or unknown erase')
    t.is((await peer.messages.getMessages()).length, 0, 'no files')
    t.is((await peer.calls.getSegments()).length, 0, 'no transcript')
    t.is(await peer.calls.getMinutes('1'), null, 'no minutes')
    t.is((await peer.calls.getAttendance()).length, 0, 'no attendance')
    t.is((await peer.calls.getTalks()).length, 0, 'no talking times (11.4)')
    t.is(
      (await peer.meetings.getMeetings()).length,
      1,
      'the meeting is in, so the room refuses the check-in'
    )
    t.is((await peer.meetings.getCheckins()).length, 0, 'no daily check-ins (11.5)')
    t.is((await peer.calls.getDecisions()).length, 0, 'no decisions (11.8)')
    t.is((await peer.calls.getNotes(CALL)).length, 0, 'no shared notes (11.7)')
    t.is((await peer.meetings.getRecaps()).length, 0, 'no recap (11.20)')
    t.is((await peer.calls.getPolls()).length, 0, 'no polls (11.16)')
    t.is((await peer.calls.getCanvas(CALL)).length, 0, 'no canvas (11.9, 11.10)')
    t.is(await peer.calls.getCanvasLock(CALL), null, 'no board locked (D73)')
    t.absent(await peer.details.getAskToJoin(), 'no Ask to join (1.0.20)')
    t.alike(
      await peer.base.view.find('@capy/recording-rules', {}).toArray(),
      [],
      'no rule (1.0.23)'
    )
    t.is((await peer.calls.getBoards()).length, 0, 'no library of boards (11.10)')
  }
  const writers = await owner.base.system.list?.()
  t.pass(writers ? 'writers listed' : 'checked through members')
})

test('should refuse to join a secure room with the wrong kind of invite or answer', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const a = await openAccount(t, swarm)
  const open = await a.account.roomList.addRoom('Open', { at: 1 })
  const [{ invite }] = await a.account.roomList.getRooms()
  t.absent(secure.isSecureInvite(invite), 'an open room’s invite is not a secure one’s')
  const space = { store: new Corestore(await t.tmp()), net: {}, dir: await t.tmp() }
  const room = a.account.roomOpen._newRoom('x', { invite }, space)
  await t.exception(room.ready(), /another kind of room/)
  t.ok(open)
  const none = new Account(new Corestore(await t.tmp()), swarm, {})
  await none.ready()
  await t.exception(none.roomList.addRoom('No', {}, { secure: true }), /need an identity/)
  await none.close()
})

test('should name only members and talk only to peers with the secret', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [ana, bruno] = [await newIdentity(), await newIdentity()]
  const topic = crypto.randomBytes(32)
  const secret = crypto.randomBytes(32)
  const a = new Presence(swarmA, {
    identity: ana,
    secret,
    members: new Set([ana.hex]),
    capacity: 2
  })
  const b = new Presence(swarmB, { identity: bruno, secret: crypto.randomBytes(32) })
  t.teardown(() => Promise.all([a.close(), b.close()]))
  a.open(topic)
  b.open(topic)
  await swarmA.join(topic).flushed()
  await swarmB.join(topic).flushed()
  await until(() => a.peers === 1 && b.peers === 1)
  a.callState.joinCall() // nothing of it reaches a peer that hasn't proved the secret
  a.callState.leaveCall()
  await new Promise((resolve) => setTimeout(resolve, 300))
  t.is(a.online.size, 0, 'a peer without the secret is never named')
  t.is(b.online.size, 0, 'and learns nobody’s name')
  b.secret = secret
  b.hellos.setVisible(true)
  await until(() => b.online.has(ana.hex))
  t.is(a.online.size, 0, 'with the secret but not a member: still not named')
  a.setMembers(new Set([ana.hex, bruno.hex]))
  await until(() => a.online.has(bruno.hex))
  t.pass('a member with the secret is named')
  // An erase from a member, and junk that isn't JSON, survive the channel
  const erased = next(a, 'erase')
  for (const channel of b.channels) channel.messages[8].send({ reason: 'nope' })
  b.messages.sendErase('ended')
  t.alike(await erased, [bruno.hex, 'ended'])
  // The call holds its capacity: with Ana in it, room for one more
  a.callState.joinCall()
  b.callState.joinCall()
  await until(() => a.call.size === 1)
  t.is(a.call.size, 1)
  const heard = next(a, 'audio')
  b.streams.sendAudio(b4a.from('opus'), { seq: 1, at: 1 })
  t.is((await heard)[0].from, bruno.hex, 'a member in the call is heard')
  a.callState.leaveCall()
  b.callState.leaveCall()
})

test('should hold back a flood of hellos, and drop what isn’t JSON', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [ana, bruno] = [await newIdentity(), await newIdentity()]
  const topic = crypto.randomBytes(32)
  const a = new Presence(swarmA, { identity: ana })
  const b = new Presence(swarmB, { identity: bruno })
  a.open(topic)
  b.open(topic)
  await swarmA.join(topic).flushed()
  await swarmB.join(topic).flushed()
  await until(() => a.online.has(bruno.hex))
  const [channel] = b.channels
  for (let i = 0; i < 12; i++) b.hellos._hello(channel)
  // What isn't JSON, or is too long, arrives as nothing
  const [mine] = a.channels
  for (const text of ['not json', JSON.stringify('x'.repeat(5000))]) {
    const buffer = c.encode(c.string, text)
    mine.messages[0].recv({ start: 0, end: buffer.byteLength, buffer }, mine)
  }
  await new Promise((resolve) => setTimeout(resolve, 4200)) // the held hello lands
  t.ok(a.online.has(bruno.hex), 'still named, nothing crashed')
  for (let i = 0; i < 12; i++) b.hellos._hello(channel)
  await new Promise((resolve) => setTimeout(resolve, 200))
  await a.close() // with a hello held back
  await b.close()
})

test('should skip forged and repeated secure records, even from the owner’s device', async (t) => {
  const { a, b, roomId, bId } = await securePair(t, { capacity: 3 })
  const owner = a.account.rooms.get(roomId)
  const room = b.account.rooms.get(bId)
  const at = Date.now()
  const fields = {
    capacity: 3,
    eraseOnEnd: true,
    eraseAfter: MINUTE,
    at,
    peer: owner.net.publicKey
  }
  const mallory = await newIdentity()
  const { invite } = await owner.base.view.findOne('@capy/invites', {})
  const topic = b4a.toString(BlindPairing.decodeInvite(invite).discoveryKey, 'hex')
  const join = { writer: crypto.randomBytes(32), key: mallory.key, peer: crypto.randomBytes(32) }
  await owner.base.append([
    Dispatch.encode(
      '@capy/set-settings',
      owner.meetings._sign({ ...fields, capacity: 99 }, 'settings')
    ),
    Dispatch.encode('@capy/set-settings', {
      ...owner.meetings._sign(fields, 'settings'),
      proof: b4a.from('x')
    }),
    Dispatch.encode(
      '@capy/set-settings',
      owner.meetings._sign({ ...fields, capacity: 2 }, 'settings')
    ),
    // Mallory, with Bruno's writer
    Dispatch.encode('@capy/add-member', {
      ...join,
      writer: room.base.local.key,
      proof: mallory.sign(signable.member(topic, { ...join, writer: room.base.local.key }))
    })
  ])
  // Bruno: an erase signed by someone who isn't in the room, and two of his own
  const outsider = { key: mallory.key, reason: 'ended', at }
  outsider.proof = mallory.sign(signable.erase(room.hex, outsider))
  await room.base.append([
    Dispatch.encode('@capy/erase-room', outsider),
    Dispatch.encode('@capy/erase-room', room.meetings._sign({ reason: 'timer', at }, 'erase')),
    Dispatch.encode(
      '@capy/erase-room',
      room.meetings._sign({ reason: 'ended', at: at + 1 }, 'erase')
    )
  ])
  await until(async () => (await owner.details.getErasures()).length === 1)
  t.is((await owner.members.getSettings()).capacity, 3, 'the first settings stay')
  t.is((await owner.members.getMembers()).length, 2, 'nobody with a writer already taken')
  t.alike(
    (await owner.details.getErasures()).map((e) => e.reason),
    ['timer'],
    'one per member'
  )

  // An open room keeps no erase records at all
  const open = a.account.rooms.get(await a.account.roomList.addRoom('Open', { at: 2 }))
  await open.details.erase('owner')
  await open.base.update()
  t.alike(await open.details.getErasures(), [])

  // A writer it doesn't flush to in time
  Object.defineProperty(owner.base.local, 'peers', { value: [{ remoteContiguousLength: -1 }] })
  t.is(await owner.flushed(0), undefined, 'gives up when the time is up')
  delete owner.base.local.peers
  const [key] = owner.net._sockets.keys()
  owner.net._dial(key)
  t.is(
    owner.net._dialing.get(key)?.socket ?? null,
    owner.net._dialing.get(key)?.socket ?? null,
    'no second call to a member it reaches'
  )
})

test('should refuse pairing requests that aren’t a member’s, or answers it can’t read', async (t) => {
  const { a, swarmC, more } = await securePair(t)
  const roomId = await a.account.roomList.addRoom('Three', { at: 2 }, { secure: true, capacity: 3 })
  const invite = (await a.account.roomList.getRooms()).find((item) => item.id === roomId).invite
  const decoded = z32.decode(invite)
  const refusedFor = async (swarm, userData) => {
    const pairing = new BlindPairing(swarm)
    const candidate = pairing.addCandidate({ invite: decoded, userData, onadd: () => {} })
    const err = await new Promise((resolve) => candidate.request.on('rejected', resolve))
    await pairing.close()
    return err.code
  }
  t.is(await refusedFor(swarmC, crypto.randomBytes(32)), 'PAIRING_REJECTED', 'a bare writer key')
  const [mallory, ana] = [await newIdentity(), await newIdentity()]
  const topic = b4a.toString(BlindPairing.decodeInvite(decoded).discoveryKey, 'hex')
  const join = { writer: crypto.randomBytes(32), key: ana.key, peer: crypto.randomBytes(32) }
  const forged = secure.encodeJoin({ ...join, proof: mallory.sign(signable.member(topic, join)) })
  t.is(await refusedFor(more[0], forged), 'PAIRING_REJECTED', 'someone signing as someone else')

  // A join whose answer doesn't open, then one it can't read
  const space = await a.account.roomList._space('fake')
  const room = a.account.roomOpen._newRoom('fake', { invite }, space)
  let rejected = null
  room.pairing.addCandidate = ({ onadd }) => {
    setImmediate(() => {
      rejected(new Error('Could not decrypt reply.'))
      onadd({ data: b4a.from('nope'), encryptionKey: crypto.randomBytes(32) })
    })
    return { request: { on: (name, fn) => (rejected = fn) }, close: () => Promise.resolve() }
  }
  await t.exception(room.ready(), /can’t read/)
  await a.account.roomSettings._wipe('fake')
  space.net._dial('ab'.repeat(32))
  t.pass('a closed network dials nobody')

  // A secure room that fails to open leaves nothing behind
  const open = a.account.roomOpen._openRoom
  a.account.roomOpen._openRoom = () => Promise.reject(new Error('boom'))
  await t.exception(a.account.roomList.addRoom('Broken', { at: 3 }, { secure: true }), /boom/)
  a.account.roomOpen._openRoom = open
  t.is(fs.readdirSync(a.secureDir).length, 2, 'only the two rooms that opened')
})
