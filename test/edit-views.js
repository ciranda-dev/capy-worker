// Editing a sent message, as the account and the pipe give it to the window and the
// phone: what an edited message's view says, who it notifies (nobody), what search and the pins
// read (its new text), and what a report keeps of what it said when it was reported
const test = require('brittle')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const Corestore = require('corestore')
const Account = require('../workers/lib/account')
const Dispatch = require('../spec/dispatch')
const createIPCHandler = require('../workers/lib/ipc')
const { signable } = require('../workers/lib/identity')
const { newSecret, seal, editKeyId, editKeyOf } = require('../workers/lib/shred')
const { sealReport, SNAPSHOT, snapshotOf, bodyOf } = require('../workers/lib/reports')
const { COUNT, BYTES, TEXT } = require('../workers/lib/limits')
const { createSwarms, newIdentity } = require('./helpers')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, what = 'it', ms = 60000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await sleep(25)
  }
}

async function openAccount(t, swarm, { identity, secureDir = null } = {}) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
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
  return { account, dir, identity }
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

// ana creates the room, bruno and cris join it
async function three(t) {
  const swarms = await createSwarms(t, 3)
  const people = []
  for (let i = 0; i < 3; i++) {
    people.push(await openAccount(t, swarms[i], { identity: await newIdentity() }))
  }
  const names = ['ana', 'bruno', 'cris']
  for (let i = 0; i < 3; i++) {
    await people[i].account.roomList.setProfile({ name: names[i], look: i, status: '' })
  }
  const roomA = await people[0].account.roomList.addRoom('Team', { at: 1 })
  await until(async () => (await people[0].account.roomList.getRooms()).length === 1, 'the list')
  const invite = (await people[0].account.roomList.getRooms())[0].invite
  const rooms = [roomA]
  for (let i = 1; i < 3; i++) rooms.push(await people[i].account.roomList.joinRoom(invite))
  for (let i = 0; i < 3; i++) {
    const { account } = people[i]
    await until(async () => (await account.members.getMembers(rooms[i])).length === 3, 'members')
  }
  return { people, rooms, accounts: people.map((one) => one.account), swarms }
}

const viewOf = async (account, roomId, id) =>
  (await account.messages.getOlder(roomId, 'z')).find((view) => view.id === id)

