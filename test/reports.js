// Reports to a room's owner and admins: anyone in an open room reports a
// message or a person, and only the devices of the people who run the room open it, never the
// reported person's, nor a member's, nor the reporter's own. Peers here may run a modified app and
// append what an honest one never would
const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const Dispatch = require('../spec/dispatch')
const createIPCHandler = require('../workers/lib/ipc')
const { signable } = require('../workers/lib/identity')
const { PreKeys } = require('../workers/lib/keybox')
const { newSecret, seal } = require('../workers/lib/shred')
const { wrap } = require('../workers/lib/keybox')
const { TEXT, COUNT, BYTES, PER_PERSON } = require('../workers/lib/limits')
const reports = require('../workers/lib/reports')
const AccountMembers = require('../workers/lib/account-members')
const { createSwarms, newIdentity } = require('./helpers')

const { REASONS, bodyOf, sealReport, openReport, isReportRecord, encodeCopies, decodeCopies } =
  reports
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// What a view's find gives back when it finds nothing: iterated, or as an array
const none = () => Object.assign((async function* () {})(), { toArray: () => Promise.resolve([]) })
const hex = (buffer) => b4a.toString(buffer, 'hex')
const ID = '001760000000000-0a0b0c0d'
const ROOM = 'ab'.repeat(32)
const TARGET = 'cd'.repeat(32)

async function until(fn, what = 'it', ms = 60000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await sleep(25)
  }
}

async function prekeysOf(n) {
  const all = []
  for (let i = 0; i < n; i++) {
    const prekeys = new PreKeys()
    await prekeys.rotate(Date.now())
    all.push(prekeys)
  }
  return all
}

const body = (fields = {}) => ({
  v: 1,
  target: TARGET,
  message: ID,
  reason: 'spam',
  note: 'look at this',
  ...fields
})

// ---- What a report says, sealed and opened

test('what a report says: a person, a message of theirs or none, a reason and a short note', (t) => {
  t.alike(bodyOf(body()), body(), 'a message of theirs')
  t.alike(bodyOf(body({ message: null })), body({ message: null }), 'or the person')
  t.alike(bodyOf({ ...body(), extra: 1 }), body(), 'only what a report says is kept')
  t.ok(bodyOf(body({ note: 'a'.repeat(TEXT.reportNote.max) })), 'a note at the limit')
  t.ok(bodyOf(body({ note: 'line one\nline two' })), 'of more than one line')
  for (const reason of REASONS) t.ok(bodyOf(body({ reason })), reason)
  t.is(bodyOf(null), null)
  t.is(bodyOf('a report'), null)
  t.is(bodyOf(body({ v: 2 })), null, 'another version')
  t.is(bodyOf(body({ target: 'nope' })), null)
  t.is(bodyOf(body({ target: 7 })), null)
  t.is(bodyOf(body({ message: 'not an id' })), null)
  t.is(bodyOf(body({ reason: 'boredom' })), null)
  t.is(bodyOf(body({ note: 7 })), null)
  t.is(bodyOf(body({ note: 'a'.repeat(TEXT.reportNote.max + 1) })), null, 'one past the limit')
})

