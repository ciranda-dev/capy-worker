const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Dispatch = require('../spec/dispatch')
const { signable, verify } = require('../workers/lib/identity')
const { statusOf } = require('../workers/lib/room-people')
const Room = require('../workers/lib/room')
const { createSwarms, newIdentity, next } = require('./helpers')
const { openAccount, once, twoPeople, findKey, until } = require('./helpers/account')

const membersWith = (roomId, test) => (id, members) => id === roomId && test(members)

async function membersWhen(account, roomId, test) {
  const later = next(account, 'members', membersWith(roomId, test))
  const now = await account.members.getMembers(roomId)
  return test(now) ? [roomId, now] : later
}

test('should sign messages and say who wrote them', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const { account } = await openAccount(t, swarm, { identity })
  const id = await account.roomList.addRoom('Design', { at: 1 })

  const pushed = next(account, 'messages', (roomId) => roomId === id)
  await account.messages.addMessage(id, 'hi', { at: 2 })
  const [, [message]] = await pushed
  t.is(message.from, identity.hex, 'from is the identity')
  t.ok(message.verified, 'its proof checks out')
  t.ok(message.mine)
  t.absent(message.legacy)
  t.is(account.me, identity.hex)
})

test('should publish its profile to every room, and keep it', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const dir = await t.tmp()
  const first = await openAccount(t, swarm, { dir, identity })
  const design = await first.account.roomList.addRoom('Design', { at: 1 })

  const shown = next(
    first.account,
    'members',
    membersWith(design, (m) => m.length === 1)
  )
  await first.account.roomList.setProfile({ name: 'lia', look: 2, status: 'here' })
  const [, [me]] = await shown
  t.alike(me, {
    key: identity.hex,
    tag: identity.hex.slice(0, 4),
    name: 'lia',
    look: 2,
    status: 'here',
    clears: 0,
    meeting: false,
    online: true,
    presence: 'active',
    me: true,
    owner: true,
    role: 'owner',
    photo: null,
    muted: false,
    left: false
  })

  const later = next(
    first.account,
    'members',
    (id, members) => id !== design && members.length === 1
  )
  await first.account.roomList.addRoom('Weekly sync', { at: 2 })
  t.is((await later)[1][0].name, 'lia', 'a room made later gets it too')

  await first.account.close()
  await first.store.close()
  const { account } = await openAccount(t, swarm, { dir, identity })
  t.alike(account.profile.name, 'lia', 'the account remembers it')
  t.is((await account.members.getMembers(design))[0].name, 'lia')
})

test('should show who is in a room and who is here now', async (t) => {
  const { a, b, idA, idB, roomA, swarmB } = await twoPeople(t)
  await membersWhen(a, roomA, (m) => m.length === 2 && m.every((x) => x.online))
  const victor = findKey(await a.members.getMembers(roomA), idB.hex)
  t.is(victor.name, 'victor', 'named by the profile B published when it joined')
  t.absent(victor.me)

  const gone = next(
    a,
    'members',
    membersWith(roomA, (m) => !findKey(m, idB.hex).online)
  )
  await b.close()
  await swarmB.destroy()
  await gone
  t.ok(findKey(await a.members.getMembers(roomA), idA.hex).online, 'I am still here')
})

test('should hide my online state when I ask', async (t) => {
  const { a, b, idB, roomA, roomB } = await twoPeople(t)
  await membersWhen(a, roomA, (m) => m.length === 2 && findKey(m, idB.hex).online)

  const hidden = next(
    a,
    'members',
    membersWith(roomA, (m) => !findKey(m, idB.hex).online)
  )
  const mine = next(
    b,
    'members',
    membersWith(roomB, (m) => !findKey(m, idB.hex).online)
  )
  b.readState.setPrivacy({ readReceipts: true, typing: true, online: false })
  await Promise.all([hidden, mine])
  t.pass('others and I see me offline')
})

test('should pass typing to the others in a room', async (t) => {
  const { a, b, idB, roomA, roomB } = await twoPeople(t)
  await membersWhen(a, roomA, (m) => m.length === 2 && findKey(m, idB.hex).online)

  const typing = next(a, 'typing', (id, keys) => id === roomA && keys.length === 1)
  b.transfers.typing(roomB)
  t.alike((await typing)[1], [idB.hex])

  b.readState.setPrivacy({ readReceipts: true, typing: false, online: true })
  let more = 0
  a.on('typing', (id, keys) => keys.length > 0 && more++)
  await next(a, 'typing', (id, keys) => keys.length === 0)
  b.transfers.typing(roomB)
  await new Promise((resolve) => setTimeout(resolve, 300))
  t.is(more, 0, 'nothing with the switch off')
  t.exception(() => b.transfers.typing('nope'), /Room not found/)
})

