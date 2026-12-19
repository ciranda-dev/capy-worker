// The key box: a sealed message read while its author is offline, from copies of its
// secret wrapped to each device's prekey, which a blind peer keeps without opening. Peers here
// may run a modified app: they append what an honest one never would
const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Room = require('../workers/lib/room')
const { newSecret } = require('../workers/lib/shred')
const {
  KeyBox,
  PreKeys,
  encodeBlock,
  decodeBlock,
  wrap,
  unwrap,
  ROTATE,
  LIFETIME,
  HOLD,
  SKEW,
  MAX_COPIES,
  MAX_LOCAL,
  MAX_WAITING
} = require('../workers/lib/keybox')
const { createSwarms, newIdentity } = require('./helpers')
const { DAY, hex, idAt, until, people, prekeyOf } = require('./helpers/keybox')

const T0 = 1760000000000

// A room that answers what a KeyBox asks of it, without a network
function fakeRoom({ records = [], banned = [], removed = [], unknown = [], missing = [] }) {
  const has = (list, key) => list.some((other) => b4a.equals(other, key))
  const room = {
    records,
    hex: 'ab'.repeat(32),
    identity: { key: crypto.randomBytes(32), sign: () => b4a.alloc(64) },
    store: { get: () => null }, // no cores: the tests that need some give it a store
    emitted: [],
    added: [],
    appended: [],
    base: {
      local: { key: crypto.randomBytes(32) },
      encryptionKey: crypto.randomBytes(32),
      writable: true,
      append: (block) => Promise.resolve(room.appended.push(block)),
      view: {
        find: () => ({
          async *[Symbol.asyncIterator]() {
            yield* records
          }
        }),
        get: (name, { writer }) =>
          Promise.resolve(records.find((record) => b4a.equals(record.writer, writer)) || null)
      },
      system: {
        get: (key) => Promise.resolve(has(unknown, key) ? null : { isRemoved: has(removed, key) })
      },
      on() {},
      off() {}
    },
    people: { getBanned: () => Promise.resolve(new Set(banned.map(hex))) },
    messageKeys: {
      missingKeys: () => missing,
      settled: () => Promise.resolve(),
      addKeys: (entries) => Promise.resolve(room.added.push(...entries))
    },
    emit: (name) => room.emitted.push(name)
  }
  return room
}

test('should seal a secret to a prekey, and read blocks of copies only in their shape', (t) => {
  const pair = crypto.encryptionKeyPair()
  const secret = newSecret()
  const box = wrap(secret, pair.publicKey)
  t.is(box.byteLength, 80)
  t.alike(unwrap(box, pair), secret)
  t.is(unwrap(box, crypto.encryptionKeyPair()), null, 'another prekey opens nothing')
  t.is(wrap(secret, b4a.alloc(32)), null, 'no box to a key that is no point (a modified app)')

  const id = idAt(T0)
  const block = { id, copies: [{ prekey: pair.publicKey, box }] }
  t.alike(decodeBlock(encodeBlock(block)), block)
  t.is(decodeBlock(b4a.from('garbage in a keys core')), null)
  t.is(decodeBlock(b4a.alloc(0)), null)
  const other = encodeBlock(block)
  other[0] = 2
  t.is(decodeBlock(other), null, 'another version')
  t.is(decodeBlock(encodeBlock(block).subarray(0, 40)), null, 'cut short')
  t.is(decodeBlock(encodeBlock({ id: 'not\nan id', copies: [] })), null)
  const many = Array.from({ length: MAX_COPIES + 1 }, () => block.copies[0])
  t.is(decodeBlock(encodeBlock({ id, copies: many })), null, 'more copies than any send makes')
})

