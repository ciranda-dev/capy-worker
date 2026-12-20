const test = require('brittle')
const b4a = require('b4a')
const path = require('path')
const crypto = require('crypto')
const Corestore = require('corestore')
const Dispatch = require('../spec/dispatch')
const Account = require('../workers/lib/account')
const comments = require('../workers/lib/comments')
const { signable } = require('../workers/lib/identity')
const limits = require('../workers/lib/limits')
const { fragmentId, MAX_CALL } = require('../workers/lib/checks')
const { createSwarms, newIdentity, linkKeys } = require('./helpers')
const { securePair } = require('./helpers/secure')
const { setup, json, parsed } = require('./helpers/ipc')

const CALL = '001700000000000-0a1b2c3d'
const OTHER = '001700000099999-ffffffff'
const HOUR = 60 * 60 * 1000
const ID = 'ab'.repeat(16)
const VOICE = '001700000000001-00000001'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, what = 'it', ms = 60000) {
  for (let waited = 0; !(await fn()); waited += 25) {
    if (waited > ms) throw new Error('timed out waiting for ' + what)
    await sleep(25)
  }
}

async function openUser(t, swarm, identity = null, dir = null) {
  dir = dir || (await t.tmp())
  const store = new Corestore(path.join(dir, 'app'))
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  identity = identity || (await newIdentity())
  const user = { dir, store, swarm, identity, hex: b4a.toString(identity.key, 'hex') }
  user.account = await openAccount(t, user)
  await user.account.roomList.setProfile({ name: identity.tag, look: 0, status: '' })
  return user
}

async function openAccount(t, user) {
  const account = new Account(user.store.namespace('account'), user.swarm, {
    identity: user.identity,
    keysDir: user.dir + '-keys'
  })
  t.teardown(() => account.close(), { order: -1 })
  t.teardown(() => user.store.close())
  await account.ready()
  return account
}

async function join(t, swarm, invite, identity) {
  const user = await openUser(t, swarm, identity)
  user.roomId = await user.account.roomList.joinRoom(invite)
  user.room = user.account.roomOpen._room(user.roomId)
  linkKeys(t, user.room)
  return user
}

async function pair(t, n = 2) {
  const swarms = await createSwarms(t, n)
  const a = await openUser(t, swarms[0])
  const roomA = await a.account.roomList.addRoom('Replay', { at: 1 })
  const [{ invite }] = await a.account.roomList.getRooms()
  a.room = a.account.roomOpen._room(roomA)
  linkKeys(t, a.room)
  const b = await join(t, swarms[1], invite)
  await a.room.calls.setAttendance({ callId: CALL, joinedMs: 0, leftMs: HOUR })
  await until(async () => (await b.room.calls.getAttendance(CALL)).length === 1, 'the call')
  await until(async () => !!(await b.room.people.getProfile(a.identity.key)), 'Ana')
  await until(async () => !!(await a.room.people.getProfile(b.identity.key)), 'Bruno')
  return { a, b, roomA, roomB: b.roomId, invite, swarms }
}

function forge(
  room,
  identity,
  fields,
  { signer = identity, signed = {}, roomKey = room.hex } = {}
) {
  const record = {
    callId: CALL,
    id: comments.newCommentId(),
    momentMs: 1000,
    text: 'hi',
    voice: '',
    deleted: false,
    ...fields,
    key: identity.key
  }
  record.proof = signer.sign(signable.callComment(roomKey, { ...record, ...signed }))
  return room.base.append(Dispatch.encode('@capy/set-call-comment', record))
}

async function texts(account, roomId, callId = CALL) {
  const { comments: list } = await account.comments.getComments(roomId, callId)
  return list.map((comment) => comment.text || comment.voice)
}

const has = (account, roomId, text) => async () => (await texts(account, roomId)).includes(text)

async function recordsOf(room) {
  return (await room.comments.getComments(CALL)).map(
    ({ id, momentMs, text, voice, deleted, seq, key }) =>
      [id, momentMs, text, voice, deleted, seq, b4a.toString(key, 'hex')].join(' ')
  )
}

async function voiceComment(user, momentMs, meta = { duration: 1000, waveform: [] }) {
  const clipId = await user.account.transfers.startClip(user.roomId, {
    kind: 'voice',
    comment: { callId: CALL, momentMs }
  })
  await user.account.transfers.addClipChunk(user.roomId, clipId, crypto.randomBytes(1000))
  await user.account.transfers.endClip(user.roomId, clipId, meta)
  return clipId
}