test('a report opens with the prekey of a device it was sealed to, and nowhere else', async (t) => {
  const [admin, owner, member] = await prekeysOf(3)
  const sealed = sealReport(ROOM, ID, body(), [admin.newest.publicKey, owner.newest.publicKey])
  t.is(decodeCopies(sealed.copies).length, 2)
  t.ok(sealed.box.byteLength <= BYTES.report)
  const record = { id: ID, ...sealed }
  t.alike(openReport(ROOM, record, admin), body(), 'the admin’s device opens it')
  t.alike(openReport(ROOM, record, owner), body(), 'and the owner’s')
  t.is(openReport(ROOM, record, member), null, 'a member’s device has no copy')
  t.is(openReport(ROOM, record, null), null, 'nor one without prekeys')
  t.is(openReport('ef'.repeat(32), record, admin), null, 'nor under another room')
  t.is(openReport(ROOM, { ...record, id: '001760000000001-0a0b0c0d' }, admin), null, 'nor id')
  t.is(openReport(ROOM, { ...record, copies: b4a.from('nope') }, admin), null, 'nor bad copies')

  // A box that opens to something else isn't a report
  const secret = newSecret()
  const other = {
    id: ID,
    box: seal({ v: 2 }, secret, `capy/report\n${ROOM}\n${ID}`),
    copies: encodeCopies([
      { prekey: admin.newest.publicKey, box: wrap(secret, admin.newest.publicKey) }
    ])
  }
  t.is(openReport(ROOM, other, admin), null)

  // Nobody to seal it to (a key no box can be sealed to), and never more than the copies a
  // record takes
  t.is(sealReport(ROOM, ID, body(), [b4a.alloc(32)]), null)
  t.is(sealReport(ROOM, ID, body(), []), null)
  const many = Array.from({ length: COUNT.reportCopies + 3 }, () => admin.newest.publicKey)
  t.is(decodeCopies(sealReport(ROOM, ID, body(), many).copies).length, COUNT.reportCopies)
})

test('a report record as apply takes it, and its copies as an app writes them', async (t) => {
  const [prekeys] = await prekeysOf(1)
  const sealed = sealReport(ROOM, ID, body(), [prekeys.newest.publicKey])
  const good = { id: ID, key: b4a.alloc(32, 1), at: 1, ...sealed, proof: b4a.alloc(64, 2) }
  t.ok(isReportRecord(good))
  t.absent(isReportRecord({ ...good, id: 'nope' }))
  t.absent(isReportRecord({ ...good, key: b4a.alloc(31) }))
  t.absent(isReportRecord({ ...good, key: 'ab' }))
  t.absent(isReportRecord({ ...good, at: -1 }))
  t.absent(isReportRecord({ ...good, at: 1.5 }))
  t.absent(isReportRecord({ ...good, at: Date.UTC(3000, 0, 2) }))
  t.absent(isReportRecord({ ...good, box: b4a.alloc(0) }))
  t.absent(isReportRecord({ ...good, box: b4a.alloc(BYTES.report + 1) }))
  t.absent(isReportRecord({ ...good, box: 'box' }))
  t.absent(isReportRecord({ ...good, copies: b4a.alloc(3) }))
  t.absent(isReportRecord({ ...good, proof: b4a.alloc(0) }))
  t.absent(isReportRecord({ ...good, proof: b4a.alloc(BYTES.proof + 1) }))
  t.absent(isReportRecord({ ...good, proof: null }))

  const copy = { prekey: b4a.alloc(32, 3), box: b4a.alloc(80, 4) }
  t.is(decodeCopies('copies'), null)
  t.is(decodeCopies(b4a.from([9])), null, 'cut short')
  t.is(decodeCopies(encodeCopies([])), null, 'none')
  t.is(decodeCopies(encodeCopies(Array(COUNT.reportCopies + 1).fill(copy))), null, 'too many')
  t.is(decodeCopies(b4a.concat([encodeCopies([copy]), b4a.from([0])])), null, 'something after')
  t.alike(decodeCopies(encodeCopies([copy])), [copy])
})

// ---- In a room

function replicate(swarm, store) {
  const onconnection = (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  }
  for (const connection of swarm.connections) onconnection(connection)
  swarm.on('connection', onconnection)
}

async function openAccount(t, swarm, { identity, secureDir = null } = {}) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  replicate(swarm, store)
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    secureDir,
    keysDir: dir + '-keys',
    clearedDir: dir + '-cleared'
  })
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  return { account, dir }
}

function next(emitter, name, filter = () => true) {
  return new Promise((resolve) => {
    emitter.on(name, function onevent(...args) {
      if (!filter(...args)) return
      emitter.removeListener(name, onevent)
      resolve(args)
    })
  })
}

