const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const crypto = require('hypercore-crypto')
const Account = require('../workers/lib/account')
const c = require('compact-encoding')
const Dispatch = require('../spec/dispatch')
const secure = require('../workers/lib/secure')
const { createSwarms, next } = require('./helpers')
const {
  MINUTE,
  openAccount,
  restart,
  stateFile,
  filesWith,
  until,
  securePair
} = require('./helpers/secure')

// The system's keychain as main gives it (seal.js): a pad of its own, so a seal opens only
// with the keychain that made it, and another one (a reset) opens nothing
function keychain() {
  const pad = crypto.randomBytes(32)
  const xor = (bytes) => bytes.map((byte, i) => byte ^ pad[i % pad.length])
  const sealed = new Set() // what this keychain sealed: anything else it can't open
  return {
    seal: (text) => {
      const seal = b4a.toString(xor(b4a.from(text)), 'base64')
      sealed.add(seal)
      return Promise.resolve(seal)
    },
    open: (seal) =>
      Promise.resolve(sealed.has(seal) ? b4a.toString(xor(b4a.from(seal, 'base64'))) : null)
  }
}

test('should read back only a whole secure room state', (t) => {
  const state = {
    identity: 'aa'.repeat(32),
    key: crypto.randomBytes(32),
    keyPair: crypto.keyPair(),
    lobby: crypto.randomBytes(32),
    eraseAt: Date.now() + MINUTE,
    joined: null,
    verified: new Set(['bb'.repeat(32)])
  }
  const owner = secure.stateOf(secure.stateText(state))
  t.is(owner.identity, state.identity)
  t.alike(owner.key, state.key)
  t.alike(owner.keyPair.publicKey, state.keyPair.publicKey, 'the network’s key pair')
  t.alike(owner.keyPair.secretKey, state.keyPair.secretKey)
  t.alike(owner.lobby, state.lobby, 'the throwaway key the invite is for')
  t.is(owner.eraseAt, state.eraseAt)
  t.is(owner.joined, null)
  t.alike([...owner.verified], [...state.verified])
  const member = secure.stateOf(secure.stateText({ ...state, lobby: null, joined: 5 }))
  t.is(member.lobby, null)
  t.is(member.joined, 5)
  const saved = JSON.parse(secure.stateText(state))
  const broken = [
    { identity: 1 },
    { key: 'zz'.repeat(32) },
    { publicKey: 'aa' },
    { secretKey: 'aa'.repeat(32) },
    { lobby: 'aa' },
    { eraseAt: 1.5 },
    { joined: '5' },
    { verified: 'aa'.repeat(32) },
    { verified: [1] },
    { v: 2 }
  ]
  for (const change of broken) {
    t.is(secure.stateOf(JSON.stringify({ ...saved, ...change })), null, Object.keys(change)[0])
  }
  for (const text of [undefined, 'not json', 'null', '{}']) t.is(secure.stateOf(text), null)
})

