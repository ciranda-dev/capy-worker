const RoomSpace = require('../workers/lib/room-space')
const RoomGuard = require('../workers/lib/room-guard')
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Room = require('../workers/lib/room')
const refuse = require('../workers/lib/refuse')
const { newFileId } = require('../workers/lib/roomfiles')
const { createSwarms, newIdentity } = require('./helpers')
const { openRoom, until, untilText, seen } = require('./helpers/malicious')

// A Files drive a modified app writes: its header names `contentFeed` (any core) as its blobs,
// and its one file's entry points at the first `size` bytes there. Resolves with the record's
// bytes fields
async function forgedDrive(room, { contentFeed, id, size }) {
  const Hyperdrive = require('hyperdrive')
  const drive = new Hyperdrive(room.store.namespace('evil-files'), {
    encryptionKey: room.base.encryptionKey
  })
  await drive.ready()
  drive.db.metadata.contentFeed = contentFeed // written with the header, at the first put
  const at = '/' + id + '/' + newFileId()
  await drive.put(at, b4a.alloc(size, 2))
  const fields = {
    drive: drive.key,
    path: at,
    seq: drive.version,
    size,
    hash: 'a'.repeat(64),
    type: '',
    seal: 'b'.repeat(64)
  }
  return { fields, close: () => drive.close() }
}

test('should never clear, download or purge a core a drive’s header names that isn’t its own (13.21)', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openRoom(t, swarmA, { identity: await newIdentity() })
  const b = await openRoom(t, swarmB, {
    invite: await a.room.getInvite(),
    identity: await newIdentity()
  })
  // the victim's own bytes: a block of A's room blobs core, which a legacy file of A's names
  const victim = a.room.blobs.core
  await a.room.blobs.put(b4a.alloc(1000, 1))
  t.is(await victim.count(0, victim.length), victim.length)

  const id = newFileId()
  const forged = await forgedDrive(b.room, { contentFeed: victim.key, id, size: 1000 })
  t.teardown(forged.close)
  await b.room.files.setFiles([{ op: 'file', id, name: 'trap.bin', ...forged.fields }])
  const [version] = await until(a.room, async () => {
    const versions = await a.room.files.getFileVersions(id)
    return versions.length ? versions : null
  }).then(() => a.room.files.getFileVersions(id))

  const drive = await a.room.drives.open(version.drive)
  await until(a.room, () => drive.blobs !== null)
  t.ok(b4a.equals(drive.blobs.core.key, victim.key), 'Hyperdrive takes the header’s word')
  t.absent(await a.room.drives._blobsOf(drive), 'the drives here don’t')
  t.ok(await drive.entry(version.path), 'its entry came') // and is on this device from now on

  t.absent(await a.room.drives.clear(version), 'Remove from this device clears nothing of it')
  t.absent(await a.room.drives.clear(version, { drop: true }), 'nor Remove from Files')
  t.absent(await a.room.drives.has(version))
  t.is(await victim.count(0, victim.length), victim.length, 'every block of A’s is here')

  const transfer = a.room.drives.download(version)
  await until(a.room, () => transfer.state === 'failed')
  t.is(transfer.error, 'That isn’t a drive of the room’s Files')

  const cores = await a.room.drives.coresOf([version.drive])
  const hex = (key) => b4a.toString(key, 'hex')
  t.absent(
    cores.some((key) => hex(key) === hex(victim.discoveryKey)),
    'a leave never purges it'
  )
  t.absent(
    cores.some((key) => hex(key) === hex(drive.core.discoveryKey)),
    'nor the fake drive'
  )
  const { isFilesCore } = require('../workers/lib/drives')
  t.absent(isFilesCore(victim), 'and blind peers and relays still carry it')
})