test('should share read receipts, only forward', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  const received = next(a, 'messages', (id, messages) => id === roomA && messages.length > 0)
  await b.messages.addMessage(roomB, 'did you see this?', { at: 5 })
  const [, [message]] = await received

  const read = next(
    b,
    'receipts',
    (id, receipts) => id === roomB && receipts[idA.hex] === message.id
  )
  a.readState.markRead(roomA, message.id)
  a.readState.markRead(roomA, message.id)
  a.readState.markRead(roomA, '0')
  await read
  t.pass('B sees that A read it')

  const newer = message.id + '~'
  const newest = newer + '~'
  const moved = next(b, 'receipts', (id, receipts) => id === roomB && receipts[idA.hex] === newest)
  a.readState.markRead(roomA, newer)
  a.readState.markRead(roomA, newest)
  await moved
  t.pass('reads close together make one receipt, the newest')
  t.exception(() => a.readState.markRead(roomA, 42), /until must be a message id/)
  t.exception(() => a.readState.markRead('nope', 'x'), /Room not found/)
})

test('should say who has a message, without anyone reading it', async (t) => {
  const { a, b, idB, roomA, roomB } = await twoPeople(t, { privacyB: { readReceipts: false } })
  const received = next(b, 'messages', (id, messages) => id === roomB && messages.length > 0)
  await a.messages.addMessage(roomA, 'are you there?', { at: 5 })
  const [, [message]] = await received

  const delivered = next(a, 'delivered', (id, map) => id === roomA && map[idB.hex] !== undefined)
  const [, map] = await delivered
  t.ok(map[idB.hex] >= message.id, 'B has it')
  t.alike(await a.messages.getDelivered(roomA), { [idB.hex]: map[idB.hex] })

  t.alike(await b.messages.getReceipts(roomB), {}, 'B writes no read receipt with the switch off')
})

test('should say it has only what others wrote, readable, and no faster than every few seconds', async (t) => {
  const { a, b, roomA, roomB } = await twoPeople(t)
  const heard = next(a, 'messages', (id, messages) => id === roomA && messages.length > 0)
  await b.messages.addMessage(roomB, 'first', { at: 5 })
  const [, [theirs]] = await heard
  await a.messages.addMessage(roomA, 'mine, and newer', { at: 6 })
  const live = a._live.get(roomA)
  const latest = await live.room.messages.getMessages({ limit: 10 })
  t.is(latest.length, 3, 'with the line that B joined')

  const said = []
  live.room.people.setDelivered = (until) => {
    said.push(until)
    return said.length === 3 ? Promise.reject(new Error('the log is closed')) : Promise.resolve()
  }
  const state = () => ({
    ...live,
    deliver: '',
    deliverWritten: '',
    deliverAt: -Infinity,
    deliverTimer: null
  })

  const first = state()
  a.readState._noteDelivered(first, latest)
  t.alike(said, [theirs.id], 'a message of yours says nothing of what others wrote')
  a.readState._noteDelivered(first, latest)
  t.is(said.length, 1, 'and it is not said twice')

  const locked = state()
  const waiting = { ...latest[0], id: latest[1].id + '~', locked: true }
  a.readState._noteDelivered(locked, [latest[0], latest[1], waiting])
  t.alike(said, [theirs.id, theirs.id], 'a locked message is not counted')

  const lines = state()
  const gone = { ...latest[0], deleted: { author: null } }
  const left = { ...latest[0], info: { ...latest[0].info, left: 'ab' } }
  const renamed = { ...latest[0], info: { ...latest[0].info, renamed: 'cd' } }
  const joined = { ...latest[0], info: { ...latest[0].info, joined: 'ef' } }
  const banned = { ...latest[0], info: { ...latest[0].info, banned: 'ab' } }
  a.readState._noteDelivered(lines, [gone, left, renamed, joined, banned])
  t.is(said.length, 2)
  t.absent(lines.deliver)

  const throttled = state()
  throttled.deliverWritten = ''
  a.readState._noteDelivered(throttled, latest)
  const newer = { ...latest[0], id: latest[1].id + '~' }
  a.readState._noteDelivered(throttled, [...latest, newer])
  a.readState._noteDelivered(throttled, [...latest, newer, { ...newer, id: newer.id + '~' }])
  t.ok(throttled.deliverTimer, 'a newer one waits for its turn, once')
  t.is(said.length, 3)
  clearTimeout(throttled.deliverTimer)
  await new Promise((resolve) => setImmediate(resolve))
  t.is(throttled.deliverWritten, '', 'a write that failed is said again at the next refresh')

  const readOnly = state()
  readOnly.room = Object.create(live.room, {
    base: { value: Object.create(live.room.base, { writable: { value: false } }) }
  })
  a.readState._noteDelivered(readOnly, latest)
  t.is(readOnly.deliverWritten, '')
})