test('should read a comment from the view, and know a record this app could have written', (t) => {
  t.alike(comments.commentOf({ callId: CALL, momentMs: 5, text: '  Good point\nhere ' }), {
    callId: CALL,
    momentMs: 5,
    text: 'Good point\nhere'
  })
  t.alike(
    comments.anchorOf({ callId: CALL, momentMs: 7 * HOUR }),
    {
      callId: CALL,
      momentMs: 7 * HOUR
    },
    'a call may run past six hours'
  )
  for (const bad of [
    null,
    { callId: 'x', momentMs: 1, text: 'a' },
    { callId: CALL, momentMs: -1, text: 'a' },
    { callId: CALL, momentMs: MAX_CALL + 1, text: 'a' },
    { callId: CALL, momentMs: 1.5, text: 'a' },
    { callId: CALL, momentMs: 1, text: '   ' },
    { callId: CALL, momentMs: 1, text: 7 },
    { callId: CALL, momentMs: 1, text: 'a'.repeat(limits.TEXT.callComment.max + 1) },
    { callId: CALL, momentMs: 1, text: 'a\n'.repeat(41) },
    { callId: CALL, momentMs: 1, text: 'a\tb' }
  ]) {
    t.exception(() => comments.commentOf(bad), JSON.stringify(bad))
  }
  t.ok(
    comments.commentOf({ callId: CALL, momentMs: 1, text: 'a'.repeat(limits.TEXT.callComment.max) })
  )

  const record = { callId: CALL, id: ID, momentMs: 1, text: 'a', voice: '', deleted: false }
  t.ok(comments.isCommentRecord(record))
  t.ok(comments.isCommentRecord({ ...record, text: '', voice: VOICE }), 'a voice one')
  t.ok(comments.isCommentRecord({ ...record, text: '', deleted: true }), 'a delete')
  for (const bad of [
    { callId: 'x' },
    { id: 'AB'.repeat(16) },
    { id: ID + '0' },
    { momentMs: MAX_CALL + 1 },
    { deleted: 'yes' },
    { deleted: true },
    { text: '', voice: VOICE, deleted: true },
    { text: '' },
    { text: ' a' },
    { text: 'a'.repeat(limits.TEXT.callComment.max + 1) },
    { voice: VOICE },
    { text: '', voice: 'x' }
  ]) {
    t.absent(comments.isCommentRecord({ ...record, ...bad }), JSON.stringify(bad))
  }
  t.ok(comments.isCommentId(comments.newCommentId()))

  t.alike(comments.recordingOf({ callId: CALL, offsetMs: 1500, extra: 1 }), {
    callId: CALL,
    offsetMs: 1500
  })
  for (const bad of [undefined, null, 'x', { callId: CALL }, { callId: 'x', offsetMs: 0 }]) {
    t.is(comments.recordingOf(bad), null, 'no link: ' + JSON.stringify(bad))
  }
})

test('should list a call’s comments by moment, then by their place in the log', (t) => {
  const key = (n) => b4a.alloc(32, n)
  const me = b4a.toString(key(1), 'hex')
  const records = [
    { id: 'c', momentMs: 9, seq: 0, text: 'late', voice: '', key: key(1), deleted: false },
    { id: 'b', momentMs: 2, seq: 2, text: 'second', voice: '', key: key(2), deleted: false },
    { id: 'a', momentMs: 2, seq: 1, text: 'first', voice: '', key: key(2), deleted: false }
  ]
  const view = comments.commentsView(records, { me, moderates: false })
  t.alike(
    view.map((comment) => comment.id),
    ['a', 'b', 'c'],
    'the same moment in log order'
  )
  t.alike(
    view.map((comment) => [comment.mine, comment.mayDelete]),
    [
      [false, false],
      [false, false],
      [true, true]
    ]
  )
  t.ok(comments.commentsView(records, { me, moderates: true }).every((c) => c.mayDelete))
})