test('should refuse a drive key that names a core of this device’s, and still close (13.21)', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openRoom(t, swarmA, { identity: await newIdentity() })
  const b = await openRoom(t, swarmB, {
    invite: await a.room.getInvite(),
    identity: await newIdentity()
  })
  const id = newFileId()
  // B names A's own writer core (exclusive in A's Autobase) as the drive of a file
  const fields = {
    drive: a.room.base.local.key,
    path: '/' + id + '/' + newFileId(),
    seq: 1,
    size: 1,
    hash: 'a'.repeat(64),
    type: '',
    seal: 'b'.repeat(64)
  }
  await b.room.files.setFiles([{ op: 'file', id, name: 'trap.bin', ...fields }])
  await until(a.room, async () => (await a.room.files.getFileVersions(id)).length === 1)
  const [version] = await a.room.files.getFileVersions(id)
  await t.exception(a.room.drives.open(version.drive), /isn’t a drive/)
  await t.exception(a.room.drives.clear(version), /isn’t a drive/)
  // a core of this device's not open now: its key pair is here, so it's no one else's drive
  const own = a.store.get({ name: 'some-own-core' })
  await own.ready()
  const key = own.key
  await own.close()
  await t.exception(a.room.drives.open(key), /isn’t a drive/)
  await a.room.files._sweepFiles()
  const closed = a.room.close().then(() => 'closed')
  const late = new Promise((resolve) => setTimeout(() => resolve('hung'), 10000))
  t.is(await Promise.race([closed, late]), 'closed', 'the room closes')
})

test('should clear only a message’s own files on a delete, never a core its signer named for it (9.2)', async (t) => {
  const idEnc = require('hypercore-id-encoding')
  const { addLegacyMessage } = require('./helpers')
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openRoom(t, swarmA, { identity: await newIdentity() })
  const b = await openRoom(t, swarmB, {
    invite: await a.room.getInvite(),
    identity: await newIdentity()
  })
  await b.room.messages.addMessage('hello', { at: 1 })
  await untilText(a.room, 'hello')
  await a.room.blobs.put(b4a.alloc(1000, 1)) // A's own bytes
  const mine = a.room.blobs.core
  const writer = a.room.base.local
  const view = a.room.base.view.core
  const theirs = a.room.store.get({ key: b.room.base.local.key })
  await theirs.ready()
  t.teardown(() => theirs.close())
  const whole = async (core) => (await core.count(0, core.length)) === core.length

  // B's message names A's cores as its files, then B deletes it, and A frees up its space too
  const file = (core) => ({
    name: 'x',
    size: 1,
    type: '',
    blob: {
      key: idEnc.normalize(core.key),
      blockOffset: 0,
      blockLength: core.length,
      byteOffset: 0,
      byteLength: 1
    }
  })
  const id = await addLegacyMessage(b.room, 'trap', {
    at: 2,
    files: [file(mine), file(writer), file(view), file(b.room.base.local)]
  })
  await untilText(a.room, 'trap')
  t.is(await a.room.space.removeLocal(id), 0, 'Free up space takes nothing of A’s')
  await b.room.edits.deleteMessage(id)
  await until(a.room, async () => (await a.room.getMessage(id))?.deleted)
  await a.room.messageKeys.settled()
  t.ok(await whole(mine), 'A’s files are all here')
  t.ok(await whole(writer), 'and its writer core')
  t.ok(await whole(view), 'and the room’s view')
  t.ok(await whole(theirs), 'and a writer of the room, B’s own included')

  // an honest delete still clears: A's own message, its own blobs, on A and on B
  const put = await a.room.blobs.put(b4a.alloc(2000, 3))
  const own = await addLegacyMessage(a.room, 'mine', {
    at: 3,
    files: [{ name: 'y', size: 2000, type: '', blob: { key: idEnc.normalize(mine.key), ...put } }]
  })
  await untilText(b.room, 'mine')
  await a.room.edits.deleteMessage(own)
  await a.room.messageKeys.settled()
  t.absent(await mine.has(put.blockOffset), 'a delete of A’s own clears it on A')
})

test('should keep a person’s transcript of a call to its caps, and read a bounded number back (1.0.10)', async (t) => {
  const rules = require('../workers/lib/rules')
  const [swarmA] = await createSwarms(t, 1)
  const a = await openRoom(t, swarmA, { identity: await newIdentity() })
  const callId = '001760000300000-0b1c2d3e'
  const caps = {
    MAX_CALL_SEGMENTS: rules.MAX_CALL_SEGMENTS,
    MAX_CALL_CHARS: rules.MAX_CALL_CHARS
  }
  t.ok(caps.MAX_CALL_SEGMENTS >= 2 * 7200, 'over twice an utterance every 3 s for 6 h')
  t.ok(caps.MAX_CALL_CHARS >= 2 * 330000, 'over twice 900 characters a minute for 6 h')
  // the cap on characters, reached quickly: utterances of the most characters one may hold
  const text = 'x'.repeat(2000)
  const most = Math.floor(rules.MAX_CALL_CHARS / text.length)
  const batch = []
  for (let i = 0; i <= most; i++) {
    batch.push({ callId, startMs: i, endMs: i, text, lang: '' })
  }
  for (let i = 0; i < batch.length; i += 100) {
    await Promise.all(batch.slice(i, i + 100).map((segment) => a.room.calls.addSegment(segment)))
  }
  await a.room.base.update()
  t.is((await a.room.calls.getSegments(callId)).length, most, 'one past the cap is skipped')
  t.is((await a.room.calls.getSegments(callId, { limit: 10 })).length, 10, 'and reads are bounded')
})

