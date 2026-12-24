const { performance } = require('perf_hooks')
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
const { createSwarms, waitFor, memoryWords, newIdentity, storage } = require('./helpers')
const { signable, sameLineage } = require('../workers/lib/identity')
const { deviceLabel } = require('../workers/lib/devices')
const { isWriter } = require('../workers/lib/keybox')
const { STATUS, NO_HEAD, FLAGS } = require('../workers/lib/watchlink')
const { LinkChannel } = require('../workers/lib/watchchannel')

const SLOW = { timeout: 120000 }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const hex = (buffer) => b4a.toString(buffer, 'hex')
const stateOf = (emitter, state) => waitFor(emitter, 'watch-link', (view) => view.state === state)

async function until(fn, what = 'it', ms = 30000) {
  const start = performance.now()
  while (!(await fn())) {
    if (performance.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await sleep(25)
  }
}

async function wordsDevice(t, swarm, { mirrored = false } = {}) {
  const dir = await storage(t)
  const store = new Corestore(dir)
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

function writersIn(store) {
  return async (room) => {
    const keyPair = crypto.keyPair()
    const core = store.get({ keyPair, encryption: { key: room.encryptionKey } })
    await core.ready()
    return { key: core.key, keyPair, core }
  }
}

function indexed(room) {
  return async () => {
    await room.base.ack()
    return room.base.indexedLength === room.base.length
  }
}

function watchOn(t, wrist, opts) {
  const watch = new Watch(new LinkChannel(wrist, { lookEvery: 200 }), opts)
  t.teardown(() => watch.mailbox.close())
  return watch
}

async function typed(account, watch) {
  const nameplate = String(Math.floor(Math.random() * 10000)).padStart(4, '0')
  const view = account.links.createWatchLink({ nameplate, secret: watch.secret })
  await watch.dial(nameplate).dialled
  return view
}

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

  const writer = watch.writers[0]
  const [head] = watch.heads
  t.alike(head.key, room.base.local.key, 'the head its first block links: this device’s writer')
  const adding = Dispatch.decode((await room.base.local.get(head.length - 1)).node.value)
  t.is(adding.name, '@capy/add-writer', 'at the block that added the watch’s writer')
  t.alike(adding.value.key, writer.key)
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
            list[0],
            { ...list[1], proof: stranger.sign(signable.join(topic, { writer: list[1].key })) },
            other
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
    const { statuses, heads } = await account.links._addWatchWriters(list, sent, {
      lineage: watch2.welcome.lineage,
      writer: watch2.writer
    })
    t.alike(statuses, [STATUS.refused, STATUS.refused, STATUS.refused, STATUS.gone])
    t.alike(heads, [NO_HEAD, NO_HEAD, NO_HEAD, NO_HEAD], 'no head where none was added')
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

test(
  'should add a watch the account already has to the rooms joined since, asking nothing',
  SLOW,
  async (t) => {
    const [swarm, wrist] = await createSwarms(t, 2)
    const { session, store, account } = await wordsDevice(t, swarm)
    const design = await account.roomList.addRoom('Design', { at: 1 })
    const made = new Map()
    const writerFor = async (room) => {
      if (!made.has(room.id)) made.set(room.id, await writersIn(store)(room))
      return made.get(room.id)
    }
    const first = watchOn(t, wrist, { writerFor })
    const asking = stateOf(session, 'asking')
    await typed(account, first)
    const ran = first.run()
    await asking
    account.links.answerWatchLink(true)
    await ran
    const { device, writer } = first
    await until(
      () => isWriter(account._live.get(design).room.base, made.get(design).key),
      'its writer in Design'
    )

    const later = await account.roomList.addRoom('Later', { at: 2 })
    const states = []
    session.on('watch-link', (view) => states.push(view.state))
    const again = async (watch) => {
      const nameplate = String(Math.floor(Math.random() * 10000)).padStart(4, '0')
      const ended = waitFor(session, 'watch-link', (view) =>
        ['added', 'failed'].includes(view.state)
      )
      account.links.createWatchLink({ nameplate, secret: watch.secret }, { again: true })
      await watch.dial(nameplate).dialled
      await watch.run()
      return await ended
    }

    const same = watchOn(t, wrist, { device, writer, writerFor })
    const view = await again(same)
    t.is(view.state, 'added')
    t.is(view.again, true, 'said as a link the app made by itself')
    t.absent(states.includes('asking'), 'the person is asked nothing')
    const status = (id) => same.statuses[same.welcome.rooms.findIndex((room) => room.id === id)]
    t.is(status(later), STATUS.added)
    t.is(status(design), STATUS.added, 'already its writer there: nothing is written')
    const [laterHead, designHead] = [later, design].map(
      (id) => same.heads[same.welcome.rooms.findIndex((room) => room.id === id)]
    )
    t.ok(laterHead.key, 'the block that added it to the new room')
    t.is(designHead.key, null)
    t.alike(same.welcome.lineage, first.welcome.lineage, 'the lineage it was given at its link')
    t.is(same.welcome.since, first.welcome.since)
    await until(
      () => isWriter(account._live.get(later).room.base, made.get(later).key),
      'its writer in the new room'
    )
    t.is(
      (await account.devices.getDevices()).filter((one) => one.platform === 'watchos').length,
      1,
      'still one watch on the account'
    )

    const stranger = watchOn(t, wrist, { writerFor: writersIn(store) })
    const refused = await again(stranger)
    t.is(refused.state, 'failed')
    t.is(refused.reason, 'account')
    t.is(stranger.welcome, null, 'a watch the account doesn’t have gets nothing')

    const other = watchOn(t, wrist, { device: crypto.keyPair(), writer, writerFor })
    t.is((await again(other)).state, 'failed', 'nor one that names its writer with another key')
    t.is(other.welcome, null)

    const typing = '4821'
    account.links.createWatchLink({ nameplate: typing, secret: 'QK7M3X' })
    t.exception(
      () => account.links.createWatchLink({ nameplate: '4822', secret: 'QK7M3X' }, { again: true }),
      /being added/,
      'never over a link the person is in'
    )
    account.links.cancelWatchLink()

    await account.devices.removeDevice(hex(writer))
    const removed = watchOn(t, wrist, { device, writer, writerFor })
    const gone = await again(removed)
    t.is(gone.state, 'failed', 'nor one the person removed')
    t.is(gone.reason, 'account')
    t.is(removed.welcome, null)
  }
)

test(
  'should give no more history to a watch removed while it links, nor wait on a room that stalls',
  SLOW,
  async (t) => {
    const [swarm] = await createSwarms(t, 1)
    const { account } = await wordsDevice(t, swarm)
    const id = await account.roomList.addRoom('Design', { at: 1 })
    await account.messages.addMessage(id, 'Before the link', { at: Date.now() })
    let cancelled = 0
    const link = { watch: { writer: account.base.local.key }, cancel: () => cancelled++ }
    const given = await account.links._watchHistory(link, id, '', 100)
    t.is(given.keys.length, 1, 'one on the account gets the keys')
    link.watch.writer = crypto.randomBytes(32)
    t.is(await account.links._watchHistory(link, id, '', 100), null, 'one not on it any more, none')
    t.is(cancelled, 1, 'and its link ends')
    const live = account._live.get(id)
    account._live.set(id, { room: { getRoomInfo: () => new Promise(() => {}) } })
    await t.exception(account.links._watchHistory(link, id, '', 100), /can’t be read yet/)
    account._live.set(id, live)
  }
)

test('should link a watch only from the words device', SLOW, async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session, account } = await wordsDevice(t, swarm)
  t.is(account.links.watchLinkState(), null)
  t.exception(() => account.links.answerWatchLink(true), /No watch is waiting/)
  account.links.cancelWatchLink()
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
  t.is(
    linked.links.createWatchLink({ nameplate: '4821', secret: 'QK7M3X' }, { again: true }).state,
    'connecting',
    'a watch the account already has is linked again from any device'
  )
  linked.links.cancelWatchLink()
  Object.defineProperty(linked.base, 'writable', { value: false, configurable: true })
  t.exception(
    () => linked.links.createWatchLink({ nameplate: '4821', secret: 'QK7M3X' }, { again: true }),
    /Still waiting for your other devices/,
    'but not from one the account doesn’t write yet'
  )
  delete linked.base.writable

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
    const bare = new Room(store.namespace('bare'), swarm, { identity: me, prekeys: null })
    opened.push(bare)
    await bare.ready()
    t.is(await bare.members.forWatch(), null)

    const room = new Room(store.namespace('room'), swarm, {
      identity: me,
      prekeys: null,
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
    const [kept, banned] = [crypto.randomBytes(32), crypto.randomBytes(32)]
    for (const key of [kept, banned]) {
      await room.members.addWriter(key, {
        identity: bo.key,
        proof: bo.sign(signable.join(topic, { writer: key }))
      })
    }
    await room.members.addWriter(crypto.randomBytes(32))
    await room.base.update()
    const all = await room.members.forWatch()
    t.alike(all.topic, require('blind-pairing').decodeInvite(inv.invite).discoveryKey)
    t.is(all.last, 0, 'no message yet: the line that Bo joined is none')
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

test(
  'should give a watch the keys of a room’s history, newest first, and none of a secure room',
  SLOW,
  async (t) => {
    const { historyOf } = require('../workers/lib/watchhistory')
    const { editKeyId, open } = require('../workers/lib/shred')
    const [swarm, wrist] = await createSwarms(t, 2)
    const { session, store, account } = await wordsDevice(t, swarm)
    const design = await account.roomList.addRoom('Design', { at: 1 })
    const cabinet = await account.roomList.addRoom('Cabinet', { at: 2 }, { secure: true })
    const ids = []
    for (let i = 0; i < 4; i++) {
      ids.push(await account.messages.addMessage(design, 'Message ' + i, { at: Date.now() + i }))
    }
    await account.messages.addMessage(cabinet, 'Only here', { at: Date.now() })
    await account.messages.deleteMessage(design, ids[1])
    await account.messages.editMessage(design, ids[2], 'Edited')
    const room = account._live.get(design).room
    const edited = async () => {
      const edit = await room.messages._editOf(ids[2])
      return edit && room.keys.has(editKeyId(edit)) ? editKeyId(edit) : null
    }
    await until(edited, 'the edit and its key')
    await until(async () => (await room.base.view.get('@capy/messages', { id: ids[1] })).deleted)

    const first = await historyOf(room, '', 2)
    t.alike(
      first.keys.map((one) => one.id),
      [ids[3], await edited()],
      'the newest, an edited one by its edit’s key'
    )
    t.is(first.last, false)
    t.is(first.before, ids[2])
    t.alike(first.keys[0].author, session.identity.key)
    t.alike(first.keys[0].writer, room.base.local.key)
    t.alike(first.keys[0].secret, room.keys.get(ids[3]))
    const second = await historyOf(room, first.before, 2)
    t.alike(
      second.keys.map((one) => one.id),
      [ids[0]],
      'never a deleted one'
    )
    t.is(second.before, ids[0])
    t.alike(await historyOf(room, second.before, 2), { before: ids[0], last: true, keys: [] })
    const none = { before: '', last: true, keys: [] }
    t.alike(await historyOf(account._live.get(cabinet).room, '', 2), none, 'none of a secure room')
    t.is(await historyOf(undefined, '', 2), null, 'nothing yet of one not open here')
    const unsigned = {
      getRoomInfo: () => Promise.resolve(null),
      base: {
        view: {
          find: () => ({
            toArray: () => Promise.resolve([{ id: ids[0], box: b4a.alloc(1), info: {} }])
          })
        }
      },
      messages: { _editOf: () => Promise.resolve(null), verifyMessage: () => null },
      keys: { get: () => crypto.randomBytes(32) }
    }
    t.alike((await historyOf(unsigned, '', 2)).keys, [], 'nor one nobody signed')

    const watch = watchOn(t, wrist, {
      writerFor: writersIn(store),
      history: { parts: 4, rooms: [{ room: 0, before: '' }] }
    })
    const asking = stateOf(session, 'asking')
    await typed(account, watch)
    const ran = watch.run()
    await asking
    account.links.answerWatchLink(true)
    await ran
    t.alike(
      watch.welcome.rooms.map((one) => one.id),
      [design],
      'the secure room never named'
    )
    const [batch] = watch.given
    t.is(batch.last, true)
    t.alike(
      batch.keys.map((one) => one.id),
      [ids[3], await edited(), ids[0]]
    )
    const kept = await room.base.view.get('@capy/messages', { id: ids[3] })
    t.alike(
      open(kept.box, batch.keys[0].secret, room.messageKeys._aad(ids[3])),
      { text: 'Message 3' },
      'its key opens it'
    )
  }
)
