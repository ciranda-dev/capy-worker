const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const crypto = require('hypercore-crypto')
const BlindPairing = require('blind-pairing')
const z32 = require('z32')
const c = require('compact-encoding')
const Dispatch = require('../spec/dispatch')
const secure = require('../workers/lib/secure')
const { createSwarms, next } = require('./helpers')
const { MINUTE, openAccount, stateFile, filesWith, until, securePair } = require('./helpers/secure')

test('should check a secure room’s settings', (t) => {
  const record = { eraseOnEnd: true, eraseAfter: secure.ERASE_AFTER }
  t.alike(
    secure.settingsOf(),
    { capacity: 2, ...record },
    'two people, erased when the call ends, or after a day if it never has one'
  )
  t.alike(secure.settingsOf({ capacity: 4 }), { capacity: 4, ...record })
  // The erase options are gone: what a window still sends of them changes nothing
  t.alike(secure.settingsOf({ capacity: 4, eraseOnEnd: false, eraseAfter: MINUTE }), {
    capacity: 4,
    ...record
  })
  t.exception(() => secure.settingsOf({ capacity: 1 }), /capacity/)
  t.alike(secure.settingsOf({ capacity: 16 }).capacity, 16, '1.0.15: up to 16')
  t.exception(() => secure.settingsOf({ capacity: 17 }), /capacity must be 2 to 16/)
  t.is(secure.settingsView(null), null)
  // A 1.0.7's record (a modified app's, with other values) still counts, as `apply` takes it on
  // every peer; here it lasts a day at most, and no eraseOnEnd is read
  const key = crypto.randomBytes(32)
  const peer = crypto.randomBytes(32)
  const week = 7 * 24 * 60 * MINUTE
  const old = { key, capacity: 3, eraseOnEnd: false, eraseAfter: week, at: 5, peer }
  t.ok(secure.isSettings(old), 'apply still takes it')
  t.absent(secure.isSettings({ ...old, eraseAfter: week + 1 }), 'and still nothing past a week')
  t.absent(secure.isSettings({ ...old, eraseAfter: 1000 }), 'nor under a minute')
  const view = secure.settingsView(old)
  t.alike(view, {
    owner: b4a.toString(key, 'hex'),
    capacity: 3,
    eraseAfter: secure.ERASE_AFTER,
    at: 5
  })
  t.is(secure.eraseAtOf(view, 10), 5 + secure.ERASE_AFTER)
  t.is(
    secure.settingsView({ ...old, eraseAfter: MINUTE }).eraseAfter,
    MINUTE,
    'a shorter one holds'
  )
})

test('should give two people the same safety code, and nobody else', (t) => {
  const [x, y, z] = ['aa'.repeat(32), 'bb'.repeat(32), 'cc'.repeat(32)]
  t.is(secure.safetyCode(x, y), secure.safetyCode(y, x), 'the same on both sides')
  t.not(secure.safetyCode(x, y), secure.safetyCode(x, z))
  t.ok(/^(\d{5} ){5}\d{5}$/.test(secure.safetyCode(x, y)), 'six groups of five digits')
  const flipped = 'aa'.repeat(31) + 'ab' // one bit away from x
  t.not(secure.safetyCode(flipped, y), secure.safetyCode(x, y), 'any other key, another code')
})

test('should obey the owner’s erase, and a member’s only when it can be checked', (t) => {
  const base = { owner: 'o', eraseAt: 1000 }
  t.ok(secure.obeysErase({ ...base, by: 'o', reason: 'owner', now: 0 }), 'the owner, always')
  t.absent(secure.obeysErase({ ...base, by: 'm', reason: 'owner', now: 0 }), 'a member as owner')
  t.absent(secure.obeysErase({ ...base, by: 'm', reason: 'timer', now: 999 }), 'too early')
  t.ok(secure.obeysErase({ ...base, by: 'm', reason: 'timer', now: 1000 }), 'time is up here')
  t.absent(secure.obeysErase({ ...base, by: 'm', reason: 'ended', inCall: true }), 'in a call')
  t.ok(secure.obeysErase({ ...base, by: 'm', reason: 'ended' }), 'not in one')
  t.ok(secure.obeysErase({ by: 'o', reason: 'owner', owner: 'o', eraseAt: 0 }), 'now by default')
})