// ana owns the room and bruno runs it with her (an admin); cris and dani are members
async function fourAccounts(t) {
  const swarms = await createSwarms(t, 4)
  const ids = []
  const opened = []
  for (let i = 0; i < 4; i++) {
    ids.push(await newIdentity())
    opened.push(await openAccount(t, swarms[i], { identity: ids[i] }))
  }
  const accounts = opened.map((one) => one.account)
  const names = ['ana', 'bruno', 'cris', 'dani']
  for (let i = 0; i < 4; i++) {
    await accounts[i].roomList.setProfile({ name: names[i], look: i, status: '' })
  }
  const roomA = await accounts[0].roomList.addRoom('Team', { at: 1 })
  const invite = (await accounts[0].roomList.getRooms())[0].invite
  const rooms = [roomA]
  for (let i = 1; i < 4; i++) rooms.push(await accounts[i].roomList.joinRoom(invite))
  for (let i = 0; i < 4; i++) {
    await until(
      async () => (await accounts[i].members.getMembers(rooms[i])).length === 4,
      'members'
    )
  }
  await accounts[0].members.setRole(roomA, ids[1].hex, 'admin')
  for (let i = 0; i < 4; i++) {
    const live = accounts[i]._live.get(rooms[i])
    await until(async () => (await live.room.people.roleOf(ids[1].key)) === 'admin', 'the admin')
  }
  return { accounts, rooms, ids, opened, swarms }
}

