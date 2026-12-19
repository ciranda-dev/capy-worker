const test = require('brittle')
const b4a = require('b4a')
const Hyperblobs = require('hyperblobs')
const Dispatch = require('../spec/dispatch')
const { createSwarms, newIdentity, next } = require('./helpers')
const { openAccount, nextTexts, twoPeople } = require('./helpers/account')

// Resolves with the first message the account pushes whose words start with `starts`, as they
// open here: with the message, or once its key came after it (messages-changed)
function opened(account, starts) {
  return new Promise((resolve) => {
    const on = (id, messages) => {
      const found = messages.find((message) => String(message.text).startsWith(starts))
      if (!found) return
      account.removeListener('messages', on)
      account.removeListener('messages-changed', on)
      resolve(found)
    }
    account.on('messages', on)
    account.on('messages-changed', on)
  })
}

// What a clip's pieces hold, read from the room's own copy
async function clipBytes(account, roomId, clipId) {
  const room = account.rooms.get(roomId)
  const { fragments } = await room.clips.getClip(clipId)
  const parts = []
  for (const { blob } of fragments) {
    parts.push(await new Hyperblobs(room.media.get(blob.key).core).get(blob))
  }
  return b4a.toString(b4a.concat(parts))
}

test('should share a video message while it records, as links to its pieces', async (t) => {
  const { a, b, roomA, roomB } = await twoPeople(t)
  const shown = next(b, 'messages', (id, messages) => id === roomB && messages.some((m) => m.clip))
  const clipId = await a.transfers.startClip(roomA)
  const [, [message]] = await shown
  t.is(message.id, clipId)
  t.is(message.text, 'Video message')
  t.ok(message.clip, 'B knows it is a video message')

  const first = await b.transfers.getClip(roomB, clipId)
  t.alike(first, { fragments: [], done: false }, 'nothing recorded yet')
  const grew = next(b, 'clip', (id, clip, next) => id === roomB && next.fragments.length === 2)
  await a.transfers.addClipChunk(roomA, clipId, b4a.from('header'))
  await a.transfers.addClipChunk(roomA, clipId, b4a.from('more'))
  const [, , live] = await grew
  t.alike(
    live.fragments.map((fragment) => fragment.fragIdx),
    [0, 1]
  )
  t.ok(live.fragments[0].link.startsWith('http://127.0.0.1:'), 'served by the blob server')
  t.ok(live.fragments[0].link.includes('type=video%2Fwebm'))

  const ended = next(b, 'clip', (id, clip, next) => id === roomB && next.done)
  await a.transfers.endClip(roomA, clipId)
  const [, , done] = await ended
  t.is(done.fragments.length, 2, 'it ended with both pieces')
  t.alike(
    (await a.transfers.getClip(roomA, clipId)).fragments.map((fragment) => fragment.fragIdx),
    [0, 1],
    'a finished clip is not watched any more'
  )
  await b.messages.addMessage(roomB, 'nice', { at: Date.now() }) // a later update sends nothing more
  await next(a, 'messages', (id) => id === roomA)
  await t.exception(a.transfers.getClip('nope', clipId), /Room not found/)
})

test('should share a voice message as a clip with its length and waveform', async (t) => {
  const { a, b, roomA, roomB } = await twoPeople(t)
  const shown = next(b, 'messages', (id, messages) => id === roomB && messages.some((m) => m.voice))
  const clipId = await a.transfers.startClip(roomA, { kind: 'voice' })
  const [, [message]] = await shown
  t.is(message.text, 'Voice message')
  t.ok(message.clip && message.voice, 'B knows it is a voice message')
  await a.transfers.addClipChunk(roomA, clipId, b4a.from('opus'))
  const ended = next(b, 'clip', (id, clip, next) => id === roomB && next.done)
  await b.transfers.getClip(roomB, clipId) // B watches it
  await a.transfers.endClip(roomA, clipId, { duration: 2400, waveform: [10, 90] })
  const [, , done] = await ended
  t.alike(done.meta, { duration: 2400, waveform: [10, 90] })
  t.is(done.fragments.length, 1)
})

