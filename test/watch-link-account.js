// Linking an Apple Watch to a real account: the words device's session, its rooms and
// its Settings → Devices, with the test's watch (helpers/watch.js) on a swarm of its own that dials
// the words device (watchchannel.js). Then the watch as a light writer in a room, as its kit
// writes there: blocks of its own core with no causal heads (Autobase.encodeValue's, as
// autobase-light-writer appends them), which every device of the room takes once the words device
// added the writer; and its removal, which takes it out of the account and the rooms as any linked
// device's does
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Autobase = require('autobase')
const IdentityKey = require('keet-identity-key')
const Session = require('../workers/lib/session')
const Account = require('../workers/lib/account')
const Mirror = require('../workers/lib/blind')
const createIPCHandler = require('../workers/lib/ipc')
const Dispatch = require('../spec/dispatch')
const { Watch } = require('./helpers/watch')
const { createSwarms, waitFor, memoryWords, newIdentity } = require('./helpers')
const { signable, sameLineage } = require('../workers/lib/identity')
const { deviceLabel } = require('../workers/lib/devices')
const { isWriter } = require('../workers/lib/keybox')
const { STATUS, FLAGS } = require('../workers/lib/watchlink')
const { LinkChannel } = require('../workers/lib/watchchannel')

const SLOW = { timeout: 120000 }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const hex = (buffer) => b4a.toString(buffer, 'hex')
const stateOf = (emitter, state) => waitFor(emitter, 'watch-link', (view) => view.state === state)

async function until(fn, what = 'it', ms = 30000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await sleep(25)
  }
}

// A words device, and the store the watch's writer cores live in
async function wordsDevice(t, swarm, { mirrored = false } = {}) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  // a mirror with no blind peer named yet (the watch's writers wait in it for the first one)
  const mirror = mirrored ? new Mirror(swarm.dht, store.namespace('blind-peering')) : null
  const session = new Session(store, swarm, memoryWords(), {
    mirror,
    device: { platform: 'darwin' },
    keysDir: dir + '-keys',
    secureDir: dir + '-secure'
  })
  t.teardown(async () => {
    await mirror?.close()
    await session.close()
    await store.close()
  })
  await session.ready()
  session.newWords()
  await session.create({ name: 'lia', look: 2 })
  const held = await watchStore(t, store)
  return { session, store: held, mirror, account: session.requireAccount() }
}

// The store the watch's writer cores live in, replicated with this computer's as a peer of the
// room's would be
async function watchStore(t, store) {
  const held = new Corestore(await t.tmp())
  const a = store.replicate(true)
  const b = held.replicate(false)
  a.pipe(b).pipe(a)
  t.teardown(async () => {
    a.destroy()
    b.destroy()
    await held.close()
  })
  return held
}

// What the watch makes for a room: a writer core of its own, in its store, encrypted as Autobase
// encrypts a writer's blocks (a v1 manifest's default encryption)
function writersIn(store) {
  return async (room) => {
    const keyPair = crypto.keyPair()
    const core = store.get({ keyPair, encryption: { key: room.encryptionKey } })
    await core.ready()
    return { key: core.key, keyPair, core }
  }
}

// Whether the room's tip is all indexed, once this device (its one indexer) acked what it holds
function indexed(room) {
  return async () => {
    await room.base.ack() // Autobase's documented ack
    return room.base.indexedLength === room.base.length
  }
}

// A watch on its own swarm, which dials the words device (watchchannel.js)
function watchOn(t, wrist, opts) {
  const watch = new Watch(new LinkChannel(wrist, { lookEvery: 200 }), opts)
  t.teardown(() => watch.mailbox.close())
  return watch
}

// Its code typed on the words device, then the watch dialling it: the link's first view
async function typed(account, watch) {
  const nameplate = String(Math.floor(Math.random() * 10000)).padStart(4, '0')
  const view = account.links.createWatchLink({ nameplate, secret: watch.secret })
  await watch.dial(nameplate).dialled
  return view
}

// The watch's signature, as its kit makes it: its own key, the lineage the words made for it
function signer(watch) {
  return (data) => IdentityKey.attestData(b4a.from(data), watch.device, watch.welcome.lineage)
}