test('a report reaches the room’s owner and admins alone, who act on it or let it go', async (t) => {
  const { accounts, rooms, ids, opened, swarms } = await fourAccounts(t)
  const [ana, bruno, cris, dani] = accounts
  const [roomA, roomB, roomC, roomD] = rooms
  const room = (i) => accounts[i]._live.get(rooms[i]).room

  // cris's device wraps to ana's and bruno's prekeys once it has them, never to dani's (whom it is
  // about) nor its own: a report of ana goes to bruno alone
  const prekeyIn = (i, of) =>
    room(i).base.view.get('@capy/prekeys', { writer: room(of).base.local.key })
  for (const of of [0, 1, 3]) await until(() => prekeyIn(2, of), 'the prekeys')
  t.is((await room(2).people.reportPrekeys(ids[3].key)).length, 2)
  t.alike(await room(2).people.reportPrekeys(ids[0].key), [(await prekeyIn(2, 1)).prekey])
  const said = await dani.messages.addMessage(roomD, 'buy my stuff', { at: Date.now() })
  const ana_ = await ana.messages.addMessage(roomA, 'welcome', { at: Date.now() })
  await until(async () => (await room(2).getMessage(said))?.text === 'buy my stuff', 'it lands')
  await until(async () => (await room(2).getMessage(ana_))?.text === 'welcome', 'and ana’s')

  // What a report must be
  const key = ids[3].hex
  await t.exception(cris.members.report(roomC, { key: 'nope', reason: 'spam' }), /identity key/)
  await t.exception(cris.members.report(roomC, { key: ids[2].hex, reason: 'spam' }), /That’s you/)
  await t.exception(cris.members.report(roomC, { key, reason: 'boredom' }), /reason must be one of/)
  await t.exception(cris.members.report(roomC, { key, reason: 'spam', note: 7 }), /at most 500/)
  const long = 'a'.repeat(TEXT.reportNote.max + 1)
  await t.exception(cris.members.report(roomC, { key, reason: 'spam', note: long }), /at most 500/)
  await t.exception(
    cris.members.report(roomC, { key, messageId: 'x', reason: 'spam' }),
    /message id/
  )
  await t.exception(
    cris.members.report(roomC, { key, messageId: ana_, reason: 'spam' }),
    /isn’t theirs, or it was deleted/
  )
  await t.exception(
    cris.members.report(roomC, { key, messageId: '001760000000000-0a0b0c0d', reason: 'spam' }),
    /isn’t theirs/
  )
  const stranger = (await newIdentity()).hex
  await t.exception(
    cris.members.report(roomC, { key: stranger, reason: 'spam' }),
    /aren’t in this room/
  )
  await t.exception(cris.members.report('nope', { key, reason: 'spam' }), /Room not found/)

  // cris reports dani's message: ana and bruno read it, with what it says
  const shown = next(ana, 'reports', (id, list) => id === roomA && list.length === 1)
  const id = await cris.members.report(roomC, {
    key,
    messageId: said,
    reason: 'spam',
    note: 'ads again'
  })
  const [, list] = await shown
  t.is(list[0].id, id)
  for (const [account, roomId] of [
    [ana, roomA],
    [bruno, roomB]
  ]) {
    await until(async () => (await account.members.getReports(roomId)).length === 1, 'the report')
    const [report] = await account.members.getReports(roomId)
    t.is(report.reason, 'spam')
    t.is(report.note, 'ads again')
    t.alike(report.from, { key: ids[2].hex, name: 'cris' })
    t.alike(report.target, { key, name: 'dani', muted: false, banned: false })
    // And what it said when it was reported, checked against its author's box
    t.alike(report.message, {
      id: said,
      text: 'buy my stuff',
      deleted: false,
      snapshot: 'checked'
    })
  }
  // ...and nobody else: not dani, whom it is about, nor cris, who sent it
  for (const i of [2, 3]) {
    await until(async () => (await room(i).base.view.get('@capy/reports', { id })) !== null)
    t.alike(await accounts[i].members.getReports(rooms[i]), [], 'no report for a member')
    t.alike(await room(i).people.openReports(), [], 'and no copy their device opens')
  }
  t.is((await room(0).base.view.get('@capy/reports', { id })).key.byteLength, 32)

  // A person reported, not a message; and the list says what the room did since
  const person = await cris.members.report(roomC, { key, reason: 'harassment' })
  await until(async () => (await ana.members.getReports(roomA)).length === 2, 'the second')
  const [newest] = await ana.members.getReports(roomA)
  t.is(newest.id, person)
  t.is(newest.message, null)
  t.is(newest.note, '')
  t.alike((await room(0).people.openReports({ limit: 1 })).length, 1, 'the newest, at most')
  await ana.members.setMuted(roomA, key, true) // which deletes their messages too
  await until(async () => (await ana.members.getReports(roomA))[1].message.deleted, 'deleted')
  const after = await ana.members.getReports(roomA)
  t.ok(after[0].target.muted)
  t.alike(after[1].message, { id: said, text: '', deleted: true })

  // Dismiss lets go of it on this device only, after a restart too
  await t.exception(ana.members.dismissReport(roomA, 'nope'), /report’s id/)
  await ana.members.dismissReport(roomA, person)
  t.alike(
    (await ana.members.getReports(roomA)).map((report) => report.id),
    [id]
  )
  t.is((await bruno.members.getReports(roomB)).length, 2, 'bruno still has both')
  const kept = JSON.parse(
    await fs.promises.readFile(path.join(opened[0].dir + '-cleared', roomA + '.reports.json'))
  )
  t.ok(person in kept.cleared)

  // The message and the person as a report names them, when this device has neither
  t.alike(await ana.members._reportedMessage(room(0), { message: ID, target: key }), {
    id: ID,
    text: '',
    deleted: false
  })
  t.alike(await ana.members._reportedMessage(room(0), { message: ana_, target: key }), {
    id: ana_,
    text: '',
    deleted: false
  })
  t.alike(await ana.members._personIn(room(0), stranger), { key: stranger, name: '' })

  // A report this device opened isn't opened again this run, and only so many are kept
  const opened_ = room(1)._reportsOpened
  t.ok(opened_.has(id))
  opened_.clear()
  for (let i = 0; i < 1000; i++) opened_.set('filler-' + i, null)
  t.is((await room(1).people.openReports()).length, 2)
  t.absent(opened_.has('filler-0'), 'the oldest go')
  t.absent(opened_.has('filler-1'))
  t.ok(opened_.has('filler-2'))
  t.ok(opened_.has(id) && opened_.has(person))

  // The room says it can't: what isn't a report, and nobody to send one to
  await t.exception(room(2).people.report(ids[3].key, { reason: 'boredom' }), /isn’t a report/)
  room(2).people.reportPrekeys = () => Promise.resolve([])
  await t.exception(
    room(2).people.report(ids[3].key, { reason: 'spam' }),
    {
      message:
        'Nobody who runs this room, besides the person you’re reporting, can receive a report. Ask the owner to name an admin.'
    },
    'it never says it may work later: it waits for an admin'
  )

  // ipc: the view reports, lists and lets go of one
  const sent = []
  const handle = createIPCHandler({
    session: { requireAccount: () => cris },
    write: (data) => sent.push(JSON.parse(data))
  })
  delete room(2).people.reportPrekeys
  await handle(JSON.stringify({ type: 'report', roomId: roomC, key, reason: 'other', note: 'x' }))
  await handle(JSON.stringify({ type: 'get-reports', roomId: roomC }))
  await handle(JSON.stringify({ type: 'dismiss-report', roomId: roomC, id }))
  t.is(sent[0].type, 'reported')
  t.is(sent[0].key, key)
  t.is(sent[0].messageId, null)
  t.alike(sent[1], { type: 'reports', roomId: roomC, reports: [] })
  t.absent(sent.some((message) => message.type === 'error'))

  // A secure room has no reports, nor does an account without an identity
  const secure = await openAccount(t, swarms[0], {
    identity: await newIdentity(),
    secureDir: path.join(await t.tmp(), 'secure-rooms')
  })
  const cabinet = await secure.account.roomList.addRoom('Cabinet', { at: 1 }, { secure: true })
  await t.exception(secure.account.members.report(cabinet, { key, reason: 'spam' }), /no reports/)
  t.alike(await secure.account.members.getReports(cabinet), [])
  const cabinetRoom = secure.account._live.get(cabinet).room
  await t.exception(cabinetRoom.people.report(ids[3].key, { reason: 'spam' }), /no reports/)
  t.alike(await cabinetRoom.people.openReports(), [])
  const anonymous = await openAccount(t, swarms[0], { identity: null })
  const open = await anonymous.account.roomList.addRoom('Open', { at: 1 })
  await t.exception(
    anonymous.account.members.report(open, { key, reason: 'spam' }),
    /needs an identity/
  )
  t.alike(await anonymous.account.members.getReports(open), [])
})

