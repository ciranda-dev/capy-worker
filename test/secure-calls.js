const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const crypto = require('hypercore-crypto')
const BlindPairing = require('blind-pairing')
const z32 = require('z32')
const Presence = require('../workers/lib/presence')
const { signable } = require('../workers/lib/identity')
const secure = require('../workers/lib/secure')
const { createSwarms, newIdentity, next } = require('./helpers')
const { openAccount, restart, until, securePair } = require('./helpers/secure')

test(
  'should mark safety codes, hold the call’s capacity and erase both rooms when it ends',
  { timeout: 120000 },
  async (t) => {
    const { a, b, roomId, bId } = await securePair(t)
    const room = a.account.rooms.get(roomId)
    const dirA = path.join(a.secureDir, roomId)
    const dirB = path.join(b.secureDir, bId)

    const [, members] = await next(a.account, 'members', (id, list) => list.length === 2)
    const bruno = members.find((member) => !member.me)
    t.is(bruno.safety, secure.safetyCode(a.identity.hex, b.identity.hex), 'Bruno’s safety code')
    t.is(bruno.verified, false)
    const marked = next(a.account, 'members', (id, list) => list.some((m) => m.verified))
    await a.account.messages.setVerified(roomId, bruno.key, true)
    await marked
    await a.account.messages.setVerified(roomId, bruno.key, false)
    const open = await a.account.roomList.addRoom('Open', { at: 2 })
    t.exception(() => a.account.messages.setVerified(open, bruno.key, true), /secure rooms/)

    await until(() => a.account._live.get(roomId).presence.online.has(b.identity.hex))
    a.account.calls.joinCall(roomId)
    await until(() => b.account.calls.getCall(bId).length === 1)
    b.account.calls.joinCall(bId)
    await until(() => a.account.calls.getCall(roomId).length === 2)
    const looking = a.account._live.get(roomId)
    t.is(looking.room._topic, null, 'a secure room joins no topic')
    looking.call.missing.tick(true, 0)
    looking.call.missing.tick(true, Infinity)
    const liveB = b.account._live.get(bId)
    const saved = liveB.call
    liveB.call = null
    Object.defineProperty(liveB.presence, 'call', {
      value: new Map([
        ['x', {}],
        ['y', {}]
      ]),
      configurable: true
    })
    t.exception(
      () => b.account.calls.joinCall(bId),
      /This call is full/,
      'nobody past the capacity'
    )
    delete liveB.presence.call
    liveB.call = saved

    const erasedA = next(a.account, 'erased', (id) => id === roomId)
    const erasedB = next(b.account, 'erased', (id) => id === bId)
    await a.account.calls.endCall(roomId)
    t.alike((await erasedA)[1], 'owner')
    t.ok(
      ['owner', 'ended'].includes((await erasedB)[1]),
      'Bruno erases his on her word, or as the call empties'
    )
    t.absent(fs.existsSync(dirA), 'Ana’s copy is gone from disk')
    t.absent(fs.existsSync(dirB), 'Bruno’s too')
    t.alike(await a.account.roomList.getRooms().then((r) => r.filter((x) => x.secure)), [])
    t.alike(await b.account.roomList.getRooms(), [])
    t.ok(room.closed, 'the room is closed')
  }
)

test('should erase a secure room when the last one leaves its call', async (t) => {
  const { a, b, roomId, bId } = await securePair(t)
  await until(() => a.account._live.get(roomId).presence.online.has(b.identity.hex))
  a.account.calls.joinCall(roomId)
  await until(() => b.account.calls.getCall(bId).length === 1)
  b.account.calls.joinCall(bId)
  await until(() => a.account.calls.getCall(roomId).length === 2)
  const erasedA = next(a.account, 'erased')
  const erasedB = next(b.account, 'erased')
  await b.account.calls.leaveCall(bId)
  t.ok(a.account.rooms.has(roomId), 'one leaving doesn’t end it')
  await a.account.calls.leaveCall(roomId)
  t.alike((await erasedA)[1], 'ended', 'the last one out erases it')
  t.alike((await erasedB)[1], 'ended', 'and Bruno follows')
})

