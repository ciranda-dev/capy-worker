const test = require('brittle')
const {
  prefsOf,
  merge,
  changed,
  migrated,
  viewOf,
  entryOf,
  applied,
  imported,
  withoutPrefs,
  isMessageId,
  isIdList,
  MAX_AT
} = require('../workers/lib/roomprefs')

const A = 'a'.repeat(64) // a writer key, as hex
const B = 'b'.repeat(64)
const item = { id: 'r1', name: 'Design', invite: 'yry', info: { at: 1 } }

test('should read only the prefs of a shape it knows (15.13)', (t) => {
  t.alike(prefsOf(undefined), {})
  t.alike(prefsOf(null), {})
  t.alike(prefsOf({ at: 1 }), {}, 'an entry from before 1.0.11')
  t.alike(prefsOf({ prefs: [] }), {})
  const prefs = {
    pin: { on: true, at: 5, by: A, extra: 'dropped' },
    mute: { on: false, at: 6, by: B },
    read: { until: '0017-x', at: 7, by: A }
  }
  t.alike(prefsOf({ prefs }), {
    pin: { on: true, at: 5, by: A },
    mute: { on: false, at: 6, by: B },
    read: { until: '0017-x', at: 7, by: A }
  })
  const bad = [
    null,
    'yes',
    { on: 'yes', at: 1, by: A },
    { on: true, at: -1, by: A },
    { on: true, at: 1.5, by: A },
    { on: true, at: MAX_AT + 1, by: A },
    { on: true, at: 1, by: 'nope' },
    { on: true, at: 1, by: 42 }
  ]
  for (const pin of bad) t.alike(prefsOf({ prefs: { pin, mute: pin } }), {}, 'no field')
  for (const until of ['', 'a\nb', 'x'.repeat(129), 7]) {
    t.alike(prefsOf({ prefs: { read: { until, at: 1, by: A } } }), {}, 'no read')
  }
})

test('should keep the newest change of each field, the same in any order', (t) => {
  const old = { pin: { on: true, at: 5, by: A }, read: { until: '0017-b', at: 5, by: A } }
  const later = { pin: { on: false, at: 6, by: B }, read: { until: '0017-a', at: 9, by: B } }
  t.alike(merge(old, later), {
    pin: { on: false, at: 6, by: B },
    read: { until: '0017-b', at: 5, by: A }
  })
  t.alike(merge(later, old), merge(old, later), 'whatever comes first')
  // The same time: the bigger writer key, on every device
  const tieA = { mute: { on: true, at: 7, by: A } }
  const tieB = { mute: { on: false, at: 7, by: B } }
  t.alike(merge(tieA, tieB), tieB)
  t.alike(merge(tieB, tieA), tieB)
  t.alike(merge({}, {}), {})
  t.alike(merge(old, {}), old, 'a record that says nothing of them keeps them')
})

test('should change a field later than what it saw, and read only forward', (t) => {
  const by = A
  t.is(changed({}, {}, { now: 10, by }), null, 'nothing asked')
  t.is(changed({}, undefined, { now: 10, by }), null)
  const pinned = changed({}, { pinned: true, muted: true }, { now: 10, by })
  t.alike(pinned, { pin: { on: true, at: 10, by }, mute: { on: true, at: 10, by } })
  t.is(changed(pinned, { pinned: true, muted: true }, { now: 20, by }), null, 'already so')
  // A clock behind still makes a change that wins
  const ahead = { pin: { on: true, at: 1000, by: B } }
  t.alike(changed(ahead, { pinned: false }, { now: 10, by }).pin, { on: false, at: 1001, by })
  t.alike(changed({}, { pinned: 'yes' }, { now: 10, by }), null)
  const read = changed({}, { read: '0017-b' }, { now: 30, by })
  t.alike(read, { read: { until: '0017-b', at: 30, by } })
  t.is(changed(read, { read: '0017-a' }, { now: 40, by }), null, 'never back')
  t.is(changed(read, { read: '0017-b' }, { now: 40, by }), null)
  t.is(changed({}, { read: '' }, { now: 40, by }), null)
  t.alike(changed(read, { read: '0017-c' }, { now: 40, by }).read.until, '0017-c')
  // A time out of bounds never goes in
  t.is(changed({}, { pinned: true }, { now: -5, by }).pin.at, 0)
  t.is(changed({}, { read: '0017-a' }, { now: -5, by }).read.at, 0)
  t.is(
    changed({ pin: { on: true, at: MAX_AT, by } }, { pinned: false }, { now: 1, by }).pin.at,
    MAX_AT
  )
})