test('in a room with no admin, the owner reports into its own Reports panel', async (t) => {
  const swarms = await createSwarms(t, 2)
  const ids = [await newIdentity(), await newIdentity()]
  const accounts = []
  for (let i = 0; i < 2; i++) {
    accounts.push((await openAccount(t, swarms[i], { identity: ids[i] })).account)
  }
  await accounts[0].roomList.setProfile({ name: 'ana', look: 0, status: '' })
  await accounts[1].roomList.setProfile({ name: 'bruno', look: 1, status: '' })
  const roomA = await accounts[0].roomList.addRoom('Two', { at: 1 })
  const roomB = await accounts[1].roomList.joinRoom(
    (await accounts[0].roomList.getRooms())[0].invite
  )
  await until(async () => (await accounts[0].members.getMembers(roomA)).length === 2, 'members')
  const room = (i) => accounts[i]._live.get([roomA, roomB][i]).room
  await until(
    () => room(0).base.view.get('@capy/prekeys', { writer: room(0).base.local.key }),
    'ana’s own prekey'
  )
  await until(async () => (await room(0).people.getProfile(ids[1].key)) !== null, 'bruno’s profile')

  // ana's own prekey is the one her report goes to; bruno's never
  const own = await room(0).base.view.get('@capy/prekeys', { writer: room(0).base.local.key })
  t.alike(await room(0).people.reportPrekeys(ids[1].key), [own.prekey])
  const id = await accounts[0].members.report(roomA, {
    key: ids[1].hex,
    reason: 'spam',
    note: 'ads'
  })
  await until(async () => (await accounts[0].members.getReports(roomA)).length === 1, 'her report')
  const [report] = await accounts[0].members.getReports(roomA)
  t.is(report.id, id)
  t.alike(report.from, { key: ids[0].hex, name: 'ana' })
  t.is(report.target.key, ids[1].hex)

  // bruno, a member, still reports nobody into his own panel: there is nobody but ana to send to
  t.alike(await room(1).people.reportPrekeys(ids[0].key), [])
  await t.exception(
    accounts[1].members.report(roomB, { key: ids[0].hex, reason: 'spam' }),
    /Nobody who runs this room/
  )
  t.alike(await accounts[1].members.getReports(roomB), [])
})