test('should say it has a message without a time, and not while hidden', async (t) => {
  const { a, b, idB, roomA, roomB } = await twoPeople(t, { privacyB: { online: false } })
  const received = next(b, 'messages', (id, messages) => id === roomB && messages.length > 0)
  await a.messages.addMessage(roomA, 'are you there?', { at: 5 })
  const [, [message]] = await received

  await new Promise((resolve) => setTimeout(resolve, 500))
  t.alike(await a.messages.getDelivered(roomA), {}, 'nothing is said while B is hidden')

  const delivered = next(a, 'delivered', (id, map) => id === roomA && map[idB.hex] !== undefined)
  b.readState.setPrivacy({ online: true })
  const [, map] = await delivered
  t.ok(map[idB.hex] >= message.id, 'B has it')
  const records = await a.roomOpen._room(roomA).people.getDelivereds()
  t.ok(records.length > 0)
  t.ok(
    records.every((record) => record.at === 0),
    'no record has a time'
  )
})

test('should report the call connections as numbers only, and none of a secure room', async (t) => {
  const { a, roomA } = await twoPeople(t)
  t.alike(a.callState.qualitySummary(), [], 'nothing without a call')

  const live = a._live.get(roomA)
  const reading = { level: 'good', rtt: 20, lost: 0, jitter: 3, relayed: false, key: 'someone' }
  Object.defineProperty(live.presence, 'quality', { get: () => new Map([['someone', reading]]) })
  t.alike(
    a.callState.qualitySummary(),
    [{ level: 'good', rtt: 20, lost: 0, jitter: 3, relayed: false, video: null }],
    'the numbers: no key, no name'
  )

  Object.defineProperty(live.room, 'secure', { get: () => true, configurable: true })
  t.alike(a.callState.qualitySummary(), [], 'a secure room’s call is nothing a report may say')
  delete live.room.secure
})

test('should keep the devices of its rooms’ members connected, and let them go', async (t) => {
  const { a, b, roomA, swarmA, swarmB } = await twoPeople(t)
  const bDevice = b4a.toString(swarmB.keyPair.publicKey, 'hex')
  const aDevice = b4a.toString(swarmA.keyPair.publicKey, 'hex')
  await until(() => a.knownPeers.rooms.get(roomA)?.has(bDevice))
  await until(() => b.knownPeers.rooms.size > 0)
  const dialer = a.knownPeers.initiates(bDevice) ? a : b
  t.is(dialer.knownPeers.joined.size, 1, 'joined by the side that dials')
  t.is((dialer === a ? b : a).knownPeers.joined.size, 0, 'and not by the other')
  t.ok(a.knownPeers.joined.has(bDevice) !== b.knownPeers.joined.has(aDevice))

  const live = a._live.get(roomA)
  const stranger = crypto.keyPair().publicKey
  a.contacts.set('ee'.repeat(32), { blocked: true })
  live.presence.emit('member', { userData: { remotePublicKey: stranger } }, 'ee'.repeat(32))
  t.absent(a.knownPeers.joined.has(b4a.toString(stranger, 'hex')), 'a blocked device is not kept')
  a.contacts.delete('ee'.repeat(32))

  const asked = []
  b.reclaim = { soon: (bytes, opts) => asked.push(opts) }
  await b.roomSettings.leaveRoom((await b.roomList.getRooms())[0].id)
  t.alike(asked, [{ full: true }], 'its bytes leave the disk')
  t.is(b.knownPeers.joined.size, 0, 'the room left, its devices go')
  t.is(b.knownPeers.rooms.size, 0)
  await until(() => !a.knownPeers.rooms.get(roomA)?.has(bDevice))
  t.is(a.knownPeers.joined.size, 0, 'who left is let go')
})