test('should send a voice message as it was recorded (1.0.17: no voice filter)', async (t) => {
  const { a, b, roomA, roomB } = await twoPeople(t)
  const clipId = await a.transfers.startClip(roomA, { kind: 'voice' })
  await a.transfers.addClipChunk(roomA, clipId, b4a.from('opus1'))
  await a.transfers.addClipChunk(roomA, clipId, b4a.from('opus2'))
  t.is(
    (await a.transfers.getClip(roomA, clipId)).fragments.length,
    2,
    'each piece in the room as it came'
  )
  const ended = next(b, 'clip', (id, clip, next) => id === roomB && next.done)
  await b.transfers.getClip(roomB, clipId)
  await a.transfers.endClip(roomA, clipId, { duration: 2400, waveform: [10, 90] })
  const [, , done] = await ended
  t.alike(
    done.meta,
    { duration: 2400, waveform: [10, 90] },
    'the length and waveform it was sent with'
  )
  t.is(await clipBytes(a, roomA, clipId), 'opus1opus2', 'the bytes as recorded')

  const video = await a.transfers.startClip(roomA)
  await a.transfers.addClipChunk(roomA, video, b4a.from('vp8'))
  t.is(
    (await a.transfers.getClip(roomA, video)).fragments.length,
    1,
    'a video message goes live, as ever'
  )
  await a.transfers.endClip(roomA, video)
})

test('should reply, mention and send stickers, as the view shows them', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const received = next(b, 'messages', (id, messages) => id === roomB && messages.length > 0)
  await a.messages.addMessage(roomA, 'Who has the build?', { at: 5 })
  const [, [question]] = await received

  const replied = next(a, 'messages', (id, messages) => id === roomA && messages[0].reply)
  const mentions = [{ key: idA.hex, start: 3, end: 7 }]
  const sent = await b.messages.addMessage(roomB, 'me @lia', {
    at: 6,
    reply: question.id,
    mentions
  })
  const [, [reply]] = await replied
  t.is(reply.id, sent, 'addMessage says the id')
  t.is(reply.reply, question.id, 'it says what it answers')
  t.alike(
    reply.quote,
    { id: question.id, from: idA.hex, mine: true, verified: true, text: 'Who has the build?' },
    'and quotes it, as the device that reads it sees it'
  )
  t.alike(reply.mentions, mentions)
  t.ok(reply.mentionsMe, 'lit for the one it mentions')
  t.ok(reply.verified)

  const own = await b.messages.getOlder(roomB, '9')
  t.absent(own.find((message) => message.id === sent).mentionsMe, 'not for its author')

  // An '@name' in code mentions nobody, signed or not
  const coded = opened(a, 'see `@lia`')
  await b.messages.addMessage(roomB, 'see `@lia` and @lia', {
    at: 6,
    mentions: [
      { key: idA.hex, start: 5, end: 9 },
      { key: idA.hex, start: 15, end: 19 }
    ]
  })
  const both = await coded
  t.alike(both.mentions, [{ key: idA.hex, start: 15, end: 19 }], 'only the one outside the code')
  t.ok(both.mentionsMe)
  const blocked = opened(a, '```')
  await b.messages.addMessage(roomB, '```\n@lia\n```', {
    at: 6,
    mentions: [{ key: idA.hex, start: 4, end: 8 }]
  })
  const block = await blocked
  t.alike(block.mentions, [], 'none in a block')
  t.absent(block.mentionsMe, 'and nobody is mentioned')

  const stuck = next(b, 'messages', (id, messages) => id === roomB && messages[0].sticker)
  await a.messages.addMessage(roomA, "let's go", { at: 7, sticker: 'lets-go', reply: sent })
  const [, [sticker]] = await stuck
  t.is(sticker.sticker, 'lets-go')
  t.is(sticker.text, "let's go", 'its words, for previews and older apps')
  t.is(sticker.quote.text, 'me @lia')

  const gone = next(a, 'messages', (id, messages) => id === roomA && messages[0].text === 'lost')
  await a.messages.addMessage(roomA, 'lost', { at: 8, reply: '001700000000000-0a1b2c3d' })
  const [, [lost]] = await gone
  t.is(lost.quote, null, 'a reply to a message that isn’t here quotes nothing')

  const shared = await a.transfers.addFiles(roomA, { text: 'here', files: [], reply: question.id })
  t.ok(shared, 'files can answer a message too')
  await t.exception(
    a.transfers.addFiles(roomA, { text: '', files: [], sticker: 'hi' }),
    /sticker must be the name of a sticker/
  )

  await t.exception(
    a.messages.addMessage(roomA, 'hi', { at: 9, reply: 'x' }),
    /reply must be a message id/
  )
  await t.exception(
    a.messages.addMessage(roomA, 'hi you', {
      at: 9,
      mentions: [{ key: idB.hex, start: 0, end: 3 }]
    }),
    /starts with '@'/
  )
  await t.exception(
    a.messages.addMessage(roomA, 'hi', { at: 9, sticker: '<svg>' }),
    /sticker must be/
  )

  // B's app writes a mention of A under a proof that doesn't hold: it isn't lit for A
  const forged = next(a, 'messages', (id, messages) => messages[0].text === '@lia look')
  await b.rooms.get(roomB).base.append(
    Dispatch.encode('@capy/add-message', {
      id: '001770000000000-0a1b2c3d',
      text: '@lia look',
      info: { at: 10, mentions: [{ key: idA.hex, start: 0, end: 4 }] },
      proof: b4a.alloc(64)
    })
  )
  const [, [unverified]] = await forged
  t.absent(unverified.verified)
  t.absent(unverified.mentions, 'no mentions from an author nobody can name')
  t.absent(unverified.mentionsMe)
})