test('should link a watch to the account: its entry, its rooms, its writers', SLOW, async (t) => {
  const [swarm, wrist] = await createSwarms(t, 2)
  const { session, store, mirror, account } = await wordsDevice(t, swarm, { mirrored: true })
  const design = await account.roomList.addRoom('Design', { at: 1 })
  const quiet = await account.roomList.addRoom('Quiet', { at: 2 })
  await account.messages.addMessage(quiet, 'older', { at: Date.now() - 60000 })
  await account.messages.addMessage(design, 'newest', { at: Date.now() })
  await account.readState.setRoomPrefs(quiet, { muted: true })
  const secret = await account.roomList.addRoom('Cabinet', { at: 3 }, { secure: true, capacity: 2 })

  const watch = watchOn(t, wrist, { writerFor: writersIn(store) })
  const asking = stateOf(session, 'asking')
  const started = await typed(account, watch)
  t.is(started.state, 'connecting')
  const ran = watch.run()
  const view = await asking
  const watchKey = hex(watch.writer)
  t.is(view.name + ' · ' + view.code, deviceLabel({ key: watch.writer, platform: 'watchos' }))
  t.alike(account.links.watchLinkState(), view)
  const own = account.devices._ownLabel()
  await until(() => watch.asked, 'the watch to hear whom to accept it on')
  t.alike(
    watch.asked,
    { name: own.name, platform: 'darwin', code: own.code },
    'whom to accept it on'
  )
  t.absent(
    (await account.devices.getDevices()).some((device) => device.key === watchKey),
    'not before Accept'
  )

  const added = stateOf(session, 'added')
  account.links.answerWatchLink(true)
  await ran
  const done = await added
  t.is(done.rooms, 2, 'its two open rooms, never the secure one')
  t.is(done.added, 2)
  t.alike(watch.statuses, [STATUS.added, STATUS.added])

  // What the watch got: the identity, its own lineage, the account, the rooms (newest first)
  const { welcome } = watch
  t.alike(welcome.identity, session.identity.key)
  t.alike(welcome.account, account.base.key)
  t.alike(welcome.encryptionKey, account.base.encryptionKey)
  t.alike(
    welcome.rooms.map((room) => room.id),
    [design, quiet]
  )
  t.absent(welcome.rooms.some((room) => room.id === secret))
  const [first, second] = welcome.rooms
  const room = account._live.get(design).room
  t.is(first.name, 'Design')
  t.alike(first.key, room.base.key)
  t.alike(first.encryptionKey, room.base.encryptionKey)
  t.is(first.flags, 0)
  t.is(second.flags, FLAGS.muted, 'muted on the list: the watch takes no topic there')
  t.alike(first.members, [{ identity: session.identity.key, name: 'lia' }])
  t.alike(first.writers, [{ key: room.base.local.key, member: 0 }])
  t.is(first.prekeys.length, 1, 'this device’s newest prekey: the watch wraps its replies to it')
  t.alike(first.prekeys[0].prekey, room.prekeys.newest.publicKey)
  t.is(first.prekeys[0].writer, 0)
  t.alike(
    (await room.members.forWatch({ max: 0 })).prekeys,
    [],
    'only the prekeys of writers it names'
  )

  // Settings → Devices: a linked device of its own, opened, by its type and code
  const listed = (await account.devices.getDevices()).find((device) => device.key === watchKey)
  t.is(listed.name, 'Watch · ' + view.code)
  t.is(listed.platform, 'watchos')
  t.ok(listed.linked && !listed.words && listed.opened && listed.current)
  t.is(listed.by, account.devices._ownLabel().name, 'added by this device')
  t.ok(listed.at >= welcome.since && welcome.since === listed.at)
  t.is(
    await account.devices.removeUnopened(),
    0,
    'it said it was open: never taken for one that didn’t come'
  )

  // Its writers are the room's, joined by its own lineage, on this device and every one
  const writer = watch.writers[0]
  const kept = await room.base.view.get('@capy/writers', { key: writer.key })
  t.alike(kept.identity, session.identity.key)
  const join = signable.join(hex(first.topic), { writer: writer.key })
  t.ok(sameLineage(kept.proof, join, welcome.lineage), 'signed by the watch')
  const filed = [...mirror.cores].filter(([core]) => b4a.equals(core.key, writer.key))
  t.ok(
    filed.length > 0 && filed.every(([, opts]) => b4a.equals(opts.referrer, room.base.key)),
    'filed for the blind peers under its room before the watch heard it was added'
  )
  await until(() => isWriter(room.base, writer.key), 'a writer of the room')

  // The watch writes as a light writer, no causal heads: its prekey (keybox.js), never a claim
  // (a claim by a device of the room's owner makes it an indexer: the next test)
  const sign = signer(watch)
  const prekeys = crypto.encryptionKeyPair()
  const prekey = {
    writer: writer.key,
    prekey: prekeys.publicKey,
    core: crypto.randomBytes(32),
    at: Date.now(),
    key: session.identity.key
  }
  prekey.proof = sign(signable.prekey(room.hex, prekey))
  await writer.core.append(Autobase.encodeValue(Dispatch.encode('@capy/set-prekey', prekey)))
  await until(() => room.base.view.get('@capy/prekeys', { writer: writer.key }), 'its prekey')
  await until(indexed(room), 'the room indexed as far as it goes')
  t.is(
    (await room.base.system.get(writer.key)).isIndexer,
    false,
    'a plain writer, never an indexer'
  )
  const targets = await room.keybox.targets(Date.now())
  t.ok(
    targets.some((target) => b4a.equals(target.prekey, prekeys.publicKey)),
    'a message sent here now is wrapped to the watch too'
  )
  t.ok(
    (await room.members.forWatch()).writers.some((one) => b4a.equals(one.key, writer.key)),
    'and the next snapshot names its writer'
  )

  // Removed from any device: out of the account, its lineage revoked in every room
  await account.devices.removeDevice(watchKey)
  await until(
    async () => (await room.members.getRevoked()).size > 0,
    'its lineage revoked in the room'
  )
  t.absent((await account.devices.getDevices()).some((device) => device.key === watchKey))
  const revoked = (await room.members.getRevoked()).get(session.identity.hex)
  t.ok(revoked.some((one) => b4a.equals(one, welcome.lineage)))
  const after = await room.keybox.targets(Date.now())
  t.absent(
    after.some((target) => b4a.equals(target.prekey, prekeys.publicKey)),
    'nothing is wrapped to it'
  )
  // What it signs from now on counts nowhere: once the revocation is indexed (a light writer's
  // block has no causal heads, so it is concurrent with what the room hasn't indexed yet)
  await until(indexed(room), 'the revocation indexed')
  const next = { ...prekey, prekey: crypto.encryptionKeyPair().publicKey, at: prekey.at + 1 }
  next.proof = sign(signable.prekey(room.hex, next))
  await writer.core.append(Autobase.encodeValue(Dispatch.encode('@capy/set-prekey', next)))
  await until(async () => (await room.base.system.get(writer.key)).length === 2, 'its block in')
  await sleep(300)
  const still = await room.base.view.get('@capy/prekeys', { writer: writer.key })
  t.alike(still.prekey, prekeys.publicKey, 'its new prekey refused')
})