test('should keep signed comments on a call the room holds, at a moment in it, and nothing forged', async (t) => {
  const { a, b, roomA, roomB } = await pair(t)
  const id = await a.account.comments.addComment(roomA, {
    callId: CALL,
    momentMs: 61000,
    text: ' Ship it '
  })
  await b.account.comments.addComment(roomB, { callId: CALL, momentMs: 2000, text: 'Agreed' })
  await b.account.comments.addComment(roomB, { callId: CALL, momentMs: HOUR, text: 'At the end' })
  await until(has(b.account, roomB, 'Ship it'), 'Ana’s, at Bruno’s')
  await forge(b.room, b.identity, { text: 'forged' }, { signer: await newIdentity() })
  await forge(b.room, b.identity, { text: 'x'.repeat(limits.TEXT.callComment.max + 1) })
  await forge(b.room, b.identity, { text: 'too late', momentMs: HOUR + 1 })
  await forge(b.room, b.identity, { text: 'nowhere', callId: OTHER })
  await forge(b.room, b.identity, { id, text: 'taken over' })
  await b.account.comments.addComment(roomB, { callId: CALL, momentMs: 0, text: 'Last one' })
  await until(async () => (await texts(a.account, roomA)).length === 4, 'the comments')
  await until(async () => (await texts(b.account, roomB)).length === 4, 'the comments there')

  t.alike(await texts(a.account, roomA), ['Last one', 'Agreed', 'Ship it', 'At the end'])
  t.alike(await texts(b.account, roomB), await texts(a.account, roomA), 'the same on every device')
  const { comments: list, recordings } = await a.account.comments.getComments(roomA, CALL)
  t.alike(recordings, [])
  t.alike(
    list.map(({ by, mine, mayDelete }) => [by, mine, mayDelete]),
    [
      [b.hex, false, true],
      [b.hex, false, true],
      [a.hex, true, true],
      [b.hex, false, true]
    ],
    'the room’s owner deletes anyone’s'
  )
  t.alike((await b.account.comments.getComments(roomB, CALL)).comments[2].mayDelete, false)
  const [call] = await a.account.history.getCalls(roomA)
  t.is(call.comments, 4, 'the call says how many it has')
  t.alike(list.map((comment) => comment.seq).sort(), [0, 1, 2, 3], 'each its place in the log')
  t.is(call.newestComment, 3, 'and the newest place')

  await t.exception(
    a.account.comments.addComment(roomA, { callId: CALL, momentMs: HOUR + 1, text: 'x' }),
    /after the call ended/
  )
  await t.exception(
    a.account.comments.addComment(roomA, { callId: OTHER, momentMs: 1, text: 'x' }),
    /That call isn’t in this room/
  )
  await t.exception(a.account.comments.addComment(roomA, { callId: CALL, momentMs: 1, text: '' }))
  await t.exception(a.account.comments.getComments(roomA, 'x'), /callId must be a call id/)
})

test('should take a record only as it was signed, in its own room', async (t) => {
  const { a, roomA } = await pair(t)
  const other = await a.account.roomList.addRoom('Other', { at: 2 })
  const otherHex = a.account.roomOpen._room(other).hex
  const id = await a.account.comments.addComment(roomA, { callId: CALL, momentMs: 5, text: 'Kept' })
  const mine = { signer: a.identity }
  await forge(a.room, a.identity, { text: 'moved' }, { ...mine, signed: { momentMs: 7 } })
  await forge(a.room, a.identity, { text: 'elsewhere' }, { ...mine, signed: { callId: OTHER } })
  await forge(a.room, a.identity, { text: '', voice: VOICE }, { ...mine, signed: { voice: '' } })
  await forge(a.room, a.identity, { text: 'replayed' }, { ...mine, roomKey: otherHex })
  await forge(
    a.room,
    a.identity,
    { id, text: '', deleted: true, momentMs: 5 },
    { ...mine, signed: { deleted: false } }
  )
  await a.room.base.update()
  t.alike(await texts(a.account, roomA), ['Kept'], 'none of them')
})

test('should let its author or a moderator delete a comment, for good, and nobody else', async (t) => {
  const { a, b, roomA, roomB } = await pair(t)
  const mine = await b.account.comments.addComment(roomB, { callId: CALL, momentMs: 1, text: 'B1' })
  const second = await b.account.comments.addComment(roomB, {
    callId: CALL,
    momentMs: 2,
    text: 'B2'
  })
  const ana = await a.account.comments.addComment(roomA, { callId: CALL, momentMs: 3, text: 'A1' })
  await until(async () => (await texts(b.account, roomB)).length === 3, 'the comments')
  await until(async () => (await texts(a.account, roomA)).length === 3, 'the comments at Ana’s')

  await t.exception(
    b.account.comments.deleteComment(roomB, CALL, ana),
    /Only its author, the room’s owner, an admin or a moderator can delete it/
  )
  await forge(b.room, b.identity, { id: ana, text: '', deleted: true, momentMs: 3 })
  await b.account.comments.deleteComment(roomB, CALL, mine)
  await a.account.comments.deleteComment(roomA, CALL, second)
  await until(async () => (await texts(a.account, roomA)).length === 1, 'the deletes')
  t.alike(await texts(a.account, roomA), ['A1'])
  await until(async () => (await texts(b.account, roomB)).length === 1, 'the deletes there')
  for (const [id, momentMs] of [
    [mine, 1],
    [second, 2]
  ]) {
    const kept = await a.room.comments.getComment(CALL, id)
    t.alike(
      [b4a.toString(kept.key, 'hex'), kept.momentMs, kept.text, kept.voice, kept.deleted],
      [b.hex, momentMs, '', '', true],
      'its author and moment stay, nothing of what it said'
    )
  }

  await t.exception(b.account.comments.deleteComment(roomB, CALL, mine), /Comment not found/)
  await t.exception(b.account.comments.deleteComment(roomB, 'x', mine), /Comment not found/)
  await forge(b.room, b.identity, { id: mine, text: 'back' })
  await forge(b.room, b.identity, { id: mine, text: '', deleted: true, momentMs: 1 })
  await b.room.base.update()
  t.alike(await texts(b.account, roomB), ['A1'])
  const [call] = await b.account.history.getCalls(roomB)
  t.is(call.comments, 1, 'deleted ones are not counted')
})