test('should keep prekeys in a file of their own, a new one a day, and destroy them for good', async (t) => {
  const dir = await t.tmp()
  const file = path.join(dir, 'keys', 'room.prekeys.json')
  const prekeys = new PreKeys(file)
  await prekeys.load()
  t.is(prekeys.newest, null, 'none yet')
  const first = await prekeys.rotate(T0)
  t.is(await prekeys.rotate(T0 + ROTATE - 1), null, 'one a day')
  const second = await prekeys.rotate(T0 + ROTATE)
  t.is(prekeys.newest, second)
  t.is(prekeys.get(first.publicKey), first)
  t.is(prekeys.get(crypto.randomBytes(32)), null)
  t.is((fs.statSync(file).mode & 0o777).toString(8), '600', 'only this user reads it')
  const secretHex = hex(first.secretKey)
  t.ok(fs.readFileSync(file, 'utf8').includes(secretHex))

  const again = new PreKeys(file)
  await again.load()
  t.alike(
    again.list.map((pair) => [hex(pair.publicKey), pair.at]),
    [first, second].map((pair) => [hex(pair.publicKey), pair.at]),
    'the same ones after a restart'
  )

  await prekeys.destroy([first])
  t.ok(
    first.secretKey.every((byte) => byte === 0),
    'zeroed in memory'
  )
  t.absent(fs.readFileSync(file, 'utf8').includes(secretHex), 'and gone from the file')
  t.absent(fs.readdirSync(path.dirname(file)).some((name) => name.endsWith('.tmp')))
  await prekeys.close()

  // What a file holds is read only in its shape; the newest MAX_LOCAL stay
  const good = (at) => ({
    publicKey: hex(crypto.randomBytes(32)),
    secretKey: hex(crypto.randomBytes(32)),
    at
  })
  const entries = [null, { publicKey: 'zz' }, { ...good(1), at: -1 }, { ...good(1), at: 'x' }]
  for (let i = 0; i < MAX_LOCAL + 2; i++) entries.push(good(T0 + i))
  fs.writeFileSync(file, JSON.stringify({ v: 1, prekeys: entries.reverse() }))
  const odd = new PreKeys(file)
  await odd.load()
  t.is(odd.list.length, MAX_LOCAL)
  t.is(odd.list[0].at, T0 + 2, 'the oldest go first')
  for (const saved of ['{ not json', JSON.stringify({ prekeys: 'none' })]) {
    fs.writeFileSync(file, saved)
    const broken = new PreKeys(file)
    await broken.load()
    t.is(broken.list.length, 0, 'it starts again')
  }

  // In memory only, it keeps at most MAX_LOCAL however the clock jumps
  const memory = new PreKeys()
  await memory.load()
  for (let i = 0; i < MAX_LOCAL + 3; i++) await memory.rotate(T0 + i * ROTATE)
  t.is(memory.list.length, MAX_LOCAL)
  t.is(memory.newest.at, T0 + (MAX_LOCAL + 2) * ROTATE)
})

test('should wrap to each other device still in the room, its own identity first, and no more', async (t) => {
  const records = []
  const room = fakeRoom({ records })
  const now = T0 + 10 * DAY
  const record = (fields = {}) => {
    const data = {
      writer: crypto.randomBytes(32),
      key: crypto.randomBytes(32),
      prekey: crypto.encryptionKeyPair().publicKey,
      core: crypto.randomBytes(32),
      at: now - DAY,
      ...fields
    }
    records.push(data)
    return data
  }
  const mine = record({ writer: room.base.local.key }) // this device
  const banned = record()
  room.people.getBanned = () => Promise.resolve(new Set([hex(banned.key)]))
  const ahead = record({ at: now + 2 * 60 * 60 * 1000 })
  const old = record({ at: now - LIFETIME })
  const removed = record()
  const gone = record()
  const closing = record()
  room.base.system.get = (key) => {
    if (b4a.equals(key, gone.writer)) return Promise.resolve(null)
    if (b4a.equals(key, closing.writer)) return Promise.reject(new Error('SESSION_CLOSED'))
    return Promise.resolve({ isRemoved: b4a.equals(key, removed.writer) })
  }
  const later = record({ at: now - 1000 })
  const earlier = record({ at: now - 2 * DAY })
  const myOther = record({ key: room.identity.key, at: now - 5 * DAY })
  const box = new KeyBox(room, new PreKeys())
  const targets = await box.targets(now)
  t.alike(targets, [myOther, later, earlier], 'own identity first, then the newest')
  for (const left of [mine, banned, ahead, old, removed, gone, closing]) {
    t.absent(targets.includes(left))
  }

  for (let i = 0; i < MAX_COPIES + 20; i++) record()
  t.is((await box.targets(now)).length, MAX_COPIES, 'MAX_COPIES at most')
})

test('should destroy a private half once nobody wraps to it and nothing of its window is locked', async (t) => {
  const missing = []
  const room = fakeRoom({ missing })
  const prekeys = new PreKeys()
  const box = new KeyBox(room, prekeys)
  const old = await prekeys.rotate(T0)
  const kept = await prekeys.rotate(T0 + ROTATE)
  box.now = () => T0 + LIFETIME - 1
  t.is(await box.expire(), 0, 'nobody wraps to it any more only after LIFETIME')

  box.now = () => T0 + LIFETIME + DAY / 2
  missing.push(idAt(T0 + 3 * DAY)) // locked here, and sent in its window
  t.is(await box.expire(), 0, 'kept while a message of its window is locked')
  missing[0] = idAt(T0 - 2 * SKEW) // before its window
  t.is(await box.expire(), 1, 'destroyed once none is')
  t.is(prekeys.get(old.publicKey), null)
  t.is(prekeys.list.length, 1)

  missing[0] = idAt(T0 + ROTATE + DAY)
  box.now = () => T0 + ROTATE + LIFETIME + HOLD
  t.is(await box.expire(), 1, 'and at the latest HOLD after it expired, whatever is locked')
  t.is(prekeys.get(kept.publicKey), null)
})

