// The writers of a room this device refused as a flood, kept per room in a file of its
// own so the refusal lasts a restart, capped, and dropped once the room took the writer out
const RoomGuard = require('../workers/lib/room-guard')
const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const { Refusals, MAX } = require('../workers/lib/refusals')

const key = (n) => n.toString(16).padStart(64, '0')

test('should keep a room’s refused writers in a file of its own, and read them back', async (t) => {
  const file = path.join(await t.tmp(), 'cleared', 'room.refused.json')
  const refusals = new Refusals(file)
  await refusals.load() // none yet
  t.is(refusals.list().length, 0)
  await refusals.add(key(1), 1000)
  await refusals.add(key(1), 2000) // already there: kept as it was
  await refusals.add('not a key') // nothing that isn't a writer's key
  t.ok(refusals.has(key(1)))
  t.absent(refusals.has('not a key'))
  t.alike(JSON.parse(await fs.promises.readFile(file, 'utf8')), {
    v: 1,
    refused: { [key(1)]: { reason: 'flooding', at: 1000 } }
  })
  t.is(fs.statSync(file).mode & 0o777, 0o600, 'readable by this user only')
  // two changes at once: the second write waits and picks up both
  await Promise.all([refusals.add(key(2), 3000), refusals.add(key(3), 4000)])
  const again = new Refusals(file)
  await again.load()
  t.alike(again.list(), [key(1), key(2), key(3)], 'read back after a restart')
  await again.delete([key(2), key(9)])
  await again.delete([key(9)]) // nothing of it here: nothing written
  await again.close()
  const third = new Refusals(file)
  await third.load()
  t.alike(third.list(), [key(1), key(3)], 'a writer taken out goes')
})

test('should read only what a refused list can hold, and cap it', async (t) => {
  const dir = await t.tmp()
  const file = path.join(dir, 'room.refused.json')
  await fs.promises.writeFile(file, 'not json')
  const broken = new Refusals(file)
  await broken.load()
  t.is(broken.list().length, 0, 'a file that can’t be read refuses nobody')

  await fs.promises.writeFile(
    file,
    JSON.stringify({
      v: 1,
      refused: {
        [key(1)]: { reason: 'flooding', at: 5 },
        [key(2)]: { reason: 'bad-block', at: 5 }, // no file for a bad block
        [key(3)]: { reason: 'flooding', at: 'soon' },
        [key(4)]: null,
        nothex: { reason: 'flooding', at: 5 }
      }
    })
  )
  const some = new Refusals(file)
  await some.load()
  t.alike(some.list(), [key(1)], 'only a flood, with its time, by a writer’s key')
  await fs.promises.writeFile(file, JSON.stringify({ v: 1 }))
  const empty = new Refusals(file)
  await empty.load()
  t.is(empty.list().length, 0)

  const many = {}
  for (let i = 1; i <= MAX + 5; i++) many[key(i)] = { reason: 'flooding', at: i }
  await fs.promises.writeFile(file, JSON.stringify({ v: 1, refused: many }))
  const capped = new Refusals(file)
  await capped.load()
  t.is(capped.list().length, MAX, 'no more than the cap is read')
  await capped.add(key(MAX + 100), 1)
  t.is(capped.list().length, MAX, 'nor kept: the oldest goes')
  t.absent(capped.has(key(1)))
  t.ok(capped.has(key(MAX + 100)))
  await capped.close()

  // a write that fails rejects for its caller, and the next one still goes
  const blocked = new Refusals(path.join(file, 'inside-a-file.json'))
  await t.exception(blocked.add(key(8)))
  await t.exception(blocked.add(key(9)))
  t.ok(blocked.has(key(9)), 'kept in memory all the same')
  await blocked.close()

  // memory only (a secure room, a test): nothing is written anywhere
  const memory = new Refusals()
  await memory.load()
  await memory.add(key(7))
  t.ok(memory.has(key(7)))
  await memory.delete([key(7)])
  t.absent(memory.has(key(7)))
  await memory.close()
})

test('should drop a refused writer the room took out, and keep the others (1.0.10)', async (t) => {
  const person = (n) => b4a.toString(b4a.alloc(32, n), 'hex')
  const refusals = new Refusals()
  for (let i = 1; i <= 5; i++) await refusals.add(key(i))
  const whose = {
    [key(1)]: person(1),
    [key(2)]: person(2),
    [key(3)]: person(3),
    [key(4)]: person(4)
  }
  const departures = {
    [person(2)]: { back: false }, // left
    [person(3)]: { back: true } // left and came back
  }
  const self = {
    refusals,
    people: { getBanned: async () => new Set([person(1)]) },
    base: {
      view: {
        get: async (name, { key }) => departures[b4a.toString(key, 'hex')] || null
      }
    }
  }
  await RoomGuard.prototype._pruneRefusals.call({
    room: self,
    _whoseWriter: async (writer) => whose[writer] || null
  })
  // banned and left go; back, still in, and a writer nobody is named for stay
  t.alike(refusals.list(), [key(3), key(4), key(5)])
  const none = {
    refusals: new Refusals(),
    people: { getBanned: () => t.fail('nothing to look up') }
  }
  await RoomGuard.prototype._pruneRefusals.call({ room: none })
})