test('should read only what a secure room’s pairing carries', async (t) => {
  const kept = crypto.randomBytes(32)
  const blind = secure.blindKey(kept)
  const noise = await blind.encrypt(kept)
  t.is(noise.value.byteLength, 32)
  t.absent(b4a.equals(noise.value, kept), 'what Autobase keeps of the key is noise')
  t.alike(await blind.decrypt(noise), { value: kept, rotated: false }, 'the room hands it back')
  const join = {
    writer: crypto.randomBytes(32),
    key: crypto.randomBytes(32),
    peer: crypto.randomBytes(32),
    proof: b4a.from('proof')
  }
  t.alike(secure.joinOf(secure.encodeJoin(join)), { ...join, holds: 16 }, '1.0.15: and it holds 16')
  const older = secure.encodeJoin({ ...join, holds: 8 }).subarray(0, -1)
  t.alike(secure.joinOf(older), { ...join, holds: 8 }, 'an app before 1.0.15 says no bound: 8')
  t.ok(secure.mayJoin({ holds: 8 }, 8), 'any app into a room of 8 or fewer')
  t.absent(secure.mayJoin({ holds: 8 }, 9), 'an older one never into one of more')
  t.ok(secure.mayJoin({ holds: 16 }, 16))
  t.is(secure.joinOf(crypto.randomBytes(32)), null, 'a bare writer key, as other rooms send')
  t.is(secure.joinOf('text'), null)
  t.is(secure.joinOf(secure.encodeJoin({ ...join, proof: b4a.alloc(0) })), null, 'no proof')
  const other = b4a.concat([b4a.from([2]), secure.encodeJoin(join).subarray(1)])
  t.is(secure.joinOf(other), null, 'a newer version')
  const welcome = { room: crypto.randomBytes(32), peer: crypto.randomBytes(32) }
  t.alike(secure.welcomeOf(secure.encodeWelcome(welcome)), welcome)
  t.is(secure.welcomeOf(b4a.from([2, 0])), null)
  t.ok(secure.mayMirror({ secure: false }) && secure.maySync({ secure: false }))
  t.absent(secure.mayMirror({ secure: true }), 'never on a blind peer')
  t.absent(secure.maySync({ secure: true }), 'never on your other devices')
})

test('should keep a secure room off the account and the DHT, with its key in its own file', async (t) => {
  const { a, b, swarmC, roomId, bId, invite } = await securePair(t)
  const room = a.account.rooms.get(roomId)
  const joined = b.account.rooms.get(bId)

  t.ok(secure.isSecureInvite(invite), 'its invite says it is a secure room’s')
  t.absent(secure.isSecureInvite('ybndrfg8'), 'garbage is not')
  t.alike(joined.base.key, room.base.key, 'Bruno is in the same room')
  t.ok(joined.base.writable, 'and can write')
  t.is((await a.account.view.find('@capy/rooms', {}).toArray()).length, 0, 'not on the account')
  const [listed] = await b.account.roomList.getRooms()
  t.alike(listed.secure.capacity, 2)
  t.is(listed.invite, null, 'only the owner shares the invite')

  // Nobody finds the room by its topic: it was never announced
  const found = []
  for await (const data of swarmC.dht.lookup(room.base.discoveryKey)) found.push(...data.peers)
  t.is(found.length, 0, 'a lookup of its discovery key finds nobody')
  t.absent(
    BlindPairing.decodeInvite(z32.decode(invite)).discoveryKey.equals(room.base.discoveryKey),
    'the invite is for a throwaway key'
  )

  // Its key is in one file, its own, and its messages in none in the clear
  const key = room.base.encryptionKey
  await a.account.messages.addMessage(roomId, 'the budget is 42', { at: 2 })
  await until(async () => (await joined.messages.getMessages()).length === 1)
  await room.store.storage.flush()
  const dir = path.join(a.secureDir, roomId)
  t.ok(fs.existsSync(dir), 'it has a directory of its own')
  t.alike(filesWith(a.secureDir, key), [], 'the key as it is is in no file')
  t.alike(
    filesWith(a.secureDir, b4a.from(b4a.toString(key, 'hex'))),
    [path.join(roomId, 'room.json')],
    'only the room’s own file has it'
  )
  t.is((fs.statSync(stateFile(a.secureDir, roomId)).mode & 0o777).toString(8), '600')
  t.alike(filesWith(a.secureDir, b4a.from('the budget')), [], 'nor any message')

  // A third key can't even connect to its network
  const stranger = swarmC.dht.connect(room.net.publicKey, { keyPair: crypto.keyPair() })
  const refused = await new Promise((resolve) => {
    stranger.on('error', () => resolve(true))
    stranger.on('open', () => resolve(false))
  })
  t.ok(refused, 'its firewall lets in only the members’ keys')
})