test('should let me delete my comment from my other device', async (t) => {
  const { b, roomB, invite, swarms } = await pair(t, 3)
  const id = await b.account.comments.addComment(roomB, { callId: CALL, momentMs: 1, text: 'B1' })
  const other = await join(t, swarms[2], invite, b.identity)
  await until(has(other.account, other.roomId, 'B1'), 'it, on my other device')
  const [seen] = (await other.account.comments.getComments(other.roomId, CALL)).comments
  t.alike([seen.id, seen.mine, seen.mayDelete], [id, true, true])
  await other.account.comments.deleteComment(other.roomId, CALL, id)
  await until(async () => (await texts(b.account, roomB)).length === 0, 'gone here too')
  t.pass()
})

test('should take no comment from someone muted, and the mute deletes theirs', async (t) => {
  const { a, b, roomA, roomB } = await pair(t)
  await b.account.comments.addComment(roomB, { callId: CALL, momentMs: 1, text: 'B1' })
  await forge(b.room, await newIdentity(), { text: 'B0' })
  await a.account.comments.addComment(roomA, { callId: CALL, momentMs: 2, text: 'A1' })
  await until(async () => (await texts(a.account, roomA)).length === 3, 'the comments')
  await a.account.members.setMuted(roomA, b.hex, true)
  await until(async () => (await b.room.people.getMuted()).has(b.hex), 'the mute')
  await until(async () => (await texts(b.account, roomB)).length === 1, 'the purge, there')
  await until(async () => (await texts(a.account, roomA)).length === 1, 'the purge, here')
  t.alike(await texts(a.account, roomA), ['A1'], 'theirs went with the mute')
  const gone = (await a.room.comments.getComments(CALL)).filter((c) => c.deleted)
  const b1 = gone.find((c) => b4a.equals(c.key, b.identity.key))
  t.is(gone.length, 2)
  t.alike([b1.momentMs, b1.text, b1.voice], [1, '', ''])
  await t.exception(
    b.account.comments.addComment(roomB, { callId: CALL, momentMs: 2, text: 'B2' }),
    /muted/i
  )
  await forge(b.room, b.identity, { text: 'B3' })
  await forge(b.room, await newIdentity(), { text: 'B4' })
  await b.room.base.update()
  t.alike(await texts(b.account, roomB), ['A1'], 'nothing from someone muted, on any device')
})

test('should hold back the comments of someone you blocked, as their messages are', async (t) => {
  const { a, b, roomA, roomB } = await pair(t)
  await b.account.comments.addComment(roomB, { callId: CALL, momentMs: 1, text: 'B1' })
  await a.account.comments.addComment(roomA, { callId: CALL, momentMs: 2, text: 'A1' })
  await until(async () => (await texts(a.account, roomA)).length === 2, 'the comments')
  await a.account.contactBook.setContact(b.hex, { verified: false, blocked: true })
  t.alike(await texts(a.account, roomA), ['A1'])
  t.is((await a.account.history.getCalls(roomA))[0].comments, 1, 'nor counted')
})

test('should keep a person to their share of a call’s comments', async (t) => {
  const { a, roomA } = await pair(t)
  const batch = []
  for (let i = 0; i <= comments.PER_PERSON; i++) {
    const record = a.room.meetings._sign(
      {
        callId: CALL,
        id: comments.newCommentId(),
        momentMs: i,
        text: 'n' + i,
        voice: '',
        deleted: false
      },
      'callComment'
    )
    batch.push(Dispatch.encode('@capy/set-call-comment', record))
  }
  await a.room.base.append(batch)
  await a.room.base.update()
  const list = await texts(a.account, roomA)
  t.is(list.length, comments.PER_PERSON)
  t.is(list[list.length - 1], 'n' + (comments.PER_PERSON - 1), 'the first ones in the log')
  await t.exception(
    a.account.comments.addComment(roomA, { callId: CALL, momentMs: 1, text: 'more' }),
    /all the comments it can keep/,
    'refused before it is written'
  )

  await a.room.calls.setAttendance({ callId: OTHER, joinedMs: 0, leftMs: HOUR })
  const before = limits.PER_PERSON.comments
  limits.PER_PERSON.comments = comments.PER_PERSON
  t.teardown(() => {
    limits.PER_PERSON.comments = before
  })
  await t.exception(
    a.account.comments.addComment(roomA, { callId: OTHER, momentMs: 1, text: 'more' }),
    /all the comments you can keep/
  )
  await forge(a.room, a.identity, { callId: OTHER, text: 'past my share' })
  await a.room.base.update()
  t.alike(await texts(a.account, roomA, OTHER), [], 'nor taken in')
  limits.PER_PERSON.comments = before
})

