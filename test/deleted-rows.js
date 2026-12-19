const test = require('brittle')
const b4a = require('b4a')
const Hypercore = require('hypercore')
const HyperDB = require('hyperdb')
const Db = require('../spec/db')
const { readRow } = require('../workers/lib/rows')

// A row deleted from one of the collections apply deletes from, in the order that makes
// hyperbee 2.16.0 to 2.27.3's get() return it again: ten rows, one apply each (the ninth the
// median when the leaf splits), then one apply that adds a row and deletes that median
async function afterDelete(t, collection, rowOf) {
  const view = HyperDB.bee(new Hypercore(await t.tmp()), Db, { extension: false, autoUpdate: true })
  t.teardown(() => view.close())
  await view.ready()
  for (const n of [0x10, 0x20, 0x30, 0x40, 0x60, 0x70, 0x80, 0x90, 0x50, 0x08]) {
    await view.insert(collection, rowOf(n))
    await view.flush()
  }
  await view.insert(collection, rowOf(0x09))
  await view.delete(collection, rowOf(0x50))
  await view.flush()
  const listed = await view.find(collection, {}).toArray()
  return { view, row: rowOf(0x50), listed }
}

const bytes = (n, size = 32) => b4a.alloc(size, n)
const rows = {
  '@capy/claims': (n) => ({
    key: bytes(n),
    identity: bytes(0xaa),
    device: bytes(0xbb),
    since: 1,
    proof: bytes(1, 64)
  }),
  '@capy/edits': (n) => ({
    id: n.toString(16).padStart(2, '0'),
    key: bytes(0xaa),
    n: 1,
    at: 1,
    box: bytes(1, 16),
    wrapped: -1,
    proof: bytes(1, 64)
  }),
  '@capy/ballot-closes': (n) => ({
    ballot: 'poll/' + n.toString(16).padStart(2, '0'),
    counted: [],
    at: 1,
    key: bytes(0xaa),
    proof: bytes(1, 64)
  }),
  '@capy/pending-deletes': (n) => ({
    id: n.toString(16).padStart(2, '0'),
    key: bytes(0xaa),
    at: 1,
    proof: bytes(1, 64)
  }),
  '@capy/pending-edits': (n) => ({
    id: n.toString(16).padStart(2, '0'),
    key: bytes(0xaa),
    n: 1,
    at: 1,
    box: bytes(1, 16),
    wrapped: -1,
    proof: bytes(1, 64)
  }),
  '@capy/votes': (n) => ({
    ballot: 'poll/' + n.toString(16).padStart(2, '0'),
    choices: [0],
    n: 1,
    at: 1,
    key: bytes(0xaa),
    proof: bytes(1, 64)
  })
}

for (const [collection, rowOf] of Object.entries(rows)) {
  test(collection + ': a deleted row stays deleted when it is read', async (t) => {
    const { view, row, listed } = await afterDelete(t, collection, rowOf)
    t.is(listed.length, 10, 'iteration lists the ten left')
    t.is(await readRow(view, collection, row), null, 'and reading it finds nothing')
    // the hyperbee bug itself: once this fails, hyperbee is fixed and readRow can go back to get()
    t.ok(await view.get(collection, row), 'get() still returns the deleted row')
    const kept = rowOf(0x40)
    t.is(await readRow(view, collection, { ...kept, [Object.keys(kept)[0]]: undefined }), null)
    t.alike(
      await readRow(view, collection, kept),
      await view.get(collection, kept),
      'a row that is there reads as get() reads it'
    )
  })
}