test('should not start a secure room’s call with nobody else of the room online', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const solo = await openAccount(t, swarm)
  const roomId = await solo.account.roomList.addRoom('Alone', { at: 1 }, { secure: true })
  const refused = /Start the call when someone else is here/
  t.exception(() => solo.account.calls.joinCall(roomId), refused, 'refused with nobody there')
  t.is(solo.account._live.get(roomId).call, null, 'and no call was made of it')
  t.exception(() => solo.account.calls.joinCall(roomId, null), refused, 'again, still')
  t.ok(solo.account.rooms.has(roomId), 'the room is untouched')

  const open = await solo.account.roomList.addRoom('Open', { at: 2 })
  solo.account.calls.joinCall(open)
  t.ok(solo.account._live.get(open).call, 'an open room’s call alone')
  await solo.account.calls.leaveCall(open)
})

test('should start a secure room’s call once another member is online, and let one join a running call', async (t) => {
  const { a, b, roomId, bId } = await securePair(t)
  const liveA = a.account._live.get(roomId)
  const liveB = b.account._live.get(bId)
  await until(() => liveA.presence.online.has(b.identity.hex))
  Object.defineProperty(liveA.presence, 'online', { value: new Set(), configurable: true })
  t.exception(
    () => a.account.calls.joinCall(roomId),
    /Start the call when someone else is here/,
    'nobody else online at the moment of starting'
  )
  Object.defineProperty(liveA.presence, 'online', {
    value: new Set([a.identity.hex]),
    configurable: true
  })
  t.exception(() => a.account.calls.joinCall(roomId), /someone else/, 'she herself doesn’t count')
  delete liveA.presence.online
  a.account.calls.joinCall(roomId)
  t.ok(liveA.call, 'Bruno is here: Ana starts it')
  await until(() => b.account.calls.getCall(bId).length === 1)
  Object.defineProperty(liveB.presence, 'online', { value: new Set(), configurable: true })
  b.account.calls.joinCall(bId)
  delete liveB.presence.online
  t.ok(liveB.call, 'joining a call that is running never needs anyone online')
  await until(() => a.account.calls.getCall(roomId).length === 2)
})

test('should keep a secure room and the one left in its call while the other one leaves', async (t) => {
  const { a, b, roomId, bId } = await securePair(t)
  await until(() => a.account._live.get(roomId).presence.online.has(b.identity.hex))
  a.account.calls.joinCall(roomId)
  await until(() => b.account.calls.getCall(bId).length === 1)
  b.account.calls.joinCall(bId)
  await until(() => a.account.calls.getCall(roomId).length === 2)
  await b.account.calls.leaveCall(bId)
  await until(() => a.account.calls.getCall(roomId).length === 1)
  await new Promise((resolve) => setTimeout(resolve, 500))
  t.ok(a.account.rooms.has(roomId), 'the room stays while Ana is in the call alone')
  t.ok(a.account._live.get(roomId).call, 'and she is still in it')
  const erased = next(a.account, 'erased')
  await a.account.calls.leaveCall(roomId)
  t.alike((await erased)[1], 'ended', 'it goes when she hangs up, the call having been two’s')
})

test('should count a secure room call’s talk live from presence, and keep none of it (11.4)', async (t) => {
  const { a, b, roomId, bId } = await securePair(t)
  await until(() => a.account._live.get(roomId).presence.online.has(b.identity.hex))
  a.account.calls.joinCall(roomId)
  await until(() => b.account.calls.getCall(bId).length === 1)
  b.account.calls.joinCall(bId)
  await until(() => a.account.calls.getCall(roomId).length === 2)
  const heardBy = (account, id, key) => {
    return next(account, 'insights', (room, insights) => {
      return room === id && insights.people.find((person) => person.key === key)?.talkMs > 0
    })
  }
  const aHeard = heardBy(a.account, roomId, a.identity.hex)
  const bHeard = heardBy(b.account, bId, a.identity.hex)
  a.account.calls.setSpeaking(roomId, true)
  const [, own] = await aHeard
  const [, theirs] = await bHeard
  t.ok(own.people.find((person) => person.key === a.identity.hex).speaking)
  t.ok(theirs.people.find((person) => person.key === a.identity.hex).talkMs > 0)
  await a.account.calls.leaveCall(roomId)
  for (const [account, id] of [
    [a.account, roomId],
    [b.account, bId]
  ]) {
    t.is(
      (await account._live.get(id).room.calls.getTalks()).length,
      0,
      'a secure room keeps no times'
    )
  }
  const erased = next(a.account, 'erased')
  await b.account.calls.leaveCall(bId)
  t.alike((await erased)[1], 'ended', 'and it goes when its call ends')
})

