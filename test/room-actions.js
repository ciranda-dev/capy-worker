const test = require('brittle')
const b4a = require('b4a')
const Dispatch = require('../spec/dispatch')
const { signable } = require('../workers/lib/identity')
const { createSwarms, newIdentity } = require('./helpers')
const {
  NO_SUCH,
  id,
  openRoom,
  textsOf,
  sleep,
  textsAndMessages,
  writer
} = require('./helpers/room')

test('should pin and unpin a message for everyone, newest change first', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const other = await newIdentity()
  const { room } = await openRoom(t, swarm, { identity })
  await room.messages.addMessage('agenda', { at: 1 })
  await room.messages.addMessage('notes', { at: 2 })
  const [agenda, notes] = await textsAndMessages(room, 2)
  const sign = (record) => ({ ...record, proof: identity.sign(signable.pin(room.hex, record)) })

  await room.messages.setPin(agenda.id, true)
  await sleep(5)
  await room.messages.setPin(notes.id, true)
  await room.base.update()
  t.alike(
    (await room.messages.getPins()).map((pin) => pin.id),
    [notes.id, agenda.id],
    'the most recently pinned first'
  )

  await sleep(5)
  await room.messages.setPin(agenda.id, false)
  const stale = sign({ id: notes.id, pinned: false, key: identity.key, at: 1 })
  const forged = sign({ id: agenda.id, pinned: true, key: other.key, at: Date.now() + 1000 })
  const missing = sign({ id: NO_SUCH, pinned: true, key: identity.key, at: Date.now() })
  for (const record of [stale, forged, missing]) {
    await room.base.append(Dispatch.encode('@capy/set-pin', record))
  }
  await room.base.update()

  t.alike(
    (await room.messages.getPins()).map((pin) => pin.id),
    [notes.id],
    "unpinned; an older change, someone else's key or a message not in the room count for nothing"
  )
  t.is((await room.getMessage(notes.id)).text, 'notes')
})

async function until(room, check) {
  while (true) {
    const updated = new Promise((resolve) => room.once('update', resolve))
    const value = await check(room)
    if (value) return value
    await updated
  }
}

async function reactionsOn(room, id) {
  const records = await room.messages.getReactions(id)
  return records
    .filter((record) => record.id === id && record.on)
    .map((record) => [record.emoji, b4a.toString(record.key, 'hex')])
    .sort()
}

test('should sign what a message replies to, mentions or is, and nothing else checks out', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = await openRoom(t, swarmA, { identity: idA })
  const b = await openRoom(t, swarmB, { invite: await a.room.getInvite(), identity: idB })
  const first = await a.room.messages.addMessage('who has the build?', { at: 1 })
  await textsOf(b.room, 1)

  const mentions = [{ key: idA.hex, start: 3, end: 7 }]
  await b.room.messages.addMessage('me @lia', { at: 2, reply: first, mentions })
  await b.room.messages.addMessage("let's go", { at: 3, sticker: 'lets-go' })
  const [, reply, sticker] = await textsAndMessages(a.room, 3)
  t.is(reply.info.reply, first, 'the reply names the message it answers')
  t.alike(reply.info.mentions, mentions, 'and who it mentions')
  t.is(a.room.messages.verifyMessage(reply), idB.hex, 'all of it signed by its author')
  t.is(sticker.info.sticker, 'lets-go')
  t.is(a.room.messages.verifyMessage(sticker), idB.hex)

  // Extras stored but not signed as stored make the message check out as nobody
  const evil = b.room
  let n = 0
  const forge = async (text, stored, signedWith) => {
    const id = '00177000000000' + n++ + '-0a1b2c3d'
    const proof = idB.sign(signable.message(evil.hex, id, text, signedWith))
    await evil.base.append(Dispatch.encode('@capy/add-message', { id, text, info: stored, proof }))
  }
  const other = [{ key: idB.hex, start: 0, end: 4 }]
  await forge('@lia hi', { at: 4, mentions }, { mentions: [[idB.hex, 0, 4]] })
  await forge('@lia hi', { at: 5, mentions }, null)
  await forge('a sticker', { at: 6, sticker: 'hi' }, { sticker: 'bye' })
  await forge('a reply', { at: 7, reply: first }, null)
  await forge('@vic', { at: 8, mentions: other }, { mentions: [[idB.hex, 0, 4]] })
  const messages = await textsAndMessages(a.room, 8)
  t.alike(
    messages.slice(3).map((message) => a.room.messages.verifyMessage(message)),
    [null, null, null, null, idB.hex],
    'only the one whose extras were signed checks out'
  )
  t.is(
    a.room.messages.verifyMessage(messages[0]),
    idA.hex,
    'a plain message still signs as before 9.1'
  )
})