test('should refuse a third person, an expired invite and a second device', async (t) => {
  const { a, swarmC, more, roomId, invite } = await securePair(t)
  const c = await openAccount(t, swarmC)
  const room = a.account.rooms.get(roomId)
  await t.exception(
    c.account.roomList.joinRoom(invite),
    /This room is full/,
    'a leaked invite, once full'
  )
  c.account._spaces.set('joining', { eraseAt: Infinity })
  t.alike(await c.account.roomList.getRooms(), [], 'a join on its way isn’t listed')
  c.account._spaces.delete('joining')
  t.alike(await c.account.roomList.getRooms(), [], 'nothing joined')
  t.alike(fs.readdirSync(c.secureDir), [], 'and nothing left on disk')
  t.ok(room.member, 'the owner’s device answers until the invite expires, then its topic dies')

  // A room for three: the same person can't come in twice, and an old invite doesn't work
  const roomFor3 = await a.account.roomList.addRoom(
    'Three',
    { at: 2 },
    { secure: true, capacity: 3 }
  )
  const three = (await a.account.roomList.getRooms()).find((item) => item.id === roomFor3).invite
  const [swarmD, swarmE] = more
  const again = await openAccount(t, swarmD, { identity: c.identity })
  await c.account.roomList.joinRoom(three)
  await t.exception(
    again.account.roomList.joinRoom(three),
    /refused this invite/,
    'one device each'
  )
  const late = await openAccount(t, swarmE)
  const owner3 = a.account.rooms.get(roomFor3)
  const inv = await owner3.base.view.findOne('@capy/invites', {})
  await owner3.base.append(Dispatch.encode('@capy/add-invite', { ...inv, expires: Date.now() - 1 }))
  await owner3.base.update()
  await t.exception(late.account.roomList.joinRoom(three), /expired/, 'an invite past its time')
  await a.account.rooms.get(roomFor3).members._stopInviting()
  await a.account.rooms.get(roomFor3).members._stopInviting()
  t.pass('stopping twice is fine')
})

test('should keep nothing but chat in a secure room', async (t) => {
  const { a, b, roomId } = await securePair(t)
  await until(() => a.account._live.get(roomId).presence.online.has(b.identity.hex))
  const account = a.account
  const nothing = /keeps no files, recordings or notes/
  await t.exception(account.transfers.startClip(roomId), nothing)
  await t.exception(account.transfers.addFilePath(roomId, '/etc/hosts'), nothing)
  t.exception(() => account.transfers.startFile(roomId, { name: 'a', type: 'b', size: 1 }), nothing)
  await t.exception(account.transfers.addFiles(roomId, { text: '', files: [] }), nothing)
  await t.exception(account.transfers.getFiles(roomId, '1'), nothing)
  await t.exception(account.transfers.getClip(roomId, '000000000000001-00000000'), nothing)
  const segment = { callId: '000000000000001-00000000', startMs: 0, endMs: 1, text: 'x' }
  await t.exception(account.tasks.addSegment(roomId, segment), nothing)
  await t.exception(
    account.tasks.setMinutes(roomId, { callId: segment.callId, minutes: {} }),
    nothing
  )
  await t.exception(account.tasks.setTask(roomId, { title: 'x' }), nothing)
  // No shared notes, none typed over presence, and what a member sends of them is dropped
  const op = { id: 'b1', kind: 'check', text: 'x', pos: 'i' }
  await t.exception(account.boards.saveNote(roomId, { callId: segment.callId, ops: [op] }), nothing)
  await t.exception(account.boards.noteTask(roomId, { callId: segment.callId, id: 'b1' }), nothing)
  t.exception(
    () => account.boards.sendNote(roomId, { callId: segment.callId, note: null }),
    nothing
  )
  t.alike(await account.boards.getNote(roomId, segment.callId), [])
  const heard = []
  account.on('note-live', () => heard.push('note'))
  account.on('canvas-live', () => heard.push('canvas'))
  const message = { from: 'x', boardId: segment.callId }
  account._live.get(roomId).presence.emit('canvas', { ...message, note: { id: 'a', text: 'b' } })
  account._live.get(roomId).presence.emit('canvas', { ...message, cursor: null })
  t.alike(heard, [], 'no canvas message and no typing in notes goes anywhere (6.3)')
  // nor any canvas: nothing drawn goes out or into the room
  const element = { id: 'svc', data: { type: 'sticky' }, at: 1 }
  t.exception(
    () => account.boards.sendCanvas(roomId, { boardId: segment.callId, cursor: null }),
    nothing
  )
  await t.exception(
    account.boards.saveCanvas(roomId, { boardId: segment.callId, elements: [element] }),
    nothing
  )
  await t.exception(account.boards.saveBoard(roomId, { name: 'x', elements: [element] }), nothing)
  await t.exception(account.boards.getBoards(roomId), nothing)
  await t.exception(account.boards.removeBoard(roomId, segment.callId), nothing)
  await t.exception(account.tasks.markDecision(roomId, { text: 'x' }), nothing)
  await t.exception(account.tasks.markTask(roomId, { title: 'x' }), nothing)
  // What the AI finds is never added to a secure room
  const found = { callId: segment.callId, text: 'x', title: 'x' }
  await t.exception(account.tasks.addFoundDecision(roomId, found), nothing)
  await t.exception(account.tasks.addFoundTask(roomId, found), nothing)
  await t.exception(account.tasks.keepQuestion(roomId, found), nothing)
  await t.exception(account.tasks.getDecisions(roomId), nothing)
  await t.exception(
    account.tasks.editDecision(roomId, { callId: segment.callId, id: segment.callId }),
    nothing
  )
  await t.exception(account.tasks.getIndexDocs(roomId), nothing)
  const meeting = { title: 'x', date: '2026-10-19', time: '09:30', tz: 'UTC', minutes: 15 }
  await t.exception(account.meetings.scheduleMeeting(roomId, meeting), nothing)
  // and no daily check-in: nothing to write, nothing to show
  const ref = { meetingId: '001700000000000-0a1b2c3d', occurrence: '2026-10-19' }
  await t.exception(account.checkins.setCheckin(roomId, ref), nothing)
  await t.exception(
    account.checkins.makeBlockerTask(roomId, { ...ref, key: account.me, text: 'x' }),
    nothing
  )
  t.alike(await account.checkins.getCheckins(roomId), { entries: [], closed: [] })
  // and no "Last time", no vote to move on from an agenda that isn't there
  await t.exception(account.history.getLastTime(roomId, ref), nothing)
  account.calls.joinCall(roomId)
  t.exception(() => account.calls.moveOn(roomId, { item: 'a', since: 1 }), nothing)
  await t.exception(
    account.roomSettings.eraseRoom(await account.roomList.addRoom('Open', { at: 2 })),
    /Only a secure room/
  )
  t.exception(() => account.messages.setVerified(roomId, 1, true), /key must be/)
})