test('should keep a line a second of the call it is in, and none of a secure room', async (t) => {
  const { a, roomA } = await twoPeople(t)
  t.is(a.callState.callDiagnostics(), null, 'nothing before a call')

  const live = a._live.get(roomA)
  const reading = { level: 'poor', rtt: 420, lost: 9, jitter: 30, relayed: true, video: null }
  Object.defineProperty(live.presence, 'quality', {
    get: () => new Map([['someone', reading]]),
    configurable: true
  })
  a.calls.joinCall(roomA)
  t.ok(a.lag.running, 'the lag meter runs in a call')
  a.callState.setCallLoad({ asr: true, llm: true })
  a.callState.setCallFrames({
    camera: { read: 24, encoded: 23, dropped: 1, ms: 1000 },
    hidden: true
  })
  a.callState.setCallAi({ catchUp: { ttftMs: 424, primed: true } })
  a.callState._logCall(live)
  const log = a.callState.callDiagnostics()
  t.is(log.ongoing, true)
  t.is(log.lines.length, 1)
  t.ok(
    /^\d+ relay poor rtt=420 lost=9 jitter=30 .*links=1 cam=24\/23\/1 hidden catchup=424\/primed asr llm$/.test(
      log.lines[0]
    ),
    log.lines[0]
  )
  const [me] = a.callState._callOf(live).filter((person) => person.me)
  t.ok(me.lag === a.lastLag, 'your own entry says the lag')

  await a.calls.leaveCall(roomA)
  t.absent(a.lag.running, 'and stops when no call is on')
  t.is(
    a.callState.callDiagnostics().ongoing,
    false,
    'the call just ended is still there for a report'
  )

  Object.defineProperty(live.room, 'secure', { get: () => true, configurable: true })
  a.callLog.start()
  a.callState._logCall(live)
  t.is(a.callState.callDiagnostics(), null, 'a secure room’s call keeps no line')
  delete live.room.secure
  delete live.presence.quality
})

test('should keep the status it picked, and say it in the room', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const told = next(b, 'members', (id, members) =>
    id === roomB ? members.find((member) => member.key === idA.hex)?.presence === 'busy' : null
  )
  const mine = next(a, 'status', (state) => state.status === 'busy')
  await a.readState.setStatus({ status: 'busy' })
  const [state] = await mine
  t.is(state.now, 'busy', 'the device says busy')
  t.is(state.until, 0, 'and it does not end')
  const [, members] = await told
  t.is(members.find((member) => member.key === idA.hex).presence, 'busy', 'B sees A as busy')

  await t.exception(a.readState.setStatus({ status: 'sleepy' }), /status must be one of/)
  await t.exception(
    a.readState.setStatus({ status: 'auto' }),
    /status must be one of/,
    'no Automatic'
  )
  await t.exception(a.readState.setStatus({ status: 'away', until: -1 }), /until must be a time/)
})

test('should say the status it picked in a room it opens afterwards', async (t) => {
  const { a } = await twoPeople(t)
  const busy = next(a, 'status', (state) => state.status === 'busy')
  await a.readState.setStatus({ status: 'busy' })
  await busy
  const later = await a.roomList.addRoom('Later', { at: 9 })
  t.is(a._live.get(later).presence.status, 'busy', 'its first hello says busy, not active')
})

test('should take up the status another device of the account picked', async (t) => {
  const { a } = await twoPeople(t)
  const busy = next(a, 'status', (state) => state.status === 'busy')
  await a.readState.setStatus({ status: 'busy' })
  await busy
  a.status = { status: 'active', until: 0, at: 0 }
  const again = next(a, 'status', (state) => state.status === 'busy')
  await a._syncStatus()
  await again
  t.is(a.statusNow, 'busy', 'it reads the newer word from the account')
  await a._syncStatus()
  t.is(a.status.status, 'busy', 'and an older one never replaces it')
})

test('should go back to Active when the status it picked ends', async (t) => {
  const { a } = await twoPeople(t)
  // both before the pick: on a slow machine its 100 ms can be over before setStatus returns
  const away = next(a, 'status', (said) => said.now === 'away')
  const back = next(a, 'status', (said) => said.now === 'active')
  await a.readState.setStatus({ status: 'away', until: Date.now() + 100 })
  await away
  t.pass('away while it lasts')
  const [state] = await back
  t.alike(
    state,
    { status: 'active', until: 0, now: 'active', meeting: false },
    'the picker checks Active again'
  )
  t.is(a.statusNow, 'active', 'and the device says Active')
  t.is(a.status.status, 'away', 'the pick is still the one it made')
})