test('should edit through the account, tell the view, and notify nobody', async (t) => {
  t.timeout(180000)
  const { accounts, rooms, people } = await three(t)
  const [ana, bruno] = accounts
  const [roomA, roomB] = rooms
  const bo = people[1].identity.hex
  const arrived = next(bruno, 'messages', (roomId, list) => list[0].text === 'hi all')
  await ana.messages.addMessage(roomA, 'hi all', { at: Date.now() })
  const [, [first]] = await arrived
  t.ok(first.editable === undefined, 'not Bruno’s to edit')
  const mine = await viewOf(ana, roomA, first.id)
  t.ok(mine.editable, 'its author may edit it')
  t.absent(mine.edited)

  // a mention an edit adds is lit but notifies nobody, and a new 'messages' never comes for it
  let fresh = 0
  bruno.on('messages', (roomId, list) => {
    if (list.some((m) => m.id === first.id)) fresh++
  })
  // the edit can show locked first, until its key comes: wait for it read
  const changed = next(bruno, 'messages-changed', (roomId, list) =>
    list.some((m) => m.id === first.id && m.edited && !m.locked)
  )
  const text = '@bruno hi all, see the doc'
  const mentions = [{ key: bo, start: 0, end: 6 }]
  const edited = await ana.messages.editMessage(roomA, first.id, text, { mentions })
  t.is(edited.n, 1)
  const [, list] = await changed
  const view = list.find((m) => m.id === first.id)
  t.is(view.text, text)
  t.alike(view.edited, { at: edited.at, n: 1 })
  t.alike(view.mentions, mentions, 'lit')
  t.is(view.mentionsMe, false, 'but a mention an edit added pings nobody')
  t.is(fresh, 0, 'and nothing comes as a new message')

  // one its first text made still does, while the edit keeps it
  await ana.messages.addMessage(roomA, '@bruno one', { at: Date.now(), mentions })
  await until(async () =>
    (await bruno.messages.getOlder(roomB, 'z')).some((m) => m.text === '@bruno one')
  )
  const pinged = (await bruno.messages.getOlder(roomB, 'z')).find((m) => m.text === '@bruno one')
  t.ok(pinged.mentionsMe)
  await ana.messages.editMessage(roomA, pinged.id, '@bruno one, edited', { mentions })
  const read = async (n) => {
    const view = await viewOf(bruno, roomB, pinged.id)
    return view.edited?.n === n && !view.locked
  }
  // the edit's record can come before its key: until then the message shows locked
  await until(() => read(1), 'the edit, read')
  t.ok((await viewOf(bruno, roomB, pinged.id)).mentionsMe, 'still a mention of him')
  await ana.messages.editMessage(roomA, pinged.id, 'nobody now')
  await until(() => read(2), 'edit 2, read')
  const unpinged = await viewOf(bruno, roomB, pinged.id)
  t.absent(unpinged.mentions, 'and none once the edit takes it out')
  t.absent(unpinged.mentionsMe)

  // search finds what it says now, and never what it said
  t.is((await bruno.tasks.search(roomB, 'doc')).messages.length, 1)
  t.is((await bruno.tasks.search(roomB, 'one')).messages.length, 0, 'its old text finds nothing')
  // a pin shows what it says now; a reply quotes it as it reads now, and still jumps to it
  await bruno.messages.pin(roomB, first.id, true)
  await until(async () => (await ana.messages.getPins(roomA))[0]?.text === text, 'the pin, edited')
  await bruno.messages.addMessage(roomB, 'thanks', { at: Date.now(), reply: first.id })
  await until(async () =>
    (await ana.messages.getOlder(roomA, 'z')).some((m) => m.text === 'thanks')
  )
  await ana.messages.editMessage(roomA, first.id, 'hi all, v3')
  await until(async () => (await viewOf(ana, roomA, first.id)).text === 'hi all, v3')
  const reply = (await ana.messages.getOlder(roomA, 'z')).find((m) => m.text === 'thanks')
  t.is(reply.reply, first.id)
  t.is(reply.quote.text, 'hi all, v3', 'the quote shows the new text')
  t.ok(reply.quote.edited)

  // what the account checks before the room does
  await t.exception(bruno.messages.editMessage(roomB, first.id, 'mine'), /Only its author/)
  await t.exception(ana.messages.editMessage(roomA, 7, 'x'), /messageId must be a message id/)
  await t.exception(
    ana.messages.editMessage(roomA, '000000000000001-00000000', 'x'),
    /Message not found/
  )
  await t.exception(ana.messages.editMessage(roomA, first.id, ''), /text must be 1 to/)
  await t.exception(
    ana.messages.editMessage(roomA, first.id, 'x', { sticker: 'no way!' }),
    /sticker/
  )
  await t.exception(
    ana.messages.editMessage(roomA, first.id, 'x', { mentions: [] }),
    /mentions must be/
  )
  await t.exception(ana.messages.editMessage('nope', first.id, 'x'), /Room not found/)

  // a sticker message edited into another sticker, or into words
  await ana.messages.addMessage(roomA, 'Let’s go', { at: Date.now(), sticker: 'lets-go' })
  await until(async () =>
    (await ana.messages.getOlder(roomA, 'z')).some((m) => m.sticker === 'lets-go')
  )
  const sticker = (await ana.messages.getOlder(roomA, 'z')).find((m) => m.sticker === 'lets-go')
  await ana.messages.editMessage(roomA, sticker.id, 'Hi', { sticker: 'hi' })
  await until(async () => (await viewOf(ana, roomA, sticker.id)).sticker === 'hi')
  await ana.messages.editMessage(roomA, sticker.id, 'just words')
  await until(async () => (await viewOf(ana, roomA, sticker.id)).text === 'just words')
  t.absent((await viewOf(ana, roomA, sticker.id)).sticker, 'not a sticker any more')

  // a photo's caption, taken off: a message with files may have none
  const filePath = path.join(await t.tmp(), 'board.png')
  await fs.promises.writeFile(filePath, 'a board '.repeat(100))
  const file = await ana.transfers.addFilePath(roomA, filePath, { draft: 'job' })
  const photo = await ana.transfers.addFiles(roomA, { text: 'the board', files: [file] }, 'job')
  await until(async () => (await viewOf(ana, roomA, photo))?.files, 'the photo')
  await ana.messages.editMessage(roomA, photo, '  ')
  await until(async () => (await viewOf(ana, roomA, photo)).edited, 'its caption went')
  const captionless = await viewOf(ana, roomA, photo)
  t.is(captionless.text, '')
  t.is(captionless.files.length, 1, 'its photo stays')
  await t.exception(
    ana.messages.editMessage(roomA, photo, 'x'.repeat(TEXT.message.max + 1)),
    /at most/,
    'and a caption has the limit of a text'
  )

  // after COUNT.editsPerMessage, it isn't editable any more
  for (let n = 3; n <= COUNT.editsPerMessage; n++) {
    await ana.messages.editMessage(roomA, first.id, 'hi all, v' + n)
  }
  await until(async () => (await viewOf(ana, roomA, first.id)).edited.n === COUNT.editsPerMessage)
  t.absent((await viewOf(ana, roomA, first.id)).editable)

  // nobody without an identity, nor someone muted
  const [swarm] = await createSwarms(t, 1)
  const nobody = await openAccount(t, swarm)
  const own = await nobody.account.roomList.addRoom('Mine', { at: 1 })
  await t.exception(nobody.account.messages.editMessage(own, first.id, 'x'), /needs an identity/)
  await ana.members.setMuted(roomA, bo, true)
  await until(
    async () => await bruno.roomOpen._room(roomB).people.isMuted(people[1].identity.key),
    'muted'
  )
  await t.exception(bruno.messages.editMessage(roomB, first.id, 'x'), /muted/)
})