test('should skip a message whose reply, mentions or sticker break their shape, and go on', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = await openRoom(t, swarmA, { identity: idA })
  const b = await openRoom(t, swarmB, { invite: await a.room.getInvite(), identity: idB })
  const evil = b.room
  const write = (n, info) =>
    evil.base.append(
      Dispatch.encode('@capy/add-message', {
        id: '00177000000000' + n + '-0a1b2c3d',
        text: '@all broken',
        info
      })
    )
  await write(1, { at: 1, reply: 'x'.repeat(100000) })
  await write(2, { at: 1, reply: null })
  await write(3, { at: 1, mentions: 'everyone' })
  await write(4, {
    at: 1,
    mentions: Array.from({ length: 5000 }, () => ({ key: idA.hex, start: 0, end: 4 }))
  })
  await write(5, { at: 1, mentions: [{ key: '<img src=x onerror=alert(1)>', start: 0, end: 4 }] })
  await write(6, { at: 1, sticker: '../../etc/passwd' })
  await write(7, { at: 1, sticker: 'hi', files: [{ name: 'a' }] })
  await write(8, { at: 1, sticker: 'hi', clip: true })
  await write(9, ['not', 'an', 'object'])
  await evil.messages.addMessage('still here', { at: 2, sticker: 'hi' })
  await a.room.messages.addMessage('me too', { at: 3, reply: '001770000000009-0a1b2c3d' })

  const texts = await textsOf(a.room, 2)
  // Not even the one whose info isn't an object: a record's shape is checked first
  t.alike(texts, ['still here', 'me too'], 'none of the broken ones lands')
  t.alike(await textsOf(b.room, 2), texts, 'the same on the writer')
})

test('should keep reactions: one per person per emoji, the newest change, the same everywhere', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const [idA, idB] = [await newIdentity(), await newIdentity()]
  const a = await openRoom(t, swarmA, { identity: idA })
  const b = await openRoom(t, swarmB, { invite: await a.room.getInvite(), identity: idB })
  const id = await a.room.messages.addMessage('ship it?', { at: 1 })
  await textsOf(b.room, 1)

  await a.room.messages.setReaction(id, '👍', true)
  await a.room.messages.setReaction(id, '👍', true)
  await b.room.messages.setReaction(id, '👍', true)
  await b.room.messages.setReaction(id, '🎉', true)
  const all = [
    ['👍', idA.hex],
    ['👍', idB.hex],
    ['🎉', idB.hex]
  ].sort()
  const same = (room, expected) =>
    until(
      room,
      async () => JSON.stringify(await reactionsOn(room, id)) === JSON.stringify(expected)
    )
  await same(a.room, all)
  await same(b.room, all)
  t.pass('both see two 👍 and one 🎉')

  await a.room.messages.setReaction(id, '👍', false)
  const after = [
    ['👍', idB.hex],
    ['🎉', idB.hex]
  ].sort()
  await same(b.room, after)
  t.pass('taken back, for everyone')
  t.is((await a.room.messages.getMyReactions(id)).length, 0)
  t.is((await b.room.messages.getMyReactions(id)).length, 2)

  // B's app replays A's signed 'on' and writes what Capy never would
  const records = await a.room.messages.getReactions(id)
  const off = records.find((record) => record.emoji === '👍' && b4a.equals(record.key, idA.key))
  const evil = b.room
  const write = writer(evil)
  const replay = { id, emoji: '👍', on: true, at: off.at - 1, key: idA.key }
  replay.proof = idA.sign(signable.reaction(a.room.hex, replay))
  await evil.base.append(Dispatch.encode('@capy/set-reaction', replay))
  const again = { ...replay, at: off.at }
  again.proof = idA.sign(signable.reaction(a.room.hex, again))
  await evil.base.append(Dispatch.encode('@capy/set-reaction', again))
  const reaction = (fields, identity = idB, signer = identity) =>
    write('@capy/set-reaction', 'reaction', identity, { id, on: true, at: 9e12, ...fields }, signer)
  await reaction({ emoji: '😂' }, idA, idB)
  await reaction({ emoji: 'lol' })
  await reaction({ emoji: '👍\nx' })
  await reaction({ emoji: '🔥'.repeat(5000) })
  await reaction({ emoji: '🔥', id: 'nope' })
  await reaction({ emoji: '🔥', id: '001700000000000-0a1b2c3d' })
  await reaction({ emoji: '😮', on: false })
  await evil.base.append(
    Dispatch.encode('@capy/set-reaction', {
      id,
      emoji: '🔥',
      on: true,
      at: 9,
      key: idB.key,
      proof: b4a.alloc(64)
    })
  )
  await evil.base.append(
    Dispatch.encode('@capy/set-reaction', {
      id,
      emoji: '🔥',
      on: true,
      at: 9,
      key: b4a.alloc(3),
      proof: b4a.alloc(64)
    })
  )
  await evil.base.append(b4a.from('not a record'))
  await evil.messages.addMessage('after all that', { at: 2 })

  t.alike(await textsOf(a.room, 2), ['ship it?', 'after all that'], "A's room still applies")
  t.alike(await reactionsOn(a.room, id), after, 'none of it changed the reactions')
  t.alike(await reactionsOn(b.room, id), after, 'the same on the writer')
  t.is((await a.room.messages.getReactions('')).length, 3, 'nothing stored for the rest')
})