test('should tie a reply to its thread, signed like any message, and keep the tie when it is deleted', async (t) => {
  const { a, b, idA, roomA, roomB } = await twoPeople(t)
  const received = next(b, 'messages', (id, messages) => id === roomB && messages.length > 0)
  await a.messages.addMessage(roomA, 'Who has the build?', { at: 5 })
  const [, [root]] = await received
  t.absent(root.thread, 'a plain message is in no thread')

  // B replies in the thread of A's message: it answers it (an older app shows a quote of it)
  // and says it is in its thread
  const heard = next(a, 'messages', (id, messages) => id === roomA && messages[0].thread)
  const mentions = [{ key: idA.hex, start: 0, end: 4 }]
  const sent = await b.messages.addMessage(roomB, '@lia me', { at: 6, thread: root.id, mentions })
  const [, [reply]] = await heard
  t.is(reply.id, sent)
  t.is(reply.thread, root.id, 'it says which thread')
  t.is(reply.reply, root.id, 'and answers its first message, as a plain reply')
  t.is(reply.quote.text, 'Who has the build?', 'with the quote an older app shows')
  t.absent(reply.also, 'only in the thread')
  t.ok(reply.verified, 'signed by its author: the thread link is part of what it signs')
  t.ok(reply.mentionsMe, 'a mention in a thread lights for the one mentioned')

  // Also sent to the room, and answering another reply of the thread
  const also = next(a, 'messages', (id, messages) => id === roomA && messages[0].also)
  const second = await b.messages.addMessage(roomB, 'and here', {
    at: 7,
    thread: root.id,
    reply: sent,
    also: true
  })
  const [, [shown]] = await also
  t.is(shown.also, true)
  t.is(shown.reply, sent, 'a reply to a reply of the thread')
  t.is(shown.thread, root.id)

  // a thread reply with files and a sticker are the room's own
  const files = await b.transfers.addFiles(roomB, { text: 'a file', files: [], thread: root.id })
  t.ok(files)
  await t.exception(
    b.messages.addMessage(roomB, 'hi', { at: 8, thread: 'x' }),
    /thread must be a message id/
  )
  await t.exception(
    b.messages.addMessage(roomB, 'hi', { at: 8, also: true }),
    /also needs a thread/
  )

  // Deleting the reply keeps it in its thread (and out of the room's chat) for every device. Its
  // key coming after it is a change the view hears too (UNLOCK_BATCH ms on): the delete is the one
  const gone = next(a, 'messages-changed', (id, list) =>
    list.some((one) => one.id === sent && one.deleted)
  )
  await b.messages.deleteMessage(roomB, sent)
  const [, changed] = await gone
  const view = changed.find((one) => one.id === sent)
  t.ok(view.deleted)
  t.is(view.thread, root.id, 'a deleted reply is still not a message of the room')
})