test('should take an edited message’s keys with the room when you leave it', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openAccount(t, swarmA, { identity: await newIdentity() })
  const b = await openAccount(t, swarmB, { identity: await newIdentity() })
  const roomA = await a.account.roomList.addRoom('Team', { at: 1 })
  await until(async () => (await a.account.roomList.getRooms()).length === 1, 'the list')
  const roomB = await b.account.roomList.joinRoom((await a.account.roomList.getRooms())[0].invite)
  const id = await b.account.messages.addMessage(roomB, 'mine', { at: Date.now() })
  await b.account.messages.editMessage(roomB, id, 'mine, edited')
  await until(async () => (await viewOf(a.account, roomA, id))?.text === 'mine, edited')
  const file = path.join(b.dir + '-keys', roomB + '.json')
  const room = b.account.roomOpen._room(roomB)
  await room.messageKeys.settled()
  const keyId = editKeyId(await room.base.view.get('@capy/edits', { id }))
  t.ok(JSON.parse(fs.readFileSync(file, 'utf8')).keys[keyId], 'its edit’s key is on disk')
  await b.account.roomSettings.leaveRoom(roomB)
  t.absent(fs.existsSync(file), 'and goes with the room')
})

test('should ask for what an edited message waits for, by its edit’s key', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm, { identity: await newIdentity() })
  const roomId = await account.roomList.addRoom('Locked', { at: 1 })
  const room = account.roomOpen._room(roomId)
  const id = await room.messages.addMessage('sealed', { at: Date.now() })
  await room.edits.editMessage(id, 'sealed, edited')
  await room.messageKeys.settled()
  const keyId = editKeyId(await room.base.view.get('@capy/edits', { id }))
  await room.keys.drop([keyId]) // as if its edit came from another device whose key never came
  room._opened.clear()
  const view = (await account.messages.getOlder(roomId, 'z')).find((one) => one.id === id)
  t.ok(view.locked)
  t.alike(view.edited.n, 1, 'it says it was edited')
  t.absent(view.editable, 'and can’t be edited until it can be read')
  t.alike(room.messageKeys.missingKeys(), [keyId], 'its edit’s key is asked for')
  await account.messages.wantKeys(roomId, [id])
  t.ok(account._live.get(roomId).asking._first.has(keyId), 'first in the next round')
})