test('should tell a core another room or the account uses (1.0.10)', (t) => {
  const key = (n) => b4a.alloc(32, n)
  const room = (n, open = true) => ({
    opened: open,
    closing: false,
    _coresHere: () => [crypto.discoveryKey(key(n))]
  })
  const hex = (n) => b4a.toString(crypto.discoveryKey(key(n)), 'hex')
  const self = room(1)
  const rooms = [self, room(2), room(3, false)]
  const base = {
    opened: true,
    key: key(10),
    local: { discoveryKey: crypto.discoveryKey(key(11)) },
    view: { core: { discoveryKey: crypto.discoveryKey(key(12)) } },
    store: { sessions: new Set([{ discoveryKey: crypto.discoveryKey(key(13)) }]) }
  }
  t.absent(Room.usedElsewhere(rooms, self, base, hex(1)), 'its own room isn’t elsewhere')
  t.ok(Room.usedElsewhere(rooms, self, base, hex(2)), 'another open room')
  t.absent(Room.usedElsewhere(rooms, self, base, hex(3)), 'a room not open')
  t.ok(Room.usedElsewhere(rooms, self, base, hex(10)), 'the account’s bootstrap')
  t.ok(Room.usedElsewhere(rooms, self, base, hex(13)), 'a core the account has open')
  t.absent(Room.usedElsewhere(rooms, self, base, hex(14)))
  t.absent(Room.usedElsewhere(rooms, self, null, hex(10)), 'no account yet')
})

test('should refuse a drive another room’s Files hold, decided before anything waits (1.0.10)', async (t) => {
  const { Drives } = require('../workers/lib/drives')
  const store = new Corestore(await t.tmp())
  const one = new Drives(store.namespace('one'), {
    encryptionKey: b4a.alloc(32, 1),
    mayCarry: () => true
  })
  const two = new Drives(store.namespace('two'), {
    encryptionKey: b4a.alloc(32, 1),
    mayCarry: () => true
  })
  t.teardown(async () => {
    await one.close()
    await two.close()
    await store.close()
  })
  const key = crypto.randomBytes(32) // someone else's drive, named in both rooms
  const [first, second] = await Promise.allSettled([one.open(key), two.open(key)])
  t.is(first.status, 'fulfilled', 'the first room opens it')
  t.is(second.status, 'rejected', 'the second is refused at once, not left waiting on the lock')
  t.ok(await one.open(key), 'and the first keeps it')
  await one.close()
  t.ok(await two.open(key), 'once it is let go, another may open it')
})

test('_mayClear refuses cores that aren’t a message’s own (1.0.10)', async (t) => {
  const Room = require('../workers/lib/room')
  const dkey = (n) => crypto.discoveryKey(b4a.alloc(32, n))
  const hex = (buf) => b4a.toString(buf, 'hex')
  const self = {
    hex: 'aa',
    base: {
      key: b4a.alloc(32, 10),
      local: { key: b4a.alloc(32, 11), discoveryKey: dkey(11) },
      view: { core: { discoveryKey: dkey(12) }, get: async () => null }
    },
    big: { mayPurge: async () => false },
    blobs: null,
    _elsewhere: () => false,
    clips: { _claims: async () => false }
  }
  self.base.key = b4a.alloc(32, 10)
  const mayClear = RoomSpace.prototype._mayClear
  const core = (n, secret) => ({
    key: b4a.alloc(32, n),
    discoveryKey: dkey(n),
    keyPair: secret ? { secretKey: b4a.alloc(64, 1) } : null
  })
  const msg = { id: 'm', info: { from: hex(b4a.alloc(32, 11)) } }
  // a big-file range whose core this device doesn't keep for this room
  t.absent(await mayClear.call({ room: self }, { big: true, key: 'k' }, core(30, false), msg))
  // a plain core this device doesn't own, not a writer, not Files, not elsewhere: cleared
  t.ok(await mayClear.call({ room: self }, { big: false, key: 'k' }, core(31, false), msg))
  // this device's own core, for a message it didn't send: refused
  const other = { id: 'm', info: { from: hex(b4a.alloc(32, 99)) } }
  t.absent(await mayClear.call({ room: self }, { big: false, key: 'k' }, core(32, true), other))
  // its own core, its own message, which the view claims: cleared
  self.clips._claims = async () => true
  t.ok(await mayClear.call({ room: self }, { big: false, key: 'k' }, core(33, true), msg))
})