test('should say In a meeting while in a call or a calendar event, and stop after', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  const meetingOfA = (members) => members.find((member) => member.key === idA.hex)?.meeting
  await membersWhen(b, roomB, (members) => meetingOfA(members) === false)

  const mine = next(a, 'status', (state) => state.meeting === true)
  const seen = membersWhen(b, roomB, (members) => meetingOfA(members) === true)
  a.calls.joinCall(roomA)
  await mine
  await seen
  t.ok(a.inMeeting, 'in a call is in a meeting')
  t.is(
    (await a.members.getMembers(roomA)).find((m) => m.me).meeting,
    true,
    'and A’s own row says so'
  )
  const profile = await b.rooms.get(roomB).people.getProfile(idA.key)
  t.absent('meeting' in profile, 'only live: nothing of it is written in the room')

  const done = next(a, 'status', (state) => state.meeting === false)
  const gone = membersWhen(b, roomB, (members) => meetingOfA(members) === false)
  await a.calls.leaveCall(roomA)
  await done
  await gone
  t.pass('out of the call, nobody sees it')

  const busy = membersWhen(b, roomB, (members) => meetingOfA(members) === true)
  a.readState.setCalendarBusy(true)
  await busy
  t.pass('an event of the calendar on this device says it too')
  const free = membersWhen(b, roomB, (members) => meetingOfA(members) === false)
  a.readState.setCalendarBusy(false)
  await free
  t.is(a.status.status, 'active', 'the word it picked never changes')

  const live = a._live.get(roomA)
  Object.defineProperty(live.room, 'secure', { get: () => true, configurable: true })
  a.calls.joinCall(roomA)
  t.absent(a.inMeeting, 'a call in a secure room tells nobody')
  await a.calls.leaveCall(roomA)
  delete live.room.secure
})

test('should keep two profile changes made at the same moment, in either order', async (t) => {
  const { a, idA, roomA } = await twoPeople(t)
  const clears = Date.now() + 60000
  await Promise.all([
    a.roomList.setProfile({ status: '🍜 Lunch', clears }),
    a.roomList.setProfile({ name: 'lia2', look: 3 })
  ])
  t.alike(
    [a.profile.name, a.profile.status, a.profile.clears],
    ['lia2', '🍜 Lunch', clears],
    'both'
  )
  await Promise.all([
    a.roomList.setProfile({ name: 'lia3', look: 3 }),
    a.roomList.setProfile({ status: '', clears: 0 })
  ])
  t.alike(
    [a.profile.name, a.profile.status, a.profile.clears],
    ['lia3', '', 0],
    'both, the other way round'
  )
  const room = await a.rooms.get(roomA).people.getProfile(idA.key)
  t.alike([room.name, room.status], ['lia3', ''], 'and the room has the newest')

  const forged = { key: idA.key, name: 'lia3', look: 3, status: 'x', at: room.at + 1, photo: null }
  forged.proof = idA.sign(signable.profile(forged))
  forged.clears = Date.now() + 60000
  await a.rooms.get(roomA).base.append(Dispatch.encode('@capy/set-profile', forged))
  await a.rooms.get(roomA).base.update()
  const taken = await a.rooms.get(roomA).people.getProfile(idA.key)
  t.is(taken.at, room.at, 'a time without its own proof: the whole record is refused')
})