test('should never let a poll in the room be edited, through the account or apply', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account, identity } = await openAccount(t, swarm, { identity: await newIdentity() })
  const roomId = await account.roomList.addRoom('Polls', { at: 1 })
  const room = account.roomOpen._room(roomId)
  // A room poll (votes.js) is a sealed message whose signed info says `poll`
  const id = await account.ballots.addRoomPoll(roomId, {
    question: 'Lunch at noon?',
    options: ['Yes', 'No']
  })
  const view = (await account.messages.getOlder(roomId, 'z')).find((one) => one.id === id)
  t.ok(view.poll, 'it is the poll')
  t.ok(view.mine)
  t.absent(view.editable, 'its author sees no Edit')
  await t.exception(
    account.messages.editMessage(roomId, id, 'Dinner?'),
    /This message can’t be edited/
  )
  t.absent(await room.base.view.get('@capy/edits', { id }))
})

test('should route editing from the view', async (t) => {
  const calls = []
  const written = []
  const account = {
    messages: {
      editMessage: (roomId, messageId, text, fields) => {
        calls.push([roomId, messageId, text, fields])
        return { n: 2, at: 1234 }
      },
      wantKeys: (roomId, ids) => Promise.resolve(calls.push(['wantKeys', roomId, ids]))
    }
  }
  const handle = createIPCHandler({
    session: { requireAccount: () => account },
    pear: {},
    write: (data) => written.push(JSON.parse(data)),
    exit: () => {},
    log: () => {}
  })
  const mentions = [{ key: 'ab'.repeat(32), start: 0, end: 3 }]
  await handle(
    JSON.stringify({ type: 'edit-message', roomId: 'r1', messageId: 'm1', text: 'hey', mentions })
  )
  await handle(JSON.stringify({ type: 'want-keys', roomId: 'r1', ids: ['m1'] }))
  t.alike(calls, [
    ['r1', 'm1', 'hey', { preview: undefined, mentions, sticker: undefined }],
    ['wantKeys', 'r1', ['m1']]
  ])
  t.alike(written, [{ type: 'message-edited', roomId: 'r1', messageId: 'm1', n: 2, at: 1234 }])
})

// ---- Reports: what a message said when it was reported

test('a report keeps a message’s text as it was reported, checked against its author’s box', (t) => {
  const key = 'ef'.repeat(32)
  const base = { v: 1, target: 'cd'.repeat(32), message: '001760000000000-0a0b0c0d' }
  const body = { ...base, reason: 'spam', note: '', text: 'what they said', edit: 0, key }
  t.alike(bodyOf(body), body, 'its snapshot: the text, which version, and its secret')
  t.alike(bodyOf({ ...body, edit: COUNT.editsPerMessage }), { ...body, edit: 10 })
  const without = { ...base, reason: 'spam', note: '' }
  t.alike(bodyOf(without), without, 'or none, as an app before 1.0.21 sends it')
  t.is(bodyOf({ ...body, message: null }), null, 'a person’s report has no snapshot')
  t.is(bodyOf({ ...body, text: 7 }), null)
  t.is(bodyOf({ ...body, text: 'x'.repeat(SNAPSHOT + 1) }), null)
  t.is(bodyOf({ ...body, edit: -1 }), null)
  t.is(bodyOf({ ...body, edit: COUNT.editsPerMessage + 1 }), null)
  t.is(bodyOf({ ...body, edit: 1.5 }), null)
  t.is(bodyOf({ ...body, key: 'nope' }), null)
  t.is(bodyOf({ ...body, key: undefined }), null, 'all three or none')
  // an app before 1.0.21 reads it as it always did (its bodyOf keeps only what it knows)
  const { text, edit, key: k, ...old } = bodyOf(body)
  t.alike(old, without)
  t.ok(text && edit === 0 && k)

  // the text as kept: its first SNAPSHOT units, a pair of surrogates never cut in two
  t.is(snapshotOf('short'), 'short')
  t.is(snapshotOf('x'.repeat(SNAPSHOT + 5)).length, SNAPSHOT)
  const emoji = 'x'.repeat(SNAPSHOT - 1) + '😀'
  t.is(snapshotOf(emoji + 'y').length, SNAPSHOT - 1, 'the emoji goes whole')

  // one that wouldn't fit in BYTES.report goes without its snapshot
  const prekey = require('hypercore-crypto').encryptionKeyPair()
  const room = 'ab'.repeat(32)
  const heavy = { ...body, note: '\u0001'.repeat(TEXT.reportNote.max), text: '\u0002'.repeat(200) }
  const sealed = sealReport(room, base.message, heavy, [prekey.publicKey])
  t.ok(sealed.box.byteLength <= BYTES.report, 'within what an app before takes')
})