test('should need an identity to comment', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const store = new Corestore(await t.tmp())
  const account = new Account(store.namespace('account'), swarm, {})
  t.teardown(async () => {
    await account.close()
    await store.close()
  })
  await account.ready()
  const roomId = await account.roomList.addRoom('Nobody', { at: 1 })
  await t.exception(
    account.comments.addComment(roomId, { callId: CALL, momentMs: 1, text: 'hi' }),
    /need an identity/
  )
  await t.exception(account.comments.deleteComment(roomId, CALL, ID), /need an identity/)
  t.alike((await account.comments.getComments(roomId, CALL)).comments, [], 'and reads none')
})

test('should keep a voice comment: a voice message of its author’s, out of the chat', async (t) => {
  const { a, b, roomA, roomB } = await pair(t)
  const posted = []
  b.room.on('posted', (id) => posted.push(id))
  const voice = await voiceComment(b, 30000, { duration: 4000, waveform: [10] })
  await until(async () => (await texts(a.account, roomA)).length === 1, 'the voice comment')
  const [comment] = (await a.account.comments.getComments(roomA, CALL)).comments
  t.alike([comment.voice, comment.text, comment.momentMs], [voice, '', 30000])
  const [view] = await a.account.messages._views(a.room, [await a.room.getMessage(voice)])
  t.is(view.comment, CALL, 'its message says which call it comments on')
  t.ok(view.voice)

  await t.exception(
    b.account.transfers.startClip(roomB, { comment: { callId: CALL, momentMs: 1 } }),
    /A comment is a voice message or a text/
  )
  await t.exception(
    b.account.transfers.startClip(roomB, {
      kind: 'voice',
      comment: { callId: OTHER, momentMs: 1 }
    }),
    /That call isn’t in this room/
  )
  const plain = await b.account.transfers.startClip(roomB, { kind: 'voice' })
  await b.account.transfers.endClip(roomB, plain, { duration: 1000, waveform: [] })
  t.alike(posted, [plain], 'a voice comment wakes nobody’s phone, as a voice message does')
  const clip = async (at, comment, meta = { duration: 1000, waveform: [] }) => {
    const id = await b.room.clips.addClip({ at, kind: 'voice', comment })
    if (meta) await b.room.clips.endClip(id, meta)
    return id
  }
  const other = await clip(1, { callId: OTHER, momentMs: 1000 })
  const moved = await clip(2, { callId: CALL, momentMs: 999 })
  const long = await clip(3, { callId: CALL, momentMs: 1000 }, { duration: 6 * 60000 })
  const unended = await clip(4, { callId: CALL, momentMs: 1000 }, null)
  const bruno = await clip(5, { callId: CALL, momentMs: 1000 })
  await until(async () => !!(await a.room.getMessage(bruno)), 'the voice messages')
  for (const id of [plain, other, moved, long, unended]) {
    await forge(b.room, b.identity, { voice: id, text: '' })
  }
  await forge(b.room, b.identity, { voice, text: '', momentMs: 30000 })
  await forge(a.room, a.identity, { voice: bruno, text: '' })
  await forge(a.room, a.identity, { voice: '001700000000000-00000000', text: '' })
  await b.account.comments.addComment(roomB, { callId: CALL, momentMs: 1, text: 'after' })
  await until(has(a.account, roomA, 'after'), 'the last comment')
  t.alike(await texts(a.account, roomA), ['after', voice], 'none of those')

  const late = await clip(6, { callId: CALL, momentMs: 3 })
  await forge(b.room, b.identity, { voice: late, text: '', momentMs: 3 })
  await until(has(a.account, roomA, late), 'the late one')
  const blob = { key: 'y'.repeat(52), blockOffset: 0, blockLength: 1, byteOffset: 0 }
  await b.room._append(
    Dispatch.encode('@capy/add-video', {
      id: fragmentId(late, 7),
      blob: { ...blob, byteLength: 9e6 },
      info: { clip: late, fragIdx: 7 }
    })
  )
  await until(async () => !(await has(a.account, roomA, late)()), 'refused, unlisted')
  const [call] = await a.account.history.getCalls(roomA)
  t.is(call.comments, 2, 'and not counted')

  await b.account.comments.deleteComment(roomB, CALL, comment.id)
  await until(async () => (await a.room.getMessage(voice)).deleted, 'its message deleted too')
  t.alike(await texts(a.account, roomA), ['after'])
  const [gone] = await a.account.messages._views(a.room, [await a.room.getMessage(voice)])
  t.alike([gone.deleted, gone.comment], [true, CALL], 'its deleted message stays out of the chat')
})