test('should cap the emoji one device puts on a message, however many identities it has', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const idA = await newIdentity()
  const a = await openRoom(t, swarmA, { identity: idA })
  const b = await openRoom(t, swarmB, { invite: await a.room.getInvite(), identity: idA })
  const id = await a.room.messages.addMessage('react to me', { at: 1 })
  await textsOf(b.room, 1)
  const evil = b.room
  const write = writer(evil)
  const emoji = [...'😀😃😄😁😆😅🤣😂🙂🙃😉😊😇🥰😍🤩😘😗😚😙🥲😋😛😜🤪']
  const people = []
  for (let i = 0; i < emoji.length; i++) people.push(await newIdentity())
  for (let i = 0; i < emoji.length; i++) {
    await write('@capy/set-reaction', 'reaction', people[i], {
      id,
      emoji: emoji[i],
      on: true,
      at: 1
    })
  }
  const flood = []
  for (let at = 2; at < 302; at++) {
    const record = { id, emoji: '👀', on: at % 2 === 1, at, key: people[0].key }
    record.proof = people[0].sign(signable.reaction(evil.hex, record))
    flood.push(Dispatch.encode('@capy/set-reaction', record))
  }
  await evil.base.append(flood)
  await evil.messages.addMessage('done', { at: 2 })
  await textsOf(a.room, 2)

  const on = await reactionsOn(a.room, id)
  t.is(on.length, 20, 'twenty different emoji from that device, no more')
  t.alike(on.map(([e]) => e).sort(), emoji.slice(0, 20).sort(), 'the first twenty in the log')
  t.alike(await reactionsOn(b.room, id), on, 'the same on the writer')

  await write('@capy/set-reaction', 'reaction', people[0], {
    id,
    emoji: emoji[0],
    on: false,
    at: 400
  })
  await write('@capy/set-reaction', 'reaction', people[24], {
    id,
    emoji: emoji[24],
    on: true,
    at: 400
  })
  const swapped = await until(a.room, async (room) => {
    const now = await reactionsOn(room, id)
    return now.some(([e]) => e === emoji[24]) && now
  })
  t.is(swapped.length, 20)
  t.absent(swapped.some(([e]) => e === emoji[0]))

  for (let i = 0; i < 20; i++) await a.room.messages.setReaction(id, emoji[i], true)
  await a.room.messages.setReaction(id, '🔥', true)
  await a.room.base.update()
  const mine = (await a.room.messages.getReactions(id)).filter(
    (record) => record.on && b4a.equals(record.writer, a.room.base.local.key)
  )
  t.is(mine.length, 20, "A's device too")
})