test('should add what a device kept only where the list has no word', (t) => {
  const by = B
  const now = 100
  t.is(migrated({}, undefined, { now, by }), null, 'nothing kept')
  t.alike(migrated({}, { pin: 2, mute: true, read: '0017-a' }, { now, by }), {
    pin: { on: true, at: 2, by },
    mute: { on: true, at: 1, by },
    read: { until: '0017-a', at: now, by }
  })
  const chosen = { pin: { on: false, at: 50, by: A }, mute: { on: false, at: 50, by: A } }
  t.is(migrated(chosen, { pin: 3, mute: true }, { now, by }), null, 'a choice made since stays')
  t.alike(migrated(chosen, { pin: 3, read: '0017-a' }, { now, by }), {
    ...chosen,
    read: { until: '0017-a', at: now, by }
  })
  t.alike(migrated({}, { pin: 1 }, { now, by }), { pin: { on: true, at: 1, by } })
  for (const pin of [0, -1, 1.5, MAX_AT]) t.is(migrated({}, { pin }, { now, by }), null)
  t.is(migrated({}, { mute: 'yes' }, { now, by }), null)
})

test('should tell the window the list word, or null where it has none', (t) => {
  t.alike(viewOf({}), { pinned: null, pinnedAt: 0, muted: null, read: '' })
  const prefs = {
    pin: { on: true, at: 5, by: A },
    mute: { on: false, at: 6, by: A },
    read: { until: '0017-a', at: 7, by: A }
  }
  t.alike(viewOf(prefs), { pinned: true, pinnedAt: 5, muted: false, read: '0017-a' })
})

test('should write the whole entry, and keep what a record from before says', (t) => {
  const prefs = { pin: { on: true, at: 5, by: A } }
  const entry = entryOf(item, prefs)
  t.alike(entry, { id: 'r1', name: 'Design', invite: 'yry', info: { at: 1, prefs } })
  t.alike(item.info, { at: 1 }, 'the entry it came from stays as it was')
  t.alike(entryOf({ ...item, info: null }, {}).info, {})
  t.alike(entryOf(entry, {}).info, { at: 1 }, 'no prefs, no field')

  // A rename, a join or an app before 1.0.11: the list keeps its prefs
  t.alike(applied(entry, { ...item, name: 'Design 2' }), {
    ...item,
    name: 'Design 2',
    info: { at: 1, prefs }
  })
  t.is(applied(null, item), item, 'a room new to the list, as it comes')
  t.alike(applied(entry, { ...item, info: null }).info.prefs, entry.info.prefs)
  const off = { pin: { on: false, at: 9, by: B } }
  t.alike(applied(entry, entryOf(item, off)).info.prefs, off, 'the newer change')
  t.alike(applied(entryOf(item, off), entry).info.prefs, off, 'whatever the order')
  // Prefs of a shape it doesn't know: none
  t.alike(applied(null, { ...item, info: { at: 1, prefs: { pin: 'x' } } }).info, { at: 1 })

  t.is(withoutPrefs(undefined), undefined)
  t.is(withoutPrefs(item.info), item.info)
  t.alike(withoutPrefs(entry.info), { at: 1 })
})

test('should bring from a list it leaves only what is newer', (t) => {
  const here = entryOf(item, { pin: { on: true, at: 5, by: A } })
  t.is(imported(here, item), null, 'nothing there')
  t.is(imported(here, here), null, 'the same')
  const there = entryOf(item, {
    pin: { on: false, at: 3, by: B },
    mute: { on: true, at: 4, by: B }
  })
  t.alike(imported(here, there).info.prefs, {
    pin: { on: true, at: 5, by: A },
    mute: { on: true, at: 4, by: B }
  })
})

test('should check message ids and room ids', (t) => {
  t.ok(isMessageId('0017-a'))
  t.absent(isMessageId(''))
  t.absent(isMessageId(null))
  t.ok(isIdList([]))
  t.ok(isIdList(['r1', 'r2']))
  t.absent(isIdList('r1'))
  t.absent(isIdList([1]))
  t.absent(isIdList(['']))
  t.absent(isIdList(['x'.repeat(129)]))
  t.absent(isIdList(new Array(10001).fill('r')))
})