test('should erase a secure room on its timer, by hand and on a log out, never on a quit', async (t) => {
  const { a, b, roomId, bId } = await securePair(t)
  await t.exception(
    b.account.roomSettings.eraseRoom(bId, { everyone: true }),
    /Only the room's owner/
  )
  const gone = next(b.account, 'erased')
  await b.account.roomSettings.eraseRoom(bId)
  t.alike((await gone)[1], 'you')
  t.ok(a.account.rooms.has(roomId), 'Ana keeps hers')
  const space = a.account._spaces.get(roomId)
  const timed = next(a.account, 'erased')
  space.eraseAt = Date.now()
  a.account._live.get(roomId).push()
  t.alike((await timed)[1], 'timer')

  const another = await a.account.roomList.addRoom('Later', { at: 3 }, { secure: true })
  const again = await restart(t, a)
  t.alike(fs.readdirSync(a.secureDir), [another], 'still on disk after a quit')
  t.ok(again.roomOpen._room(another).base.writable, 'and open again')
  await again.logout()
  t.alike(fs.readdirSync(a.secureDir), [], 'a log out takes it')
  await again.roomSettings._wipe(another)
  t.pass('erasing it twice is fine')
})

test('should follow a member’s erase only when it can check it', async (t) => {
  const { a, b, roomId, bId } = await securePair(t, { capacity: 2 })
  const live = a.account._live.get(roomId)
  await until(() => live.presence.online.has(b.identity.hex))
  b.account._live.get(bId).presence.messages.sendErase('timer')
  await b.account.rooms.get(bId).details.erase('timer')
  await until(async () => (await a.account.rooms.get(roomId).details.getErasures()).length === 1)
  live.push()
  b.account._live.get(bId).push()
  await new Promise((resolve) => setTimeout(resolve, 300))
  t.ok(a.account.rooms.has(roomId), 'a member’s early timer is not obeyed')
  t.ok(b.account.rooms.has(bId), 'and his own record is his to act on, not to obey')
  const liveB = b.account._live.get(bId)
  await until(async () => (await b.account.rooms.get(bId).details.getErasures()).length === 1)
  t.is(await b.account.callState._refreshSecure(bId, liveB), null)
  const records = liveB.room.details.getErasures
  liveB.room.details.getErasures = () =>
    Promise.resolve([{ by: a.identity.hex, reason: 'owner', at: 1 }])
  t.alike(await b.account.callState._refreshSecure(bId, liveB), { reason: 'owner' })
  liveB.room.details.getErasures = records
  const erased = next(a.account, 'erased')
  b.account._live.get(bId).presence.messages.sendErase('ended')
  t.alike((await erased)[1], 'ended')
})

test('should keep only as many in a call as the room holds, the first ones seen in it', (t) => {
  const p = new Presence({ on() {}, connections: [] }, { capacity: 2 })
  for (const [key, since] of [
    ['x', 3],
    ['y', 1],
    ['z', 2]
  ]) {
    const channel = {}
    p._voice.set(channel, { since })
    p._who.set(channel, key)
  }
  t.alike([...p.call.keys()], ['x', 'y'], 'two seats, the first ones seen, ties by key')
})