test('should share reactions on messages: counts, who, mine, and take them back', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const received = next(b, 'messages', (id, messages) => id === roomB && messages.length > 0)
  await a.messages.addMessage(roomA, 'Ship it?', { at: 5 })
  const [, [message]] = await received
  const reactionsWith = (account, roomId, check) =>
    next(account, 'reactions', (id, reactions) => id === roomId && check(reactions[message.id]))

  const one = reactionsWith(a, roomA, (list) => list?.length === 1)
  await b.messages.setReaction(roomB, message.id, '👍', true)
  const [, first] = await one
  t.alike(first, {
    [message.id]: [{ emoji: '👍', count: 1, keys: [idB.hex], mine: false }]
  })

  const two = reactionsWith(b, roomB, (list) => list?.[0].count === 2)
  await a.messages.setReaction(roomA, message.id, '👍', true)
  const [, second] = await two
  t.alike(second[message.id], [{ emoji: '👍', count: 2, keys: [idB.hex, idA.hex], mine: true }])

  const back = reactionsWith(b, roomB, (list) => list?.[0].count === 1)
  await a.messages.setReaction(roomA, message.id, '👍', false)
  await back
  t.pass('taken back for everyone')

  await t.exception(
    a.messages.setReaction(roomA, 'x', '👍', true),
    /messageId must be a message id/
  )
  await t.exception(
    a.messages.setReaction(roomA, message.id, 'yes', true),
    /emoji must be one emoji/
  )
  await t.exception(
    a.messages.setReaction(roomA, message.id, '👍', 'on'),
    /on must be true or false/
  )
  await t.exception(a.messages.setReaction('nope', message.id, '👍', true), /Room not found/)
  await t.exception(
    a.messages.setReaction(roomA, '001700000000000-0a1b2c3d', '👍', true),
    /Message not found/
  )

  const emoji = [...'😀😃😄😁😆😅🤣😂🙂🙃😉😊😇🥰😍🤩😘😗😚😙']
  for (const e of emoji) await a.messages.setReaction(roomA, message.id, e, true)
  await a.messages.setReaction(roomA, message.id, '😀', true) // one it has: fine
  await t.exception(
    a.messages.setReaction(roomA, message.id, '🔥', true),
    /up to 20 of your reactions/
  )
})

test('should push the reactions of older pages once the view has them', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const identity = await newIdentity()
  const { account } = await openAccount(t, swarm, { identity })
  const id = await account.roomList.addRoom('Design', { at: 1 })
  t.alike(await account.messages.getReactions(id), {}, 'nothing before there are messages')
  const pushed = []
  account.on('messages', (roomId, messages) => pushed.push(...messages))
  for (const [i, text] of ['one', 'two', 'three'].entries()) {
    const sent = nextTexts(account, id)
    await account.messages.addMessage(id, text, { at: i + 2 })
    await sent
  }
  await account.messages.setReaction(id, pushed[0].id, '🎉', true)
  // As if the view only had the newest one, and then scrolled up
  const live = account._live.get(id)
  live.oldest = pushed[2].id
  t.alike(await account.messages.getReactions(id), {}, 'only what the view holds')
  const more = next(account, 'reactions', (roomId, reactions) => !!reactions[pushed[0].id])
  await account.messages.getOlder(id, pushed[2].id)
  const [, reactions] = await more
  t.is(reactions[pushed[0].id][0].emoji, '🎉', 'the page it scrolled to, too')
  await account.messages.getOlder(id, pushed[0].id)
  t.is(live.oldest, pushed[0].id, 'an empty page changes nothing')
})