test('should say nothing of who has a message in a secure room', async (t) => {
  const { a, b, roomId, bId } = await securePair(t)
  await until(() => a.account._live.get(roomId).presence.online.has(b.identity.hex))
  await a.account.messages.addMessage(roomId, 'are you there?', { at: 2 })
  await until(async () => (await b.account.rooms.get(bId).messages.getMessages()).length === 1)
  await new Promise((resolve) => setTimeout(resolve, 500))
  t.alike(
    await b.account.rooms.get(bId).people.getDelivereds(),
    [],
    'no delivered record: it keeps none'
  )
  t.alike(await a.account.messages.getDelivered(roomId), {})
})

// Replies, stickers and reactions are part of the chat a secure room keeps
test('should react, reply and send stickers in a secure room, which keeps its chat', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm)
  const id = await account.roomList.addRoom('Talk', { at: 1 }, { secure: true })
  const pushed = next(account, 'messages', (roomId) => roomId === id)
  await account.messages.addMessage(id, 'hello', { at: 2 })
  const [, [message]] = await pushed
  const replied = next(account, 'messages', (roomId, messages) => messages[0].reply)
  await account.messages.addMessage(id, 'hi', { at: 3, reply: message.id, sticker: 'hi' })
  const [, [reply]] = await replied
  t.is(reply.sticker, 'hi')
  const reacted = next(account, 'reactions', (roomId, reactions) => !!reactions[message.id])
  await account.messages.setReaction(id, message.id, '❤️', true)
  await reacted
  t.pass('a reaction is part of the chat it keeps')
})

// A thread is part of the chat a secure room keeps, and nothing else
test('should reply in a thread in a secure room, which keeps it like the rest of its chat', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm)
  const id = await account.roomList.addRoom('Talk', { at: 1 }, { secure: true })
  const pushed = next(account, 'messages', (roomId) => roomId === id)
  await account.messages.addMessage(id, 'hello', { at: 2 })
  const [, [message]] = await pushed
  const threaded = next(account, 'messages', (roomId, messages) => !!messages[0].thread)
  await account.messages.addMessage(id, 'in the thread', { at: 3, thread: message.id, also: true })
  const [, [reply]] = await threaded
  t.is(reply.thread, message.id)
  t.is(reply.reply, message.id, 'a plain reply to an app that has no threads')
  t.is(reply.also, true)
  await t.exception(
    account.transfers.addFiles(id, { text: 'a file', files: [], thread: message.id }),
    /secure/i,
    'a thread in a secure room keeps no files either'
  )
})