test('a report of a message shows what it said then, and that it was edited since', async (t) => {
  t.timeout(120000)
  const { accounts, rooms, people } = await three(t)
  const [ana, bruno, cris] = accounts
  const [roomA, roomB, roomC] = rooms
  const cr = people[2].identity.hex
  // a report reaches the owner, Ana, about Cris's message, sent by Bruno
  await cris.messages.addMessage(roomC, 'something nasty', { at: Date.now() })
  await until(async () => (await bruno.messages.getOlder(roomB, 'z')).some((m) => m.from === cr))
  const nasty = (await bruno.messages.getOlder(roomB, 'z')).find((m) => m.from === cr)
  await until(async () => (await ana.messages.getOlder(roomA, 'z')).some((m) => m.id === nasty.id))
  const reportedOf = async () =>
    (await ana.members.getReports(roomA)).map((report) => report.message)
  await bruno.members.report(roomB, { key: cr, messageId: nasty.id, reason: 'harassment' })
  await until(async () => (await reportedOf()).length === 1, 'the report')
  t.alike((await reportedOf())[0], {
    id: nasty.id,
    text: 'something nasty',
    deleted: false,
    snapshot: 'checked'
  })

  // Cris edits it: the report still shows what it said, checked, and that it changed since
  // and the owner's open window hears it too, once the edit's key is here
  const said = next(ana, 'reports', (roomId, list) => list[0]?.message?.now === 'something nice')
  await cris.messages.editMessage(roomC, nasty.id, 'something nice')
  // an edit's record can come before its key: wait until Ana reads what it says now
  await until(async () => (await reportedOf())[0].now === 'something nice', 'edited since')
  await said
  const [before] = await reportedOf()
  t.is(before.text, 'something nasty', 'what it said when it was reported')
  t.is(before.snapshot, 'checked', 'against the author’s own box, still in the room')
  t.is(before.now, 'something nice')
  t.ok(before.edited)

  // a report after the edit shows the new text; edited again, it can't be checked any more
  // and until Bruno's device reads the edit too, or his report can't say what he saw
  await until(async () => {
    const seen = (await bruno.messages.getOlder(roomB, 'z')).find((m) => m.id === nasty.id)
    return seen.edited?.n === 1 && !seen.locked
  }, 'the edit, on his device')
  await bruno.members.report(roomB, { key: cr, messageId: nasty.id, reason: 'spam' })
  await until(async () => (await reportedOf()).length === 2, 'the second report')
  const [after] = await reportedOf() // newest first
  t.is(after.text, 'something nice')
  t.is(after.snapshot, 'checked')
  t.absent(after.editedSince)
  await cris.messages.editMessage(roomC, nasty.id, 'something else')
  await until(async () => (await reportedOf())[0].now === 'something else', 'edited again')
  const [again, first] = await reportedOf()
  t.is(again.text, 'something nice')
  t.is(again.snapshot, 'unchecked', 'that version is no longer in the room')
  t.is(again.now, 'something else')
  t.is(first.snapshot, 'checked', 'the first text’s box stays in the room')

  // a reporter's modified app that makes up what someone said is caught
  const room = bruno.roomOpen._room(roomB)
  const ownerA = ana.roomOpen._room(roomA)
  const lie = async (fields) => {
    const prekeys = await room.people.reportPrekeys(people[2].identity.key)
    const id = String(Date.now()).padStart(15, '0') + '-0a0b0c0d'
    const body = {
      v: 1,
      target: cr,
      message: nasty.id,
      reason: 'other',
      note: '',
      ...fields
    }
    const sealed = sealReport(room.hex, id, body, prekeys)
    const record = room.meetings._sign({ id, at: Date.now(), ...sealed }, 'report')
    await room.base.append(Dispatch.encode('@capy/add-report', record))
  }
  const firstKey = b4a.toString(newSecret(), 'hex')
  await lie({ text: 'a made-up text', edit: 0, key: firstKey })
  await until(async () => (await reportedOf()).length === 3, 'the lie')
  const [made] = await reportedOf()
  t.is(made.snapshot, 'refused')
  t.is(made.text, 'something else', 'the panel shows what it says now instead')
  // a report from an app before 1.0.21 (no snapshot) of an edited message
  await lie({})
  await until(async () => (await reportedOf()).length === 4, 'an older app’s')
  const [older] = await reportedOf()
  t.absent(older.snapshot)
  t.is(older.text, 'something else')
  t.absent(older.editedSince, 'sent after its last edit')
  // a snapshot whose key opens the box but whose text isn't its own
  const edit = await ownerA.base.view.get('@capy/edits', { id: nasty.id })
  const real = cris.roomOpen._room(roomC).keys.get(editKeyId(edit))
  await lie({ text: 'not what it says', edit: edit.n, key: b4a.toString(real, 'hex') })
  await until(async () => (await reportedOf()).length === 5)
  t.is((await reportedOf())[0].snapshot, 'refused')
  await lie({ text: 'something else', edit: edit.n, key: b4a.toString(real, 'hex') })
  await until(async () => (await reportedOf()).length === 6)
  t.is((await reportedOf())[0].snapshot, 'checked')
  // and once it's deleted, nothing of it shows
  await cris.messages.deleteMessage(roomC, nasty.id)
  await until(async () => (await reportedOf())[0].deleted, 'deleted')
  t.alike((await reportedOf())[0], { id: nasty.id, text: '', deleted: true })
  t.is(await ownerA.people.checkSnapshot({ message: nasty.id, snapshot: { edit: 0 } }), 'unchecked')
})