test('should clear a status at its time, for everyone, and take no forged time', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  const statusOfA = (members) => members.find((member) => member.key === idA.hex)?.status
  const clears = Date.now() + 3000
  const seen = membersWhen(b, roomB, (members) => statusOfA(members) === '🍜 Lunch')
  await a.roomList.setProfile({ name: 'lia', look: 2, status: '🍜 Lunch', clears })
  const [, members] = await seen
  t.is(members.find((member) => member.key === idA.hex).clears, clears, 'B knows when it clears')

  const signed = await a.rooms.get(roomA).people.getProfile(idA.key)
  t.is(
    verify(signed.proof, signable.profile(signed)),
    idA.hex,
    'an older app still takes the profile'
  )
  t.is(
    verify(signed.extraProof, signable.profileExtra(signed)),
    idA.hex,
    'its own proof says when it clears'
  )
  t.is(
    verify(signed.extraProof, signable.profileExtra({ ...signed, clears: clears + 1 })),
    null,
    'and no other time'
  )

  const cleared = membersWhen(b, roomB, (members) => statusOfA(members) === '')
  const said = next(a, 'profile', (profile) => profile.status === '')
  await said
  await cleared
  t.alike(
    [a.profile.status, a.profile.clears, a.profile.at],
    ['', 0, clears],
    'A writes the cleared profile at the time it cleared, the same on each device'
  )
  t.alike([a.profile.name, a.profile.look], ['lia', 2], 'and keeps the rest of it')
  t.is(
    statusOf({ status: '🍜 Lunch', clears: Date.now() - 1 }),
    '',
    'a reader hides one past its time'
  )
  t.is(statusOf({ status: '🍜 Lunch', clears: 0 }), '🍜 Lunch', 'and keeps one with no time')
})

test('should never say away by itself, and read an older app’s Automatic as Active', async (t) => {
  const { a, b, idA, roomB } = await twoPeople(t)
  t.is(a.statusNow, 'active', 'Active with nothing picked')
  t.absent(a.setIdle, 'nothing tells it how long the computer went unused')
  t.absent('idle' in a, 'nor keeps it')
  const presenceOfA = (members) => members.find((member) => member.key === idA.hex)?.presence

  const busy = membersWhen(b, roomB, (members) => presenceOfA(members) === 'busy')
  await a.readState.setStatus({ status: 'busy' })
  await busy
  const record = { key: idA.key, status: 'auto', until: 0, at: Date.now() + 1 }
  record.proof = idA.sign(signable.status(record))
  const active = next(a, 'status', (said) => said.now === 'active')
  const seen = membersWhen(b, roomB, (members) => presenceOfA(members) === 'active')
  await a.base.append(Dispatch.encode('@capy/set-status', record))
  const [state] = await active
  t.alike(
    state,
    { status: 'active', until: 0, now: 'active', meeting: false },
    'Automatic reads as Active'
  )
  t.is(a.statusNow, 'active', 'the device says Active')
  await seen
  t.pass('and the others see Active')

  const again = next(a, 'status', (said) => said.now === 'active')
  a.refresher.resend()
  await again
  t.pass('resent to a window that opens later')
})

test('should pin a message for everyone in the room', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const received = next(b, 'messages', (id, messages) => id === roomB && messages.length > 0)
  await a.messages.addMessage(roomA, 'Agenda is up', { at: 5 })
  const [, [message]] = await received

  const pinned = next(a, 'pins', (id, pins) => id === roomA && pins.length === 1)
  await b.messages.pin(roomB, message.id, true)
  const [, [pin]] = await pinned
  t.alike(
    { ...pin, pinnedAt: typeof pin.pinnedAt },
    {
      id: message.id,
      text: 'Agenda is up',
      from: idA.hex,
      at: 5,
      by: idB.hex,
      pinnedAt: 'number'
    },
    'A sees what B pinned, with its text and author'
  )

  const unpinned = next(b, 'pins', (id, pins) => id === roomB && pins.length === 0)
  await a.messages.pin(roomA, message.id, false)
  await unpinned
  t.pass('anyone in the room can unpin it')

  await t.exception(a.messages.pin(roomA, 42, true), /messageId must be a message id/)
  await t.exception(a.messages.pin(roomA, message.id, 'yes'), /pinned must be true or false/)
  await t.exception(a.messages.pin('nope', message.id, true), /Room not found/)
})

test('should neither send nor show receipts with the switch off', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t, { privacyB: { readReceipts: false } })
  const received = next(b, 'messages', (id, messages) => id === roomB && messages.length > 0)
  await a.messages.addMessage(roomA, 'hello', { at: 5 })
  const [, [message]] = await received

  b.readState.markRead(roomB, message.id)
  a.readState.markRead(roomA, message.id)
  const roomOfB = b.rooms.get(roomB)
  while (!(await roomOfB.people.getReceipt(idA.key))) await once(roomOfB, 'update')
  t.alike(await b.messages.getReceipts(roomB), {}, 'off means I do not see theirs either')
  t.alike(await a.messages.getReceipts(roomA), {}, 'and B wrote none')

  const shows = next(
    b,
    'receipts',
    (id, receipts) => id === roomB && Object.keys(receipts).length === 1
  )
  b.readState.setPrivacy({ readReceipts: true, typing: true, online: true })
  await shows
  t.pass('turning it back on shows them')
})