test(
  'should make a writer that claims a device of the room’s owner an indexer',
  SLOW,
  async (t) => {
    // Why the watch never writes @capy/claim-writer: devices.applyClaim makes a device of the room's
    // owner an indexer with its first claim, and a light writer can't ack or sign the view, so the
    // room's indexing stops there for everyone
    const [swarm, wrist] = await createSwarms(t, 2)
    const { session, store, account } = await wordsDevice(t, swarm)
    const design = await account.roomList.addRoom('Design', { at: 1 })
    const watch = watchOn(t, wrist, { writerFor: writersIn(store) })
    const asking = stateOf(session, 'asking')
    await typed(account, watch)
    const ran = watch.run()
    await asking
    account.links.answerWatchLink(true)
    await ran
    const room = account._live.get(design).room
    const [writer] = watch.writers
    await until(() => isWriter(room.base, writer.key), 'a writer of the room')
    await until(indexed(room), 'the room indexed')
    const claim = {
      key: writer.key,
      identity: session.identity.key,
      device: watch.writer,
      since: watch.welcome.since
    }
    claim.proof = signer(watch)(signable.claim(room.hex, claim))
    await writer.core.append(Autobase.encodeValue(Dispatch.encode('@capy/claim-writer', claim)))
    await until(() => room.base.view.get('@capy/claims', { key: writer.key }), 'its claim')
    t.is((await room.base.system.get(writer.key)).isIndexer, true, 'an indexer that never acks')
    await account.messages.addMessage(design, 'after the claim', { at: Date.now() })
    for (let i = 0; i < 20; i++) await room.base.ack()
    await sleep(500)
    t.ok(room.base.indexedLength < room.base.length, 'the room indexes nothing more')
  }
)