test('should tell an admin’s open window what a reported message says once its edit’s key comes', async (t) => {
  t.timeout(120000)
  const { accounts, rooms, people } = await three(t)
  const [ana, bruno, cris] = accounts
  const [roomA, roomB, roomC] = rooms
  const cr = people[2].identity.hex
  await cris.messages.addMessage(roomC, 'something nasty', { at: Date.now() })
  await until(async () => (await bruno.messages.getOlder(roomB, 'z')).some((m) => m.from === cr))
  const nasty = (await bruno.messages.getOlder(roomB, 'z')).find((m) => m.from === cr)
  await until(async () => (await ana.messages.getOlder(roomA, 'z')).some((m) => m.id === nasty.id))
  const reportedOf = async () =>
    (await ana.members.getReports(roomA)).map((report) => report.message)
  await bruno.members.report(roomB, { key: cr, messageId: nasty.id, reason: 'harassment' })
  await until(async () => (await reportedOf()).length === 1, 'the report')

  // the key box and the key rounds both hand a key to addKeys: Ana's device holds back an edit's
  const keys = ana.roomOpen._room(roomA).messageKeys
  const addKeys = keys.addKeys.bind(keys)
  const held = []
  keys.addKeys = async (entries) => {
    held.push(...entries.filter((entry) => editKeyOf(entry.id)))
    return await addKeys(entries.filter((entry) => !editKeyOf(entry.id)))
  }
  await cris.messages.editMessage(roomC, nasty.id, 'something nice')
  await until(async () => (await reportedOf())[0].arriving, 'the edit, without its key')
  await until(() => held.length > 0, 'its key, held back')
  const [arriving] = await reportedOf()
  t.is(arriving.text, 'something nasty')
  t.ok(arriving.editedSince)
  t.is(arriving.now, '', 'what it says now is still arriving')

  // the key comes, and nothing else does: the window still hears the new text
  const said = next(ana, 'reports', (roomId, list) => list[0]?.message?.now === 'something nice')
  delete keys.addKeys
  await addKeys(held)
  const [, [report]] = await said
  t.is(report.message.text, 'something nasty')
  t.absent(report.message.arriving)
})