test('should keep a secure room across restarts, on the owner’s device and a member’s', async (t) => {
  const { a, b, roomId, bId } = await securePair(t)
  await a.account.messages.addMessage(roomId, 'before the restart', { at: 2 })
  await until(async () => (await b.account.rooms.get(bId).messages.getMessages()).length === 1)
  await a.account.messages.setVerified(roomId, b.identity.hex, true)
  const { eraseAt } = a.account._spaces.get(roomId)
  const network = a.account.rooms.get(roomId).net.publicKey

  // Ana's Capy quits and starts again: the room is there, with its messages, its invite (hers
  // to share), its time, her check of Bruno's safety code and the same network key
  const ana = await restart(t, a)
  const [listed] = await ana.roomList.getRooms()
  t.is(listed.id, roomId)
  t.is(listed.name, 'Cabinet')
  t.ok(listed.invite, 'the invite is still hers to share')
  t.is(listed.secure.eraseAt, eraseAt, 'erased when it would have been')
  t.alike(ana.rooms.get(roomId).net.publicKey, network, 'its network has the same key')
  const [first] = await ana.rooms.get(roomId).messages.getMessages()
  t.is(first.text, 'before the restart', 'its messages open: their keys were kept too')
  const bruno = (await ana.members.getMembers(roomId)).find((member) => !member.me)
  t.ok(bruno.verified, 'and whom she checked')

  // Bruno reaches her again by key
  await ana.messages.addMessage(roomId, 'after the restart', { at: 3 })
  await until(async () => (await b.account.rooms.get(bId).messages.getMessages()).length === 2)
  t.pass('Bruno gets what she says after it')

  // Bruno's Capy restarts too: his copy is there, and they meet again
  const joinedAt = b.account.rooms.get(bId).info.joined
  const brunoAgain = await restart(t, b)
  const [his] = await brunoAgain.roomList.getRooms()
  t.is(his.id, bId)
  t.is(his.invite, null, 'the invite is only the owner’s to share')
  t.is(brunoAgain.rooms.get(bId).info.joined, joinedAt, 'when he joined, for the history')
  t.is((await brunoAgain.rooms.get(bId).messages.getMessages()).length, 2)
  await until(() => ana._live.get(roomId).presence.online.has(b.identity.hex))
  await brunoAgain.messages.addMessage(bId, 'back too', { at: 4 })
  await until(async () => (await ana.rooms.get(roomId).messages.getMessages()).length === 3)
  t.pass('and she gets his')

  // Its call ends after the restarts: every device erases it
  ana.calls.joinCall(roomId)
  await until(() => brunoAgain.calls.getCall(bId).length === 1)
  brunoAgain.calls.joinCall(bId)
  await until(() => ana.calls.getCall(roomId).length === 2)
  const erasedA = next(ana, 'erased', (id) => id === roomId)
  const erasedB = next(brunoAgain, 'erased', (id) => id === bId)
  await ana.calls.endCall(roomId)
  t.is((await erasedA)[1], 'owner')
  t.ok(['owner', 'ended'].includes((await erasedB)[1]))
  t.absent(fs.existsSync(path.join(a.secureDir, roomId)), 'gone from Ana’s disk')
  t.absent(fs.existsSync(path.join(b.secureDir, bId)), 'and from Bruno’s')

  // and the next start doesn't bring it back
  t.alike(await (await restart(t, a)).roomList.getRooms(), [])
})

test('should answer a secure room’s invite again after a restart, while it works', async (t) => {
  const [swarmA, swarmB, swarmC] = await createSwarms(t, 3)
  const a = await openAccount(t, swarmA)
  const roomId = await a.account.roomList.addRoom('Three', { at: 1 }, { secure: true, capacity: 3 })
  const invite = (await a.account.roomList.getRooms())[0].invite
  const ana = await restart(t, a)
  t.ok(ana.rooms.get(roomId).member, 'the owner’s device answers it again')
  const b = await openAccount(t, swarmB)
  const bId = await b.account.roomList.joinRoom(invite)
  t.alike(b.account.rooms.get(bId).base.key, ana.rooms.get(roomId).base.key, 'Bruno is in')

  // An invite past its time isn't answered after a restart
  const room = ana.rooms.get(roomId)
  const inv = await room.base.view.findOne('@capy/invites', {})
  await room.base.append(Dispatch.encode('@capy/add-invite', { ...inv, expires: Date.now() - 1 }))
  await room.base.update()
  const again = await restart(t, a)
  t.is(again.rooms.get(roomId).member, null, 'nobody answers on its topic')
  const c = await openAccount(t, swarmC)
  const joining = c.account.roomList.joinRoom(invite)
  await new Promise((resolve) => setTimeout(resolve, 1000))
  t.is(c.account.rooms.size, 1, 'Carla is still asking')
  await c.account.close()
  await t.exception(joining)
})