test('drives with no store track their held drives in a loose map (1.0.10)', (t) => {
  const { Drives } = require('../workers/lib/drives')
  const drives = new Drives(null, { mayCarry: () => true })
  t.ok(drives._holders() instanceof Map, 'a Drives with no store’s core tracker still has one')
  t.is(drives._holders(), drives._holders(), 'the same one each time')
})

test('_stopWriterCore stops the core and clears only the un-applied overflow (1.0.10)', async (t) => {
  const Room = require('../workers/lib/room')
  const cleared = []
  let active = true
  const core = {
    key: b4a.alloc(32, 7),
    writable: false,
    length: 500,
    byteLength: 500 * 1000,
    setActive: (v) => (active = v),
    count: async (start, end) => end - start,
    clear: async (start, end) => cleared.push([start, end])
  }
  const destroyed = []
  const gave = []
  const writer = { core, length: 120, range: { destroy: () => destroyed.push(true) } }
  const self = {
    base: { activeWriters: { get: () => writer } },
    clips: { _giveBack: (bytes) => gave.push(bytes) }
  }
  await RoomGuard.prototype._stopWriterCore.call({ room: self }, b4a.toString(core.key, 'hex'))
  t.is(active, false, 'the core goes idle')
  t.alike(destroyed, [true], 'its prefetch is stopped')
  t.alike(cleared, [[120, 500]], 'only the blocks past what was linearized are cleared')
  t.alike(gave, [{ main: 380 * 1000 }], '1.0.12: and their space comes back')
  // our own writable core is never touched
  core.writable = true
  cleared.length = 0
  await RoomGuard.prototype._stopWriterCore.call({ room: self }, b4a.toString(core.key, 'hex'))
  t.alike(cleared, [], 'never this device’s own writer')
})

test('refuse is idempotent and keeps the first reason, by buffer or hex (1.0.10)', async (t) => {
  const root = new Corestore(await t.tmp())
  const store = new refuse.JudgedStore(root)
  t.teardown(async () => {
    await store.close()
    await root.close()
  })
  const seen = []
  store.on('refused', (key, reason) => seen.push(reason))
  const key = b4a.alloc(32, 21)
  store.refuse(key, 'flooding')
  store.refuse(b4a.toString(key, 'hex'), 'bad-block') // already refused: nobody is told twice
  t.alike(seen, ['flooding'])
  t.ok(store.isRefused(key))
  t.is(store.reasonOf(key), 'flooding')
  t.is(store.reasonOf(b4a.toString(key, 'hex')), 'flooding')
  t.is(store.reasonOf(b4a.alloc(32, 22)), null)
})