test('should let into a room of more than 8 only an app that holds it (1.0.15)', async (t) => {
  const { a, b, swarmC, roomId, bId } = await securePair(t, { capacity: 12 })
  t.is(
    (await b.account.roomOpen._room(bId).members.getSettings()).capacity,
    12,
    'a newer app came into a room of 12'
  )
  const invite = (await a.account.roomList.getRooms()).find((item) => item.id === roomId).invite
  const decoded = z32.decode(invite)
  const ana = await newIdentity()
  const topic = b4a.toString(BlindPairing.decodeInvite(decoded).discoveryKey, 'hex')
  const join = { writer: crypto.randomBytes(32), key: ana.key, peer: crypto.randomBytes(32) }
  const proof = ana.sign(signable.member(topic, join))
  const older = secure.encodeJoin({ ...join, proof, holds: 8 }).subarray(0, -1)
  const told = new Promise((resolve) => a.account.once('older-joiner', resolve))
  const pairing = new BlindPairing(swarmC)
  const candidate = pairing.addCandidate({ invite: decoded, userData: older, onadd: () => {} })
  const err = await new Promise((resolve) => candidate.request.on('rejected', resolve))
  await pairing.close()
  t.is(err.code, 'PAIRING_REJECTED', 'it is told the room refused it, which it can say')
  t.is(await told, roomId, 'and the owner’s window, why')
  t.is(
    (await a.account.roomOpen._room(roomId).members.getMembers()).length,
    2,
    'nobody else came in'
  )
})

test('should let the owner erase a secure room for everyone, call and all', async (t) => {
  const { a, b, roomId, bId } = await securePair(t)
  await until(() => a.account._live.get(roomId).presence.online.has(b.identity.hex))
  a.account.calls.joinCall(roomId)
  await until(() => b.account.calls.getCall(bId).length === 1)
  const live = a.account._live.get(roomId)
  const erasedB = next(b.account, 'erased')
  const erasing = a.account.roomSettings.eraseRoom(roomId, { everyone: true })
  await until(() => live.erasing)
  t.alike(
    (await a.account.roomList.getRooms()).filter((room) => room.secure),
    [],
    'gone from the list at once'
  )
  await erasing
  t.is(live.call, null, 'out of the call')
  t.alike((await erasedB)[1], 'owner', 'Bruno’s copy follows')
})

test('should meet a member through a blind relay once a hole punch fails', async (t) => {
  const { EventEmitter } = require('events')
  const RELAY = b4a.alloc(32, 7)
  const dials = []
  const servers = []
  const dht = {
    randomized: false,
    createServer(opts) {
      servers.push(opts)
      return { listen: () => Promise.resolve(), close: () => Promise.resolve() }
    },
    connect(key, opts) {
      const socket = new EventEmitter()
      socket.destroy = () => {}
      dials.push({ socket, relayThrough: opts.relayThrough })
      return socket
    }
  }
  const asked = []
  const relayThrough = (force, swarm) => {
    asked.push(force)
    return force || swarm.dht.randomized ? RELAY : null
  }
  const net = new secure.RoomNet(dht, { relayThrough })
  await net.ready()
  net.allow([b4a.alloc(32, 0xff)])
  t.is(dials[0].relayThrough, null, 'a direct dial first')

  dials[0].socket.emit('error', Object.assign(new Error('no'), { code: 'HOLEPUNCH_ABORTED' }))
  net._dial(b4a.toString(b4a.alloc(32, 0xff), 'hex'))
  t.is(dials[1].relayThrough, RELAY, 'then through the relay')

  dials[1].socket.emit('error', new Error('timeout'))
  t.alike(asked, [false, true])

  t.is(servers[0].relayThrough(), null)
  dht.randomized = true
  t.is(servers[0].relayThrough(), RELAY)
  await net.close()

  const plain = new secure.RoomNet(dht)
  await plain.ready()
  t.is(servers[1].relayThrough, null)
  plain.allow([b4a.alloc(32, 0xff)])
  const last = dials[dials.length - 1]
  last.socket.emit('error', Object.assign(new Error('no'), { code: 'CANNOT_HOLEPUNCH' }))
  t.is(last.relayThrough, null)
  await plain.close()
})
