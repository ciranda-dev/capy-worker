const test = require('brittle')
const b4a = require('b4a')
const {
  savedOf,
  isBoardRecord,
  mayReplace,
  libraryOf,
  PER_PERSON,
  MAX_ELEMENTS
} = require('../workers/lib/library')

// The room's library of saved boards: the pure side; the room's apply, the account and
// the pipe are in test/room-boards.js, test/account-call-notes.js and test/ipc-calls.js
const ID = '001760850000000-0a1b2c3d'
const CALL = '001760940000000-0a1b2c3d'
const ANA = b4a.alloc(32, 1)
const BEA = b4a.alloc(32, 2)
const ELEMENT = { id: 'lane', data: { type: 'lane' }, at: 1 }

test('should read a board to save from the view', (t) => {
  t.alike(
    savedOf({ name: '  Sprint\n board ', template: 'scrum', from: CALL, elements: [ELEMENT] }),
    {
      name: 'Sprint board',
      template: 'scrum',
      from: CALL,
      elements: [ELEMENT]
    }
  )
  t.alike(savedOf({ name: 'x', elements: [ELEMENT] }).template, '', 'no template')
  for (const bad of [
    null,
    'x',
    { name: '', elements: [ELEMENT] },
    { name: 7, elements: [ELEMENT] },
    { name: 'x'.repeat(81), elements: [ELEMENT] },
    { name: 'x', template: 'Not one', elements: [ELEMENT] },
    { name: 'x', template: 3, elements: [ELEMENT] },
    { name: 'x', from: 'x', elements: [ELEMENT] },
    { name: 'x', elements: [] },
    { name: 'x', elements: 'x' },
    { name: 'x', elements: new Array(MAX_ELEMENTS + 1).fill(ELEMENT) }
  ]) {
    t.exception(() => savedOf(bad), JSON.stringify(bad)?.slice(0, 60))
  }
})

test('should know a saved-board record this app could have written', (t) => {
  const record = {
    id: ID,
    name: 'Retro',
    template: 'retro-ssc',
    from: CALL,
    count: 12,
    deleted: false,
    at: 5
  }
  t.ok(isBoardRecord(record))
  t.ok(isBoardRecord({ ...record, template: '', from: '' }))
  t.ok(isBoardRecord({ ...record, name: '', deleted: true }), 'a removed one keeps no name')
  for (const bad of [
    { ...record, id: 'x' },
    { ...record, name: '' },
    { ...record, name: ' padded ' },
    { ...record, name: 'a\nb' },
    { ...record, template: 'NO' },
    { ...record, from: 'x' },
    { ...record, count: -1 },
    { ...record, count: 1.5 },
    { ...record, count: MAX_ELEMENTS + 1 },
    { ...record, deleted: 'no' },
    { ...record, at: -1 }
  ]) {
    t.absent(isBoardRecord(bad), JSON.stringify(bad))
  }
})

test("should let only a board's author change it, newer, and a removal stays", (t) => {
  const current = { key: ANA, deleted: false, at: 5 }
  t.ok(mayReplace(null, { key: BEA, at: 1 }), 'the first copy of an id')
  t.ok(mayReplace(current, { key: ANA, at: 6 }))
  t.absent(mayReplace(current, { key: BEA, at: 6 }), 'not someone else')
  t.absent(mayReplace(current, { key: ANA, at: 5 }), 'not the same moment again')
  t.absent(mayReplace({ ...current, deleted: true }, { key: ANA, at: 9 }), 'never back')
  t.is(PER_PERSON, 200)
})

test('should list the library newest first, removed ones left out', (t) => {
  const record = (id, at, extra = {}) => ({
    id,
    name: id,
    template: '',
    from: '',
    count: 1,
    deleted: false,
    at,
    key: ANA,
    ...extra
  })
  const list = libraryOf([
    record('001000000000000-00000001', 1),
    record('001000000000000-00000002', 3),
    record('001000000000000-00000003', 3),
    record('001000000000000-00000004', 9, { deleted: true })
  ])
  t.alike(
    list.map((item) => item.id),
    ['001000000000000-00000003', '001000000000000-00000002', '001000000000000-00000001']
  )
  const tied = [record('001000000000000-00000005', 7), record('001000000000000-00000006', 7)]
  t.alike(
    libraryOf(tied).map((item) => item.id),
    libraryOf([...tied].reverse()).map((item) => item.id),
    'one order whatever came first'
  )
  t.is(list[0].by, b4a.toString(ANA, 'hex'))
  t.alike(Object.keys(list[0]), ['id', 'name', 'template', 'from', 'count', 'at', 'by'])
})