test('a report of a big file keeps its caption, checked', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm, { identity: await newIdentity() })
  const roomId = await account.roomList.addRoom('Files', { at: 1 })
  const room = account.roomOpen._room(roomId)
  // a big file's first box is the one an app before 1.0.8 reads (files.bigBox)
  const secret = newSecret()
  const at = Date.now()
  const id = String(at).padStart(15, '0') + '-0a0b0c0d'
  const content = { text: 'the caption\n\n📎 a, 1 MB', caption: 'the caption', big: { name: 'a' } }
  const box = seal(content, secret, room.messageKeys._aad(id))
  const info = { at }
  const proof = account.identity.sign(signable.sealed(room.hex, id, info, box))
  await room.base.append(Dispatch.encode('@capy/add-message', { id, text: '', info, proof, box }))
  await room.base.update()
  const snapshot = { text: 'the caption', edit: 0, key: b4a.toString(secret, 'hex') }
  t.is(
    await room.people.checkSnapshot({ message: id, snapshot }),
    'refused',
    'a plain message: its text'
  )
  const core = require('hypercore-id-encoding').normalize(
    require('hypercore-crypto').randomBytes(32)
  )
  const bigInfo = { at, big: core }
  const bigId = String(at + 1).padStart(15, '0') + '-0a0b0c0d'
  const bigBox = seal(content, secret, room.messageKeys._aad(bigId))
  const bigProof = account.identity.sign(signable.sealed(room.hex, bigId, bigInfo, bigBox))
  const record = { id: bigId, text: '', info: bigInfo, proof: bigProof, box: bigBox }
  await room.base.append(Dispatch.encode('@capy/add-message', record))
  await room.base.update()
  t.is(
    await room.people.checkSnapshot({ message: bigId, snapshot }),
    'checked',
    'a big file: its caption'
  )
  t.is(
    await room.people.checkSnapshot({ message: id, snapshot: { ...snapshot, edit: 1 } }),
    'unchecked'
  )
})

test('should edit in a secure room, and leave nothing of it once it’s erased', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const secureA = path.join(await t.tmp(), 'secure')
  const secureB = path.join(await t.tmp(), 'secure')
  const a = await openAccount(t, swarmA, { identity: await newIdentity(), secureDir: secureA })
  const b = await openAccount(t, swarmB, { identity: await newIdentity(), secureDir: secureB })
  await a.account.roomList.setProfile({ name: 'ana', look: 0, status: '' })
  await b.account.roomList.setProfile({ name: 'bruno', look: 1, status: '' })
  const roomA = await a.account.roomList.addRoom('Cabinet', { at: 1 }, { secure: true })
  await until(async () => (await a.account.roomList.getRooms()).length === 1, 'the list')
  const listed = (await a.account.roomList.getRooms()).find((room) => room.id === roomA)
  const roomB = await b.account.roomList.joinRoom(listed.invite)
  await until(async () => (await b.account.members.getMembers(roomB)).length === 2, 'both in')
  const id = await a.account.messages.addMessage(roomA, 'in the cabinet', { at: Date.now() })
  await until(async () => (await viewOf(b.account, roomB, id))?.text === 'in the cabinet')
  const edited = await a.account.messages.editMessage(roomA, id, 'in the cabinet, edited')
  await until(async () => (await viewOf(b.account, roomB, id))?.text === 'in the cabinet, edited')
  t.alike((await viewOf(b.account, roomB, id)).edited, { at: edited.at, n: 1 })
  const room = b.account.roomOpen._room(roomB)
  await room.messageKeys.settled()
  const edit = await room.base.view.get('@capy/edits', { id })
  t.is(edit.wrapped, -1, 'no key box: its secret went over the room’s own connections')
  t.ok(room.keys.has(editKeyId(edit)))
  t.absent(room.keys.has(id), 'and its first one is gone')
  const dir = path.join(secureB, roomB)
  t.ok(fs.existsSync(dir))
  await a.account.roomSettings.eraseRoom(roomA, { everyone: true })
  await until(() => !fs.existsSync(dir), 'erased on every device')
  t.absent(fs.existsSync(path.join(secureA, roomA)))
})
