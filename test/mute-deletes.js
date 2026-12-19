// Muting someone in a room deletes every message they wrote there, for everyone, in
// one signed record (purge-member) that goes with the mute and that apply checks on every peer.
// Peers here may run a modified app and append what an honest one never would
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Room = require('../workers/lib/room')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { record } = require('../workers/lib/checks')
const { KeyStore } = require('../workers/lib/shred')
const { createSwarms, newIdentity, linkKeys } = require('./helpers')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const noop = () => {}

async function until(fn, what = 'it') {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > 60000) throw new Error('timed out waiting for ' + what)
    await sleep(20)
  }
}

async function openRoom(t, swarm, { invite, identity, name = null } = {}) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', noop)
    if (!store.closing) store.replicate(connection)
  })
  const keys = new KeyStore(dir + '-keys.json')
  const room = new Room(store, swarm, { invite, identity, name, keys })
  t.teardown(async () => {
    await room.close()
    await store.close()
  })
  await room.ready()
  linkKeys(t, room)
  return { room, store, identity }
}

// The room's owner (the first, who made it as 'Team') and the people who joined it, one swarm
// each, and a spare swarm
async function people(t, count, spare = 0) {
  const swarms = await createSwarms(t, count + spare)
  const all = []
  for (let i = 0; i < count; i++) {
    const identity = await newIdentity()
    const invite = i === 0 ? null : await all[0].room.getInvite()
    const person = await openRoom(t, swarms[i], { invite, identity, name: 'Team' })
    if (i === 0) {
      await person.room.people.setOwner()
      await person.room.details.addRoomInfo()
    }
    all.push({ ...person, swarm: swarms[i] })
  }
  return { all, spare: swarms.slice(count), invite: await all[0].room.getInvite() }
}

async function append(person, blocks) {
  await person.room.base.append(blocks)
  await person.room.base.update()
}

// Everyone has what `person` wrote so far: a read receipt it moves after the rest reached them
// (a receipt is no post, so it lands from someone muted too)
let marks = 0
async function reached(everyone, person) {
  const until_ = String(Date.now()).padStart(15, '0') + '-' + String(++marks).padStart(8, '0')
  await person.room.people.setReceipt(until_)
  for (const other of everyone) {
    await until(
      async () => (await other.room.people.getReceipt(person.identity.key))?.until === until_,
      'the receipt'
    )
  }
}

function signed(room, signer, kind, fields, { key = signer.key, roomKey = room.hex } = {}) {
  const data = { at: Date.now(), ...fields, key }
  data.proof = signer.sign(signable[kind](roomKey, data))
  return data
}

const purgeOf = (room, signer, fields, opts) =>
  Dispatch.encode('@capy/purge-member', signed(room, signer, 'purge', fields, opts))
const muteOf = (room, signer, fields) =>
  Dispatch.encode('@capy/set-mute', signed(room, signer, 'mute', fields))

const idAt = (at) => String(at).padStart(15, '0') + '-' + b4a.toString(crypto.randomBytes(4), 'hex')

// A message in the clear (as before 9.2) written by `room`'s device and dated `at` (its id says
// so), signed by `signer` or by nobody
async function clearMessage(room, signer, text, { at = Date.now(), id = idAt(at) } = {}) {
  const proof = signer ? signer.sign(signable.message(room.hex, id, text)) : null
  await room.base.append(Dispatch.encode('@capy/add-message', { id, text, info: { at }, proof }))
  return id
}

const stored = (person, id) => person.room.base.view.get('@capy/messages', { id })
const deletedIn = async (person, id) => !!(await stored(person, id))?.deleted
const there = async (person, id) => {
  const message = await stored(person, id)
  return !!message && !message.deleted
}
const deletions = async (person) =>
  (await person.room.base.view.find('@capy/deletions', {}).toArray()).length

test('should check the shape of a purge (16bb)', (t) => {
  const key = crypto.randomBytes(32)
  const target = crypto.randomBytes(32)
  const proof = crypto.randomBytes(64)
  t.ok(record.purge({ key, target, upTo: 1, at: 1, proof }))
  t.absent(record.purge({ key, target: key, upTo: 1, at: 1, proof }), 'nobody purges themselves')
  t.absent(record.purge({ key: crypto.randomBytes(31), target, upTo: 1, at: 1, proof }))
  t.absent(record.purge({ key, target: crypto.randomBytes(31), upTo: 1, at: 1, proof }))
  t.absent(record.purge({ key, target, upTo: -1, at: 1, proof }))
  t.absent(record.purge({ key, target, upTo: 1, at: 1.5, proof }))
  t.absent(record.purge({ key, target, upTo: 1, at: 1, proof: b4a.alloc(0) }))
})