test(
  'should refuse a writer that isn’t the watch’s own, a room twice, one it left',
  SLOW,
  async (t) => {
    const [swarm, wrist] = await createSwarms(t, 2)
    const { session, store, account } = await wordsDevice(t, swarm)
    const one = await account.roomList.addRoom('One', { at: 1 })
    const two = await account.roomList.addRoom('Two', { at: 2 })
    const three = await account.roomList.addRoom('Three', { at: 3 })
    await account.messages.addMessage(one, 'a', { at: Date.now() - 3000 })
    await account.messages.addMessage(two, 'b', { at: Date.now() - 2000 })
    await account.messages.addMessage(three, 'c', { at: Date.now() - 1000 })
    const stranger = await newIdentity()
    const watch = watchOn(t, wrist, {
      writerFor: writersIn(store),
      tamper: {
        writers: (list) => {
          const topic = hex(watch.welcome.rooms[1].topic)
          const other = { ...list[2], key: account._live.get(one).room.base.local.key }
          other.proof = signer(watch)(
            signable.join(hex(watch.welcome.rooms[2].topic), { writer: other.key })
          )
          return [
            list[0], // Three: its own
            { ...list[1], proof: stranger.sign(signable.join(topic, { writer: list[1].key })) },
            other // One: its join, for a key that is a writer there already
          ]
        }
      }
    })
    const asking = stateOf(session, 'asking')
    await typed(account, watch)
    const ran = watch.run()
    await asking
    account.links.answerWatchLink(true)
    await ran
    t.alike(watch.statuses, [STATUS.added, STATUS.refused, STATUS.refused])

    // the same room twice, a room it wasn't sent, and one left meanwhile
    const watch2 = watchOn(t, wrist, { writerFor: writersIn(store), stop: 'welcome' })
    const asking2 = stateOf(session, 'asking')
    await typed(account, watch2)
    const ran2 = watch2.run()
    await asking2
    account.links.answerWatchLink(true)
    await ran2
    await account.roomSettings.leaveRoom(two)
    const sent = account._watchLink.sent
    const list = [
      { room: 0, key: crypto.randomBytes(32), proof: b4a.alloc(10) },
      { room: 0, key: crypto.randomBytes(32), proof: b4a.alloc(10) },
      { room: 7, key: crypto.randomBytes(32), proof: b4a.alloc(10) },
      {
        room: sent.findIndex((room) => room.id === two),
        key: crypto.randomBytes(32),
        proof: b4a.alloc(10)
      }
    ]
    const statuses = await account.links._addWatchWriters(list, sent, {
      lineage: watch2.welcome.lineage,
      writer: watch2.writer
    })
    t.alike(statuses, [STATUS.refused, STATUS.refused, STATUS.refused, STATUS.gone])
  }
)

test('should add a watch removed before its writers came to no room', SLOW, async (t) => {
  const [swarm, wrist] = await createSwarms(t, 2)
  const { session, store, account } = await wordsDevice(t, swarm)
  await account.roomList.addRoom('Design', { at: 1 })
  const watch = watchOn(t, wrist, { writerFor: writersIn(store), stop: 'welcome' })
  const asking = stateOf(session, 'asking')
  await typed(account, watch)
  const ran = watch.run()
  await asking
  account.links.answerWatchLink(true)
  await ran
  await account.devices.removeDevice(hex(watch.writer))
  const room = [...account._live.values()][0].room
  await until(
    async () => (await room.members.getRevoked()).size > 0,
    'its lineage revoked in the room'
  )
  const added = stateOf(session, 'added')
  await watch.send(require('../workers/lib/watchlink').TYPE.writers, await watch._joins())
  const view = await added
  t.is(view.added, 0, 'its lineage is revoked: no room takes its join')
  const entry = await account.view.get('@capy/devices', { key: watch.writer })
  t.ok(entry.removed)
  t.is(entry.seen, entry.at, 'and its entry wasn’t touched')
})