test('should leave no voice message that no comment holds', async (t) => {
  const { a, b, roomA, roomB } = await pair(t)
  const gone = (id) => async () => !!(await b.room.getMessage(id))?.deleted

  const start = () =>
    b.account.transfers.startClip(roomB, { kind: 'voice', comment: { callId: CALL, momentMs: 2 } })
  const long = await start()
  await t.exception(
    b.account.transfers.endClip(roomB, long, { duration: 6 * 60000, waveform: [] }),
    /That voice comment can’t be kept/
  )
  await until(gone(long), 'the refused one deleted')

  const failing = await start()
  const write = b.room.comments.addComment
  b.room.comments.addComment = () => Promise.reject(new Error('disk gone'))
  await t.exception(
    b.account.transfers.endClip(roomB, failing, { duration: 1000, waveform: [] }),
    /disk gone/
  )
  b.room.comments.addComment = write
  await until(gone(failing), 'its message deleted')

  const stuck = await start()
  const end = b.room.clips.endClip
  const drop = b.account.comments._dropVoice
  b.room.clips.endClip = (id) => {
    b.room._clips.get(id).release()
    b.room._clips.delete(id)
    return Promise.reject(new Error('piece lost'))
  }
  b.account.comments._dropVoice = () => Promise.reject(new Error('cleanup failed'))
  await t.exception(b.account.transfers.endClip(roomB, stuck), /piece lost/)
  b.account.comments._dropVoice = drop
  b.room.clips.endClip = end
  await t.exception(b.account.transfers.endClip(roomB, stuck), /No video message is recording/)
  t.absent(await gone(stuck)(), 'left for the sweep')

  const crashed = await start()
  await b.account.transfers.addClipChunk(roomB, crashed, crypto.randomBytes(500))
  const refused = await b.room.clips.addClip({
    at: 9,
    kind: 'voice',
    comment: { callId: CALL, momentMs: 2 }
  })
  await b.room.clips.endClip(refused, { duration: 1000, waveform: [] })
  const recording = await start()
  const ending = await start()
  b.room._clips.get(crashed).release()
  b.room._clips.delete(crashed)
  b.room._clips.get(ending).release()
  b.room._clips.delete(ending)
  b.account.comments._ending.add(ending)
  const failing2 = b.account.comments._dropVoice
  b.account.comments._dropVoice = (room, id) =>
    id === refused
      ? Promise.reject(new Error('cleanup failed'))
      : failing2.call(b.account.comments, room, id)
  await b.account.comments._sweep(b.room)
  b.account.comments._dropVoice = failing2
  t.absent(await gone(refused)(), 'one that failed to go')
  t.ok(await gone(crashed)(), 'does not stop the others')
  await b.account.comments._sweep(b.room)
  t.ok(await gone(refused)(), 'the one no comment holds')
  t.ok(await gone(stuck)(), 'the one whose cleanup failed')
  t.absent(await gone(recording)(), 'not the one recording')
  t.absent(await gone(ending)(), 'nor the one ending now')
  b.account.comments._ending.delete(ending)
  await until(async () => !!(await a.room.getMessage(recording)), 'the recording on A')
  await a.account.comments._sweep(a.room)
  t.absent((await a.room.getMessage(recording)).deleted, 'nor someone else’s, swept by the owner')
  const kept = await voiceComment(b, 4)
  await b.account.comments._sweep(b.room)
  t.absent(await gone(kept)(), 'nor one its comment holds')
  await t.exception(
    b.account.transfers.endClip(roomB, kept, { duration: 1000, waveform: [] }),
    /No video message is recording/
  )
  await b.account.comments._dropVoice(b.room, kept)
  t.absent(await gone(kept)(), 'nor one whose end was said again')

  await b.account.messages.deleteMessage(roomB, recording)
  await until(gone(recording), 'deleted')
  await b.account.transfers.endClip(roomB, recording, { duration: 1000, waveform: [] })
  await until(has(a.account, roomA, kept), 'the kept one')
  t.alike(await texts(a.account, roomA), [kept])

  const stray = await b.room.clips.addClip({
    at: 10,
    kind: 'voice',
    comment: { callId: CALL, momentMs: 2 }
  })
  await b.room.clips.endClip(stray, { duration: 1000, waveform: [] })
  await b.account.close()
  b.account = await openAccount(t, b)
  const room = b.account.roomOpen._room(roomB)
  await until(async () => !!(await room.getMessage(stray))?.deleted, 'swept as the room opened')
  t.pass()
})