test('should look for a bounded number of copies at once, and stop when the room closes', async (t) => {
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const nobody = { writer: crypto.randomBytes(32), core: crypto.randomBytes(32) }
  const room = fakeRoom({ records: [nobody] })
  room.store = store
  const box = new KeyBox(room, new PreKeys())
  await box.open()
  t.is(room.appended.length, 1, 'its prekey, before anything it sends')
  const from = hex(nobody.writer)
  const messages = []
  for (let i = 0; i < MAX_WAITING + 10; i++) {
    messages.push({ id: idAt(T0 + i), info: { from, wrapped: i } })
  }
  const own = { id: idAt(T0 - 1), info: { from: hex(room.base.local.key), wrapped: 0 } }
  const nowhere = { id: idAt(T0 - 2), info: { from, wrapped: -1 } }
  const stranger = { id: idAt(T0 - 3), info: { from: hex(crypto.randomBytes(32)), wrapped: 0 } }
  box.seek([own, nowhere, stranger, messages[0], messages[0]])
  t.is(box.waiting.size, 2, 'its own, one with no place and the same one twice are skipped')
  await until(() => box.waiting.size === 1, 'a writer with no prekey has no copies')
  box.seek(messages)
  t.is(box.waiting.size, MAX_WAITING, 'the rest wait for another look')
  await until(() => room.emitted.length === 1, 'its keys core goes to the blind peers')

  // A delete clears only a block of that message's copies, in a core this device has
  const writer = crypto.randomBytes(32)
  room.records.push({ writer, core: box.core.key }, { writer: nobody.core, core: writer })
  await box.core.append(encodeBlock({ id: idAt(5), copies: [] }))
  const at = (id, from, wrapped) => ({ id, info: { from: hex(from), wrapped } })
  const none = { blocks: 0, bytes: 0 }
  t.alike(await box.clear(at(idAt(7), writer, 0)), none, "another message's block stays")
  t.alike(await box.clear(at(idAt(5), writer, 'x')), none, 'no place')
  t.alike(await box.clear(at(idAt(5), crypto.randomBytes(32), 0)), none, 'a writer with no prekey')
  t.alike(await box.clear(at(idAt(5), nobody.core, 0)), none, 'a core this device never had')
  // With its bytes, for the disk to give them back (reclaim.js)
  const block = encodeBlock({ id: idAt(5), copies: [] })
  t.alike(
    await box.clear(at(idAt(5), writer, 0)),
    { blocks: 1, bytes: block.byteLength },
    'its own'
  )
  t.alike(await box.clear(at(idAt(5), writer, 0)), none, 'once')
  await box.close()
  await until(() => box.waiting.size === 0, 'the waits end with the room')
  box.seek(messages)
  t.is(box.waiting.size, 0, 'none once closed')
  await box.tick()
  t.alike(room.added, [])
})

test('should publish a new prekey as the days go, once this device can write', async (t) => {
  const [a] = await people(t, 1)
  const box = a.room.keybox
  const first = await prekeyOf(a)
  t.ok(first, 'one from the start')
  t.is(await box.publish(), false, 'not twice')
  box.now = () => first.at + ROTATE
  a.room.base.emit('writable') // as when a removed device is let in again
  await until(async () => (await prekeyOf(a)).at === first.at + ROTATE, 'a new one')
  t.is(a.room.prekeys.list.length, 2, 'the one before stays, for what was wrapped to it')

  // A tick that fails leaves the next one to try again
  const rotate = a.room.prekeys.rotate
  a.room.prekeys.rotate = () => Promise.reject(new Error('disk full'))
  await t.exception(box.tick(), /disk full/)
  a.room.prekeys.rotate = rotate
  box.now = () => first.at + 2 * ROTATE
  await box.tick()
  t.is((await prekeyOf(a)).at, first.at + 2 * ROTATE)

  // The room stops letting this device write while it publishes (a removed device)
  await a.room.prekeys.rotate(first.at + 3 * ROTATE)
  const append = a.room.base.append
  a.room.base.append = () => Promise.reject(new Error('Not writable'))
  t.is(await box.publish(), false, 'nothing written, and no throw')
  a.room.base.append = append
})

test('should close what it opened when a room can’t keep its prekeys', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const blocker = path.join(dir, 'a-file')
  fs.writeFileSync(blocker, 'not a folder')
  const store = new Corestore(path.join(dir, 'store'))
  t.teardown(() => store.close())
  const room = new Room(store, swarm, {
    identity: await newIdentity(),
    prekeys: new PreKeys(path.join(blocker, 'room.prekeys.json'))
  })
  await t.exception(room.ready(), /ENOTDIR|EEXIST|not a directory/i)
  t.ok(room.keybox.closed, 'its key box closed with it')
  t.ok(room.keybox.core.closed, 'and its keys core')
})