test('should write a pending receipt only while open', async (t) => {
  const { a, roomA, b, roomB } = await twoPeople(t)
  const received = next(a, 'messages', (id, messages) => id === roomA && messages.length > 0)
  await b.messages.addMessage(roomB, 'bye', { at: 5 })
  const [, [message]] = await received
  a.readState.markRead(roomA, message.id)
  await a.close()
  t.ok(a.closed)
})

test('should remember what it read after a restart', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const dir = await t.tmp()
  const first = await openAccount(t, swarm, { dir, identity })
  const id = await first.account.roomList.addRoom('Design', { at: 1 })
  first.account.readState.markRead(id, '0005')
  const room = first.account.rooms.get(id)
  while (!(await room.people.getReceipt(identity.key))) await once(room, 'update')
  await first.account.close()
  await first.store.close()

  const { account } = await openAccount(t, swarm, { dir, identity })
  account.readState.markRead(id, '0005')
  t.is(account._live.get(id).readTimer, null, 'nothing to write: it already read that far')
})

test('should give a room the time of a status it holds without one, and keep both shapes of a name', async (t) => {
  const { a, idA, roomA } = await twoPeople(t)
  const room = a.rooms.get(roomA)
  const clears = Date.now() + 60000
  const profile = {
    name: 'lia',
    look: 2,
    status: '🍜 Lunch',
    at: Date.now() + 5,
    photo: null,
    clears
  }
  const untimed = Room.signProfile(idA, { ...profile, clears: 0 })
  await room.base.append(Dispatch.encode('@capy/set-profile', untimed))
  await room.base.update()
  t.is((await room.people.getProfile(idA.key)).clears, 0, 'an older app wrote it without its time')
  a.profile = profile
  await a.roomOpen._publishProfile(room)
  await room.base.update()
  t.is(
    (await room.people.getProfile(idA.key)).clears,
    clears,
    'the same profile with its time replaces it'
  )

  const spaced = Room.signProfile(idA, {
    ...profile,
    name: 'lia' + String.fromCharCode(0x200e) + ' bo',
    at: profile.at + 1
  })
  await room.base.append(Dispatch.encode('@capy/set-profile', spaced))
  await room.base.update()
  const shown = await room.people.getProfile(idA.key)
  t.alike(
    [shown.name, shown.status, shown.clears],
    ['lia bo', '🍜 Lunch', clears],
    'a name shown cleaned keeps its status'
  )
})

test('should write a profile change on the newest profile, or not at all', async (t) => {
  const { a } = await twoPeople(t)
  const before = a.profile
  await a.roomList.setProfile({ name: 'lia2', look: 2 })
  a.profile = before
  await a.roomList.setProfile({ status: '☕ Coffee' })
  t.alike(
    [a.profile.name, a.profile.status],
    ['lia2', '☕ Coffee'],
    'an edit already in the view is kept'
  )
  const kept = a.profile
  await a.roomList.setProfile(() => null)
  t.is(a.profile, kept, 'a change that has nothing to write writes nothing')
})

test('should clear a status only while it is the profile in force', async (t) => {
  const { a } = await twoPeople(t)
  await a.roomList.setProfile({ status: '🍜 Lunch', clears: Date.now() + 200 })
  a.profile = { ...a.profile }
  await new Promise((resolve) => setTimeout(resolve, 400))
  t.is(a.profile.status, '🍜 Lunch', 'a profile replaced meanwhile is not cleared by the old timer')

  await a.roomList.setProfile({ status: '🍜 Lunch', clears: Date.now() + 200 })
  a.profile.clears = Date.now() + 60000
  await new Promise((resolve) => setTimeout(resolve, 400))
  t.ok(a.clearsTimer, 'a timer that fires early waits again')
  t.is(a.profile.status, '🍜 Lunch')

  await a.roomList.setProfile({ status: '🍜 Lunch', clears: Date.now() + 200 })
  const write = a.roomList._writeProfile.bind(a.roomList)
  a.roomList._writeProfile = (change) => {
    a.profile = { ...a.profile }
    return write(change)
  }
  const said = next(a, 'profile')
  await said
  t.is(a.profile.status, '🍜 Lunch', 'a profile that moved on before its turn is left as it is')
  a.roomList._writeProfile = write
})