test('apply keeps the first report of an id, signed, from someone the room doesn’t keep out', async (t) => {
  const swarms = await createSwarms(t, 1)
  const identity = await newIdentity()
  const { account } = await openAccount(t, swarms[0], { identity })
  const roomId = await account.roomList.addRoom('Team', { at: 1 })
  const room = account._live.get(roomId).room
  const [prekeys] = await prekeysOf(1)
  const sealed = sealReport(room.hex, ID, body(), [prekeys.newest.publicKey])
  const record = { id: ID, key: identity.key, at: Date.now(), ...sealed }
  record.proof = identity.sign(signable.report(room.hex, record))

  const inserted = []
  const viewOf = ({ secure = false, banned = false, kept = false, count = 0 } = {}) => ({
    findOne: (name) =>
      Promise.resolve(name === '@capy/room-settings' && secure ? { capacity: 2 } : null),
    get: (name) => {
      if (name === '@capy/bans') return Promise.resolve(banned ? { banned: true } : null)
      if (name === '@capy/reports') return Promise.resolve(kept ? record : null)
      if (name === '@capy/counters') return Promise.resolve(count ? { count } : null)
      return Promise.resolve(null)
    },
    find: () => none(),
    insert: (name, value) => {
      inserted.push([name, value])
      return Promise.resolve()
    }
  })
  const dispatch = (data, view) =>
    room.router.dispatch(Dispatch.encode('@capy/add-report', data), {
      view,
      base: null,
      from: room.base.local.key
    })

  await dispatch({ ...record, id: 'nope' }, viewOf())
  await dispatch({ ...record, at: record.at + 1 }, viewOf()) // its signature no longer checks out
  await dispatch(record, viewOf({ secure: true }))
  await dispatch(record, viewOf({ banned: true }))
  await dispatch(record, viewOf({ kept: true }))
  await dispatch(record, viewOf({ count: PER_PERSON.reports }))
  t.alike(inserted, [], 'none of those lands')
  await dispatch(record, viewOf())
  t.is(inserted.filter(([name]) => name === '@capy/reports').length, 1, 'this one does')
  t.ok(
    inserted.some(([name, value]) => name === '@capy/counters' && value.count === 1),
    'counted'
  )

  // in the room itself: the first copy of an id counts, and another device's copy changes nothing
  await room.base.append(Dispatch.encode('@capy/add-report', record))
  await room.base.update()
  const changed = {
    ...record,
    ...sealReport(room.hex, ID, body({ note: 'other' }), [prekeys.newest.publicKey])
  }
  changed.proof = identity.sign(signable.report(room.hex, changed))
  await room.base.append(Dispatch.encode('@capy/add-report', changed))
  await room.base.update()
  const kept = await room.base.view.get('@capy/reports', { id: ID })
  t.alike(kept.box, record.box)
  t.is(hex(kept.key), identity.hex)
  t.ok(crypto.hash(kept.copies).byteLength === 32)
})

test('a report of a message whose edit came before its key says the new text is still arriving', async (t) => {
  const target = b4a.toString(b4a.alloc(32, 7), 'hex')
  const id = '001797000000000-0a0b0c0d'
  const message = {
    id,
    text: '',
    info: { from: target },
    proof: b4a.alloc(64),
    box: b4a.alloc(16),
    sealed: true,
    locked: true,
    edited: { at: 2000, n: 1 }
  }
  const room = {
    getMessage: async () => message,
    messages: { verifyMessage: () => target },
    base: { local: { key: b4a.alloc(32) } },
    cleared: new Set()
  }
  const members = new AccountMembers({ me: 'someone else' })
  const report = { message: id, target, at: 1000 }
  t.alike(await members._reportedMessage(room, report), {
    id,
    text: '',
    deleted: false,
    edited: 2000,
    editedSince: true,
    now: '',
    arriving: true
  })
  message.locked = false
  message.text = 'what it says now'
  const read = await members._reportedMessage(room, report)
  t.is(read.now, 'what it says now')
  t.absent(read.arriving, 'once its key is here, it reads')
})