test('should link a watch only from the words device', SLOW, async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session, account } = await wordsDevice(t, swarm)
  t.is(account.links.watchLinkState(), null)
  t.exception(() => account.links.answerWatchLink(true), /No watch is waiting/)
  account.links.cancelWatchLink() // nothing to cancel
  // a device that doesn't keep the words makes no lineage
  const identity = await newIdentity()
  const store = new Corestore(await t.tmp())
  const linked = new Account(store, swarm, { identity })
  t.teardown(async () => {
    await linked.close()
    await store.close()
  })
  await linked.ready()
  t.exception(
    () => linked.links.createWatchLink({ nameplate: '4821', secret: 'QK7M3X' }),
    /24 words/
  )

  // the window's messages
  const sent = []
  const ipc = createIPCHandler({ session, write: (data) => sent.push(JSON.parse(data)) })
  await ipc(JSON.stringify({ type: 'get-watch-link' }))
  t.alike(sent.pop(), { type: 'watch-link-state', state: 'none' })
  await ipc(JSON.stringify({ type: 'watch-link-start', nameplate: '12', secret: 'QK7M3X' }))
  t.is(sent.pop().message, 'Type the four digits your watch shows')
  await ipc(JSON.stringify({ type: 'watch-link-start', nameplate: '1234', secret: 'QK7M3X' }))
  t.is(sent.pop().state, 'connecting')
  await ipc(JSON.stringify({ type: 'get-watch-link' }))
  t.is(sent.pop().type, 'watch-link-state')
  await ipc(JSON.stringify({ type: 'watch-link-accept' }))
  t.is(sent.pop().message, 'No watch is waiting to be added')
  await ipc(JSON.stringify({ type: 'watch-link-decline' }))
  t.is(account.links.watchLinkState().state, 'declined')
  await ipc(JSON.stringify({ type: 'watch-link-start', nameplate: '1234', secret: 'QK7M3X' }))
  sent.pop()
  await ipc(JSON.stringify({ type: 'watch-link-cancel' }))
  t.is(account.links.watchLinkState().state, 'cancelled')
  t.is(sent.length, 0)
  // a window that opens again hears where it stands
  const resent = waitFor(session, 'watch-link')
  account.refresher.resend()
  t.is((await resent).state, 'cancelled')
})

test(
  'should give a watch what a room has of its writers now, and nothing of one with no invite',
  SLOW,
  async (t) => {
    const Room = require('../workers/lib/room')
    const [swarm] = await createSwarms(t, 1)
    const store = new Corestore(await t.tmp())
    const opened = []
    t.teardown(async () => {
      for (const one of opened) await one.close()
      await store.close()
    })
    const me = await newIdentity()
    const bo = await newIdentity()
    // a room whose invite this device doesn't have yet
    const bare = new Room(store.namespace('bare'), swarm, { identity: me, prekeys: null })
    opened.push(bare)
    await bare.ready()
    t.is(await bare.members.forWatch(), null)

    const room = new Room(store.namespace('room'), swarm, {
      identity: me,
      prekeys: null, // no key box: no prekeys to name
      name: 'Studio',
      info: { at: 1 }
    })
    opened.push(room)
    await room.ready()
    await room.details.addRoomInfo()
    await room.people.setOwner()
    await room.setProfile({ name: 'lia', look: 1, status: '', at: Date.now() })
    await room.members.claim(crypto.randomBytes(32), 1)
    const inv = await room.base.view.findOne('@capy/invites', {})
    const topic = hex(require('blind-pairing').decodeInvite(inv.invite).discoveryKey)
    // Bo's two writers, no profile; one of them removed with a ban later
    const [kept, banned] = [crypto.randomBytes(32), crypto.randomBytes(32)]
    for (const key of [kept, banned]) {
      await room.members.addWriter(key, {
        identity: bo.key,
        proof: bo.sign(signable.join(topic, { writer: key }))
      })
    }
    await room.members.addWriter(crypto.randomBytes(32)) // a writer that says nobody
    await room.base.update()
    const all = await room.members.forWatch()
    t.alike(all.topic, require('blind-pairing').decodeInvite(inv.invite).discoveryKey)
    t.is(all.last, 0, 'no message yet')
    t.alike(
      all.members.map((m) => m.name).sort(),
      ['', 'lia'],
      'by their profiles, none for one with no profile'
    )
    t.is(all.writers.length, 3, 'its own (by its claim), Bo’s two, never one that says nobody')
    t.alike(all.prekeys, [])
    t.is((await room.members.forWatch({ max: 1 })).writers.length, 1)
    await room.people.setBan(bo.key, true, [banned])
    await room.base.update()
    const after = await room.members.forWatch()
    t.is(after.writers.length, 2, 'a writer the ban took isn’t one')
  }
)