test('should delete a voice comment’s message first, so a failed delete finishes on a retry', async (t) => {
  const { a, b, roomA, roomB } = await pair(t)
  const voice = await voiceComment(b, 5)
  await until(has(a.account, roomA, voice), 'the voice comment')
  const [{ id }] = (await b.account.comments.getComments(roomB, CALL)).comments
  const remove = b.room.comments.deleteComment
  b.room.comments.deleteComment = () => Promise.reject(new Error('offline'))
  await t.exception(b.account.comments.deleteComment(roomB, CALL, id), /offline/)
  b.room.comments.deleteComment = remove
  await until(async () => (await a.room.getMessage(voice)).deleted, 'its message went')
  t.alike(await texts(a.account, roomA), [], 'and the comment is no longer shown')
  await b.account.comments.deleteComment(roomB, CALL, id)
  await until(async () => (await a.room.comments.getComment(CALL, id)).deleted, 'the retry')
  t.pass()
})

test('should list the same comments in the same order on every device, a late one too', async (t) => {
  const { a, b, roomA, roomB, invite, swarms } = await pair(t, 3)
  await Promise.all([swarms[0].suspend(), swarms[1].suspend()])
  const ana = await a.account.comments.addComment(roomA, { callId: CALL, momentMs: 9, text: 'A' })
  const bea = await b.account.comments.addComment(roomB, { callId: CALL, momentMs: 9, text: 'B' })
  await a.account.comments.addComment(roomA, { callId: CALL, momentMs: 9, text: 'A2' })
  await Promise.all([swarms[0].resume(), swarms[1].resume()])
  await until(async () => (await texts(a.account, roomA)).length === 3, 'both, at Ana’s')
  await until(async () => (await texts(b.account, roomB)).length === 3, 'both, at Bruno’s')
  const ids = async (account, roomId) =>
    (await account.comments.getComments(roomId, CALL)).comments.map((comment) => comment.id)
  t.alike(await ids(a.account, roomA), await ids(b.account, roomB), 'the same order')
  t.ok((await ids(a.account, roomA)).includes(bea) && (await ids(a.account, roomA)).includes(ana))

  await a.account.comments.deleteComment(roomA, CALL, ana)
  await t.exception(voiceComment(b, 3, { duration: 6 * 60000, waveform: [] }))
  await b.account.comments.addComment(roomB, { callId: CALL, momentMs: 4, text: 'B2' })
  await until(has(a.account, roomA, 'B2'), 'Bruno’s second')
  await a.account.members.setMuted(roomA, b.hex, true)
  await until(async () => (await texts(a.account, roomA)).length === 1, 'the purge')
  const late = await join(t, swarms[2], invite)
  const want = await recordsOf(a.room)
  await until(
    async () => JSON.stringify(await recordsOf(late.room)) === JSON.stringify(want),
    'the late device’s view'
  )
  t.alike(await recordsOf(late.room), want)
  t.alike(await texts(late.account, late.roomId), await texts(a.account, roomA))
})

test('should find a call’s recording sent to the room, where it started on the call’s clock', async (t) => {
  const { a, b, roomA, roomB } = await pair(t)
  const dir = await t.tmp()
  const send = async (recording, name) => {
    const file = path.join(dir, name)
    require('fs').writeFileSync(file, crypto.randomBytes(1000))
    const shared = await a.account.transfers.addFilePath(roomA, file, { draft: name })
    return await a.account.transfers.addFiles(
      roomA,
      { text: '', files: [{ ...shared, type: 'video/webm' }], recording },
      name
    )
  }
  const id = await send({ callId: CALL, offsetMs: 1500 }, 'call.webm')
  const plain = await send(undefined, 'other.webm')
  const bad = await send({ callId: 'x', offsetMs: 0 }, 'bad.webm')
  const elsewhere = await send({ callId: OTHER, offsetMs: 0 }, 'elsewhere.webm')
  for (const one of [plain, bad, elsewhere]) {
    const [view] = await a.account.messages._views(a.room, [await a.room.getMessage(one)])
    t.ok(view.files.length === 1 && view.recording === undefined, 'sent, with no link')
  }
  const live = a.account._live.get(roomA)
  live.calls.add(OTHER)
  const current = await send({ callId: OTHER, offsetMs: 0 }, 'current.webm')
  live.calls.delete(OTHER)
  const [now] = await a.account.messages._views(a.room, [await a.room.getMessage(current)])
  t.alike(now.recording, { callId: OTHER, offsetMs: 0 })
  await a.room.messages.addMessage('fake', { at: 5, recording: { callId: CALL, offsetMs: 0 } })
  const empty = await a.room.clips.draftFor('empty')
  await a.room.messages.addMessage(
    'no files',
    { at: 6, recording: { callId: CALL, offsetMs: 0 } },
    { draft: empty }
  )
  await until(
    async () => (await b.account.comments.getComments(roomB, CALL)).recordings.length === 1,
    'the recording'
  )
  const { recordings } = await b.account.comments.getComments(roomB, CALL)
  t.alike(
    recordings.map(({ id, offsetMs, from, files }) => [id, offsetMs, from, files.length]),
    [[id, 1500, a.hex, 1]]
  )
  const [view] = await b.account.messages._views(b.room, [await b.room.getMessage(id)])
  t.alike(view.recording, { callId: CALL, offsetMs: 1500 })
  const asked = []
  const read = b.room.getMessage
  const want = b.room.messageKeys.wantKeys
  b.room.getMessage = async (one) => ({ ...(await read.call(b.room, one)), locked: true })
  b.room.messageKeys.wantKeys = (ids) => asked.push(...ids)
  const locked = await b.account.comments.getComments(roomB, CALL)
  b.room.getMessage = read
  b.room.messageKeys.wantKeys = want
  t.alike([locked.recordings, locked.waiting, asked], [[], [id], [id]])
  await b.account.contactBook.setContact(a.hex, { verified: false, blocked: true })
  t.alike(
    (await b.account.comments.getComments(roomB, CALL)).recordings,
    [],
    'none from someone blocked'
  )
  await b.account.contactBook.setContact(a.hex, { verified: false, blocked: false })
  await a.account.messages.deleteMessage(roomA, id)
  await until(
    async () => (await b.account.comments.getComments(roomB, CALL)).recordings.length === 0,
    'a deleted one is not listed'
  )
  t.pass()
})