test('should delete everything someone muted wrote, on every device, only as the room allows (16bb)', async (t) => {
  t.timeout(300000)
  const { all: everyone, spare, invite } = await people(t, 5, 1)
  const [ana, bruno, cris, dani, eli] = everyone
  await ana.room.people.setRole(bruno.identity.key, 'admin')
  await ana.room.people.setRole(cris.identity.key, 'moderator')
  for (const person of everyone) {
    await until(
      async () => (await person.room.people.roleOf(cris.identity.key)) === 'moderator',
      'roles'
    )
    await until(
      async () => (await person.room.people.roleOf(bruno.identity.key)) === 'admin',
      'roles'
    )
  }
  // eve joins as an app before 9.3 does, saying nobody: her device has no identity in the room
  const eve = await openRoom(t, spare[0], { invite, identity: null })
  const all = [...everyone, eve]
  const target = dani.identity.key

  // What dani wrote: sealed messages (one with a reaction on it, one a reply in a thread), one in
  // the clear nobody signed from dani's device, one dani signed that eve's device carried, and one
  // dani took back already. And what stays: eve's unsigned one, cris's, ana's, and a line only
  // apply writes (a rename)
  const first = await dani.room.messages.addMessage('first', { at: Date.now() })
  const ask = await ana.room.messages.addMessage('a question', { at: Date.now() })
  const reply = await dani.room.messages.addMessage('an answer', {
    at: Date.now(),
    thread: ask,
    reply: ask
  })
  const legacy = await clearMessage(dani.room, null, 'nobody signed it')
  const carried = await clearMessage(eve.room, dani.identity, 'dani through eve')
  const unsigned = await clearMessage(eve.room, null, 'from nobody')
  const crisSays = await cris.room.messages.addMessage('cris stays', { at: Date.now() })
  const taken = await dani.room.messages.addMessage('taken back', { at: Date.now() })
  await dani.room.edits.deleteMessage(taken)
  await ana.room.details.rename('Renamed')
  await ana.room.messages.setReaction(first, '👍', true)
  const daniSays = [first, reply, legacy, carried]
  const stays = [ask, unsigned, crisSays]
  for (const person of all) {
    for (const id of [...daniSays, ...stays]) await until(() => there(person, id), 'everything')
    await until(() => deletedIn(person, taken), 'the one dani took back')
    await until(() => person.room.keys.has(first) && person.room.keys.has(reply), 'their keys')
  }

  // What the room refuses: a purge with no mute standing for it; then, once the owner muted dani
  // the way an app before 1.0.12 does (the mute alone), a member's purge, a moderator's, an
  // admin's of the owner, an admin's for the owner's mute, the owner's for another moment, one the
  // owner signed that says bruno, one signed for another room, a bad signature, one in no shape
  await append(ana, [purgeOf(ana.room, ana.identity, { target, upTo: Date.now() })])
  const upTo = Date.now()
  await append(ana, [muteOf(ana.room, ana.identity, { target, muted: true, at: upTo })])
  for (const person of everyone) await until(() => person.room.people.isMuted(target), 'the mute')
  const forDani = { target, upTo }
  await append(eli, [purgeOf(eli.room, eli.identity, forDani)])
  await append(cris, [purgeOf(cris.room, cris.identity, forDani)])
  await append(bruno, [
    purgeOf(bruno.room, bruno.identity, { target: ana.identity.key, upTo }),
    purgeOf(bruno.room, bruno.identity, forDani),
    purgeOf(bruno.room, ana.identity, forDani, { key: bruno.identity.key })
  ])
  await append(ana, [
    purgeOf(ana.room, ana.identity, { target, upTo: upTo - 1 }),
    purgeOf(ana.room, ana.identity, forDani, { roomKey: 'ff'.repeat(32) }),
    Dispatch.encode('@capy/purge-member', {
      key: ana.identity.key,
      ...forDani,
      at: 1,
      proof: crypto.randomBytes(64)
    }),
    Dispatch.encode('@capy/purge-member', {
      key: target,
      target,
      upTo,
      at: 1,
      proof: crypto.randomBytes(64)
    })
  ])
  for (const person of [eli, cris, bruno, ana]) await reached(everyone, person)
  for (const person of all) {
    for (const id of daniSays) t.ok(await there(person, id), 'nothing deleted')
    t.is(await person.room.people.purgedUpTo(target), null, 'and no purge counted')
  }

  // The admin mutes dani again, as the app does: the mute and the purge in one append. Every
  // device deletes all dani wrote, drops its keys, and keeps what anyone else wrote
  await bruno.room.people.setMute(target, true)
  const mute = await bruno.room.base.view.get('@capy/mutes', { target })
  t.ok(mute.at > upTo, 'a mute of its own')
  for (const person of all) {
    for (const id of daniSays) await until(() => deletedIn(person, id), 'dani’s messages deleted')
    await person.room.messageKeys.settled()
    t.is(await person.room.people.purgedUpTo(target), mute.at, 'up to the mute')
    for (const id of [first, reply]) {
      t.absent(person.room.keys.has(id), 'its key is gone from this device')
      t.ok(person.room.keys.isShredded(id))
    }
    const gone = await stored(person, first)
    t.is(gone.text, '')
    t.is(gone.box, null, 'its box is gone from the view')
    t.is(gone.deleted.by, bruno.identity.hex, 'deleted by the admin')
    t.is(gone.deleted.author, dani.identity.hex, 'and dani wrote it')
    t.is((await stored(person, reply)).info.thread, ask, 'the reply stays out of the room’s chat')
    t.ok(await deletedIn(person, taken), 'what dani took back stays deleted')
    for (const id of stays) t.ok(await there(person, id), 'what anyone else wrote stays')
  }

  // A replay of the purge changes nothing, and what dani posts while muted is skipped
  const purge = await ana.room.base.view.get('@capy/purges', { target })
  const count = await deletions(ana)
  await append(eli, [Dispatch.encode('@capy/purge-member', purge)])
  const muted = await dani.room.messages.addMessage('while muted', { at: Date.now() })
  await reached(everyone, eli)
  await reached(everyone, dani)
  for (const person of everyone) {
    t.is(await deletions(person), count, 'the replay deletes nothing more')
    t.is(await stored(person, muted), null, 'skipped while muted')
  }

  // Unmuted, dani writes again, and what was deleted stays deleted. A message of dani's dated up
  // to the cut-off that comes in now (from dani's device, or signed by dani through eve's) lands
  // deleted; nobody else's does, and one a delete waited for is deleted once
  await bruno.room.people.setMute(target, false)
  for (const person of everyone) {
    await until(async () => !(await person.room.people.isMuted(target)))
  }
  const back = await dani.room.messages.addMessage('back', { at: Date.now() })
  const old = await dani.room.messages.addMessage('from before the mute', { at: upTo - 1 })
  const oldCarried = await clearMessage(eve.room, dani.identity, 'old, through eve', {
    at: upTo - 1
  })
  const oldUnsigned = await clearMessage(eve.room, null, 'old, from nobody', { at: upTo - 1 })
  const oldCris = await clearMessage(cris.room, cris.identity, 'old, cris', { at: upTo - 1 })
  const early = idAt(Date.now())
  await ana.room.edits.deleteMessage(early)
  await reached(everyone, ana)
  await clearMessage(cris.room, cris.identity, 'deleted before it came', { id: early })
  await append(eli, [Dispatch.encode('@capy/purge-member', purge)]) // and a replay once unmuted
  for (const person of all) {
    await until(() => there(person, back), 'dani’s new message')
    for (const id of [old, oldCarried, early]) await until(() => deletedIn(person, id), 'deleted')
    await until(() => there(person, oldUnsigned), 'eve’s')
    await until(() => there(person, oldCris), 'cris’s')
    for (const id of daniSays) t.ok(await deletedIn(person, id), 'deleted stays deleted')
  }
  await reached(everyone, eli)
  for (const person of everyone) t.ok(await there(person, back), 'the replay takes nothing')

  // A purge reaches no further than its signer may still mute: bruno is no admin any more
  await ana.room.people.setRole(bruno.identity.key, 'member')
  for (const person of everyone) {
    await until(
      async () => (await person.room.people.roleOf(bruno.identity.key)) === 'member',
      'member'
    )
  }
  const later = await dani.room.messages.addMessage('bruno runs nothing now', { at: upTo - 2 })
  for (const person of all) await until(() => there(person, later), 'it lands')

  // A secure room has no mutes: no purge counts there
  const view = {
    findOne: (name) => Promise.resolve(name === '@capy/room-settings' ? { capacity: 2 } : null),
    get: () => Promise.resolve(null),
    insert: () => Promise.resolve(t.fail('a secure room keeps none'))
  }
  await ana.room.router.dispatch(purgeOf(ana.room, ana.identity, forDani), {
    view,
    base: null,
    from: ana.room.base.local.key
  })
})