test('_mayClear refuses a Files core and one used elsewhere; the guard re-clears a refused writer (1.0.10)', async (t) => {
  const Room = require('../workers/lib/room')
  const { gate } = require('../workers/lib/drives')
  const dkey = (n) => crypto.discoveryKey(b4a.alloc(32, n))
  const self = {
    hex: 'aa',
    base: {
      key: b4a.alloc(32, 40),
      local: { key: b4a.alloc(32, 41), discoveryKey: dkey(41) },
      view: { core: { discoveryKey: dkey(42) }, get: async () => null }
    },
    big: { mayPurge: async () => true },
    blobs: null,
    _elsewhere: (id) => id === b4a.toString(dkey(44), 'hex'),
    clips: { _claims: async () => false }
  }
  const mayClear = RoomSpace.prototype._mayClear
  const msg = { id: 'm', info: { from: 'x' } }
  const core = (n) => ({ key: b4a.alloc(32, n), discoveryKey: dkey(n), keyPair: null })
  // a Files core (gated: known as Files') is never cleared for a message
  const files = { ...core(43), peers: [], on() {}, removeListener() {} }
  gate(files, () => true).stop()
  gate(files, () => true)
  t.absent(await mayClear.call({ room: self }, { key: 'k' }, files, msg), 'a Files core')
  t.absent(
    await mayClear.call({ room: self }, { key: 'k' }, core(44), msg),
    'a core another room uses'
  )

  // the guard, for a writer already refused that keeps pushing: its overflow is cleared again
  const stopped = []
  const refusedWriter = { core: { key: b4a.alloc(32, 45), writable: false, length: 10 }, length: 4 }
  const refusedHex = b4a.toString(refusedWriter.core.key, 'hex')
  const room = {
    closing: false,
    base: { activeWriters: [refusedWriter] },
    judged: { isRefused: (key) => key === refusedHex, refuse: () => t.fail('judged already') },
    _seenWriters: new Map(),
    _floodLimits: {}
  }
  const guard = { room, _stopWriterCore: async (key) => stopped.push(key) }
  await RoomGuard.prototype._guardWriters.call(guard)
  t.alike(stopped, [b4a.toString(refusedWriter.core.key, 'hex')])
  refusedWriter.core.length = 4 // nothing past what was linearized: nothing to do
  await RoomGuard.prototype._guardWriters.call(guard)
  t.is(stopped.length, 1)
})

test('a refused writer is acted on only by the room that has it, and named (1.0.10)', async (t) => {
  const Room = require('../workers/lib/room')
  const stopped = []
  const emitted = []
  const mine = b4a.alloc(32, 61)
  const person = b4a.alloc(32, 63)
  const self = {
    closing: false,
    base: { activeWriters: { has: (key) => b4a.equals(key, mine) } },
    floods: new Map(),
    emit: (name, info) => emitted.push([name, info])
  }
  const guard = {
    room: self,
    _stopWriterCore: async (key) => stopped.push(key),
    _whoseWriter: async () => b4a.toString(person, 'hex')
  }
  RoomGuard.prototype._onWriterRefused.call(
    guard,
    b4a.toString(b4a.alloc(32, 62), 'hex'),
    'flooding'
  )
  t.is(stopped.length + emitted.length, 0, 'another room’s writer: nothing here')
  await RoomGuard.prototype._onWriterRefused.call(guard, b4a.toString(mine, 'hex'), 'flooding')
  t.is(stopped.length, 1, 'its own: its core stops')
  t.alike(emitted, [
    [
      'writer-flooding',
      { key: b4a.toString(mine, 'hex'), reason: 'flooding', identity: b4a.toString(person, 'hex') }
    ]
  ])
  t.alike([...self.floods.values()], [emitted[0][1]], 'and kept, for an account that listens later')
  self.closing = true
  RoomGuard.prototype._onWriterRefused.call(guard, b4a.toString(mine, 'hex'), 'bad-block')
  t.is(stopped.length, 1, 'a closing room does nothing')
})

test('a refused writer is named by its claim, its signed join, or not at all (1.0.10)', async (t) => {
  const Room = require('../workers/lib/room')
  const claimed = b4a.alloc(32, 71)
  const joined = b4a.alloc(32, 72)
  const person = b4a.alloc(32, 73)
  const records = {
    '@capy/claims': new Map([[b4a.toString(claimed, 'hex'), { key: claimed, identity: person }]]),
    '@capy/writers': new Map([[b4a.toString(joined, 'hex'), { key: joined, identity: person }]])
  }
  const self = {
    base: {
      view: {
        get: async (name, { key }) => records[name].get(b4a.toString(key, 'hex')) || null,
        findOne: async (name, { gte }) => records[name].get(b4a.toString(gte.key, 'hex')) || null
      }
    }
  }
  const whose = (key) =>
    RoomGuard.prototype._whoseWriter.call({ room: self }, b4a.toString(key, 'hex'))
  t.is(await whose(claimed), b4a.toString(person, 'hex'), 'a device’s claim')
  t.is(await whose(joined), b4a.toString(person, 'hex'), 'its signed join')
  t.is(await whose(b4a.alloc(32, 74)), null, 'a writer that claimed nobody')
  self.base.view.get = self.base.view.findOne = async () => {
    throw new Error('closed')
  }
  t.is(await whose(claimed), null, 'a view that can’t be read')
})