test('should erase at the start a secure room whose time ran out, and what a crash left', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const a = await openAccount(t, swarm)
  const timed = await a.account.roomList.addRoom('Timed', { at: 1 }, { secure: true })
  const kept = await a.account.roomList.addRoom('Kept', { at: 2 }, { secure: true })
  const broken = await a.account.roomList.addRoom('Broken', { at: 3 }, { secure: true })
  await a.account.close()

  // Its time runs out while Capy is closed
  const saved = JSON.parse(fs.readFileSync(stateFile(a.secureDir, timed), 'utf8'))
  fs.writeFileSync(stateFile(a.secureDir, timed), JSON.stringify({ ...saved, eraseAt: Date.now() }))
  // What a crash leaves: a create cut short (no state), a state that doesn't read, another
  // identity's room (a log out that didn't finish) and something that isn't a room at all
  const left = (name) => path.join(a.secureDir, name)
  fs.mkdirSync(left('cut-short'))
  fs.mkdirSync(left('garbled'))
  fs.writeFileSync(stateFile(a.secureDir, 'garbled'), '{"v":1,')
  fs.mkdirSync(left('theirs'))
  const theirs = { ...saved, identity: 'cc'.repeat(32) }
  fs.writeFileSync(stateFile(a.secureDir, 'theirs'), JSON.stringify(theirs))
  fs.writeFileSync(left('.DS_Store'), '')

  // and a room that no longer opens is erased, never left half there
  const again = new Account(a.store.namespace('account'), swarm, {
    identity: a.identity,
    secureDir: a.secureDir
  })
  t.teardown(() => again.close(), { order: -1 })
  const openRoom = again.roomOpen._openRoom
  again.roomOpen._openRoom = function (id, room) {
    if (id === broken) return Promise.reject(new Error('boom'))
    return openRoom.call(this, id, room)
  }
  await again.ready()
  t.alike(fs.readdirSync(a.secureDir), [kept], 'only the room that lasts is left')
  t.alike(
    (await again.roomList.getRooms()).map((room) => room.name),
    ['Kept']
  )
})

test('should keep each secure room’s directory out of backups, made and at the start (13.1)', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  // What main is asked to mark: each directory, there and still empty (nothing of the room in
  // it yet) when it's a new room's
  const marked = []
  const unbackup = (dir) => marked.push({ dir, files: fs.readdirSync(dir) })
  const a = await openAccount(t, swarmA, { unbackup })
  const b = await openAccount(t, swarmB, { unbackup })
  const roomId = await a.account.roomList.addRoom('Cabinet', { at: 1 }, { secure: true })
  t.alike(marked, [{ dir: path.join(a.secureDir, roomId), files: [] }], 'marked as it’s made')
  const [{ invite }] = await a.account.roomList.getRooms()
  const bId = await b.account.roomList.joinRoom(invite)
  t.alike(marked[1], { dir: path.join(b.secureDir, bId), files: [] }, 'and as it’s joined')
  t.is(marked.length, 2, 'once each')
  await a.account.roomList.addRoom('Open', { at: 2 })
  t.is(marked.length, 2, 'an open room has no directory of its own')

  // The rooms a 1.0.7 made, which no mark was asked for, get one at the next start; one whose
  // time ran out, and what a crash left, are removed instead
  marked.length = 0
  const before = await openAccount(t, swarmA)
  const old = await before.account.roomList.addRoom('Old', { at: 3 }, { secure: true })
  const timed = await before.account.roomList.addRoom('Timed', { at: 4 }, { secure: true })
  t.is(marked.length, 0)
  await before.account.close()
  const saved = JSON.parse(fs.readFileSync(stateFile(before.secureDir, timed), 'utf8'))
  fs.writeFileSync(stateFile(before.secureDir, timed), JSON.stringify({ ...saved, eraseAt: 0 }))
  fs.mkdirSync(path.join(before.secureDir, 'cut-short'))
  await restart(t, before, { unbackup })
  t.alike(
    marked.map(({ dir }) => dir),
    [path.join(before.secureDir, old)],
    'only the room that opens again'
  )
  t.ok(marked[0].files.includes('room.json'), 'nothing moved: its state is where it was')

  // A mark that fails never holds a room up
  const failing = await openAccount(t, swarmB, {
    unbackup: () => {
      throw new Error('no tmutil')
    }
  })
  const kept = await failing.account.roomList.addRoom('Kept', { at: 5 }, { secure: true })
  t.ok(failing.account.roomOpen._room(kept).base.writable, 'the room is made all the same')
})