test('should keep no comment in a secure room', async (t) => {
  const { a, b, roomId, bId } = await securePair(t, { capacity: 3 })
  await t.exception(
    a.account.comments.addComment(roomId, { callId: CALL, momentMs: 1, text: 'x' }),
    /keeps nothing|secure/i
  )
  const room = b.account.rooms.get(bId)
  await forge(room, room.identity, { text: 'kept?' })
  await room.base.update()
  t.alike(await room.comments.getComments(CALL), [])
  t.alike((await b.account.comments.getComments(bId, CALL)).comments, [])
  await b.account.comments._sweep(room)
})

test('should hand a call’s comments to the account, and answer with them', async (t) => {
  const calls = []
  const account = {
    comments: {
      getComments: (roomId, callId) => {
        calls.push(['getComments', roomId, callId])
        return { callId, comments: [], recordings: [] }
      },
      addComment: (roomId, fields) => {
        calls.push(['addComment', roomId, fields])
        return ID
      },
      deleteComment: (roomId, callId, id) => calls.push(['deleteComment', roomId, callId, id])
    },
    transfers: {
      startClip: (roomId, opts) => {
        calls.push(['startClip', roomId, opts])
        return VOICE
      },
      addFiles: (roomId, message) => {
        calls.push(['addFiles', roomId, message.recording])
        return VOICE
      }
    }
  }
  const { handle, written } = setup({ session: { requireAccount: () => account } })
  await handle(json({ type: 'get-call-comments', roomId: 'r1', callId: CALL }))
  await handle(
    json({ type: 'add-call-comment', roomId: 'r1', callId: CALL, momentMs: 5, text: 'hi', x: 1 })
  )
  await handle(json({ type: 'delete-call-comment', roomId: 'r1', callId: CALL, id: ID }))
  const comment = { callId: CALL, momentMs: 5 }
  await handle(json({ type: 'clip-start', roomId: 'r1', kind: 'voice', comment }))
  const blob = { key: 'y'.repeat(52), blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: 2 }
  const files = [{ name: 'call.webm', type: 'video/webm', size: 2, blob }]
  const recording = { callId: CALL, offsetMs: 1500 }
  await handle(json({ type: 'add-files', roomId: 'r1', ref: 4, files, recording }))
  t.alike(calls, [
    ['getComments', 'r1', CALL],
    ['addComment', 'r1', { callId: CALL, momentMs: 5, text: 'hi' }],
    ['deleteComment', 'r1', CALL, ID],
    ['startClip', 'r1', { kind: 'voice', comment }],
    ['addFiles', 'r1', { callId: CALL, offsetMs: 1500 }]
  ])
  t.alike(parsed(written), [
    { type: 'call-comments', roomId: 'r1', callId: CALL, comments: [], recordings: [] },
    { type: 'call-comment-added', roomId: 'r1', callId: CALL, id: ID },
    { type: 'call-comment-deleted', roomId: 'r1', callId: CALL, id: ID },
    { type: 'clip-started', roomId: 'r1', clipId: VOICE },
    { type: 'files-added', roomId: 'r1', ref: 4, messageId: VOICE }
  ])
})