test('should seal a secure room’s file with the keychain, and read a plain one (13.2)', async (t) => {
  const sealer = keychain()
  const state = {
    identity: 'aa'.repeat(32),
    key: crypto.randomBytes(32),
    keyPair: crypto.keyPair(),
    lobby: null,
    eraseAt: Date.now() + MINUTE,
    joined: 5,
    verified: new Set()
  }
  const plain = secure.stateText(state)
  t.is(await secure.savedText(state), plain, 'no sealer: written as before')
  t.is(
    await secure.savedText(state, { seal: () => Promise.resolve(null) }),
    plain,
    'nor where it can’t seal'
  )
  const text = await secure.savedText(state, sealer)
  const outer = JSON.parse(text)
  t.alike(Object.keys(outer), ['v', 'identity', 'eraseAt', 'sealed'])
  t.is(outer.v, 2)
  t.is(outer.eraseAt, state.eraseAt, 'when it’s erased, readable without the keychain')
  t.absent(text.includes(b4a.toString(state.key, 'hex')), 'and the key isn’t in it')
  const opened = await secure.savedState(text, sealer)
  t.is(opened.identity, state.identity)
  t.alike(opened.state.key, state.key, 'the keychain that sealed it opens it')
  t.is(opened.state.joined, 5)
  // A plain one, a 1.0.7's, opens as it always did
  const old = await secure.savedState(plain, sealer)
  t.alike(old.state.key, state.key)
  t.is(old.eraseAt, state.eraseAt)
  // One no keychain here opens: what a start needs, but no state
  for (const other of [null, keychain(), { open: () => Promise.resolve('not json') }]) {
    const locked = await secure.savedState(text, other)
    t.alike(
      { ...locked, state: locked.state },
      {
        identity: state.identity,
        eraseAt: state.eraseAt,
        state: null
      }
    )
  }
  // A seal that opens to another identity's state is not this room's
  const theirs = await secure.savedText({ ...state, identity: 'bb'.repeat(32) }, sealer)
  const swapped = JSON.stringify({ ...outer, sealed: JSON.parse(theirs).sealed })
  t.is((await secure.savedState(swapped, sealer)).state, null)
  // A sealed file that doesn't read is nothing
  for (const change of [{ identity: 1 }, { eraseAt: 'soon' }, { sealed: 2 }, { sealed: '%%' }]) {
    const broken = JSON.stringify({ ...outer, ...change })
    t.is(await secure.savedState(broken, sealer), null, Object.keys(change)[0])
  }
  for (const nothing of [undefined, 'not json', 'null', '{"v":3}']) {
    t.is(await secure.savedState(nothing, sealer), null)
  }
})

test('should open a sealed secure room after a restart, seal a plain one, and erase one it can’t open (13.2)', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const sealer = keychain()
  const fileOf = (id) => JSON.parse(fs.readFileSync(stateFile(side.secureDir, id), 'utf8'))
  // A room from before, written plain by an app with no sealing (a 1.0.7)
  const side = await openAccount(t, swarm)
  const plainId = await side.account.roomList.addRoom('Plain', { at: 1 }, { secure: true })
  t.is(fileOf(plainId).v, 1)
  // It opens with sealing on, which seals what it makes, and the plain one on its next write
  let account = await restart(t, side, { sealer })
  t.ok(account.roomOpen._room(plainId).base.writable, 'the plain one opens')
  const sealedId = await account.roomList.addRoom('Sealed', { at: 2 }, { secure: true })
  const key = account.roomOpen._room(sealedId).base.encryptionKey
  t.is(fileOf(sealedId).v, 2, 'sealed as it’s made')
  t.alike(filesWith(side.secureDir, b4a.from(b4a.toString(key, 'hex'))), [], 'its key in no file')
  await account.roomList._keep(plainId)
  t.is(fileOf(plainId).v, 2, 'the plain one sealed')
  account = await restart(t, side, { sealer })
  t.ok(account.roomOpen._room(sealedId).base.writable, 'both open again')
  t.ok(account.roomOpen._room(plainId).base.writable)
  t.is(account.roomList.takeUnreadable(), 0)

  // Where nothing seals (no keychain, Linux's basic_text, main silent) it's written plain
  account = await restart(t, side, { sealer: { ...sealer, seal: () => Promise.resolve(null) } })
  await account.roomList._keep(sealedId)
  t.is(fileOf(sealedId).v, 1, 'written as before')
  account = await restart(t, side, { sealer })
  await account.roomList._keep(sealedId)
  t.is(fileOf(sealedId).v, 2)

  // The keychain was reset: neither opens, both are erased here, and the view is told once
  account = await restart(t, side, { sealer: keychain() })
  t.alike(fs.readdirSync(side.secureDir), [], 'erased, as one whose time ran out')
  t.alike(await account.roomList.getRooms(), [])
  t.is(account.roomList.takeUnreadable(), 2, 'told once')
  t.is(account.roomList.takeUnreadable(), 0)
})
