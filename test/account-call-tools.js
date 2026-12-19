const test = require('brittle')
const b4a = require('b4a')
const { next } = require('./helpers')
const { twoPeople, findKey, callWith } = require('./helpers/account')

test("should let the room's owner end the call for everyone", async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  let members = await b.members.getMembers(roomB)
  while (!findKey(members, idA.hex)?.owner) {
    await new Promise((resolve) => setTimeout(resolve, 50)) // the owner record replicates
    members = await b.getMembers(roomB)
  }
  t.absent(findKey(members, idB.hex).owner, 'whoever joined is not the owner')

  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  await next(
    a,
    'call',
    callWith(roomA, (people) => people.length === 2)
  )
  await t.exception(b.calls.endCall(roomB), /Only the room's owner/)
  b._live.get(roomB).presence.messages.endCall() // by hand: A doesn't obey someone who doesn't own it
  await new Promise((resolve) => setTimeout(resolve, 200))
  t.is(a.calls.getCall(roomA).length, 2, 'still both in it')

  const ended = next(b, 'call-ended', (id) => id === roomB)
  const empty = next(
    a,
    'call',
    callWith(roomA, (people) => people.length === 0)
  )
  await a.calls.endCall(roomA)
  const [, by] = await ended
  t.is(by, idA.hex, 'B was told who ended it')
  t.alike(b.calls.getCall(roomB), [], 'B left the call')
  await empty
  t.pass('and A sees nobody left in it')

  a._live.get(roomA).presence.messages.endCall() // with nobody in the call, nothing happens
  await new Promise((resolve) => setTimeout(resolve, 200))
  t.alike(b.calls.getCall(roomB), [])
  await t.exception(a.calls.endCall('nope'), /Room not found/)
})

test('should run a round in the call: one order for everyone, moved along by anyone', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  t.exception(() => a.callTools.startRound(roomA, 60), /Join the call first/)
  t.exception(() => a.callTools.actRound(roomA, 'next'), /Join the call first/)
  const bothA = next(
    a,
    'call',
    callWith(roomA, (people) => people.length === 2)
  )
  const bothB = next(
    b,
    'call',
    callWith(roomB, (people) => people.length === 2)
  )
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  await Promise.all([bothA, bothB])
  t.exception(() => a.callTools.actRound(roomA, 'next'), /no round/)

  const mine = next(a, 'round', (id, view) => id === roomA && view)
  const theirs = next(b, 'round', (id, view) => id === roomB && view)
  a.callTools.startRound(roomA, 90)
  const [, started] = await mine
  const [, heard] = await theirs
  t.alike([...started.order].sort(), [idA.hex, idB.hex].sort(), 'both are in it')
  t.alike(heard.order, started.order, 'the same order on both devices')
  t.is(heard.secs, 90)
  t.is(heard.current, started.order[0])
  t.exception(() => b.callTools.startRound(roomB, 60), /already on/)

  // B presses Next: A's device follows
  const moved = next(a, 'round', (id, view) => id === roomA && view.turn === 1)
  b.callTools.actRound(roomB, 'next')
  t.is((await moved)[1].current, started.order[1])
  const paused = next(b, 'round', (id, view) => id === roomB && view.paused)
  a.callTools.actRound(roomA, 'pause')
  t.is((await paused)[1].turn, 1, 'and anyone can pause')
  const over = next(b, 'round', (id, view) => id === roomB && view.finished)
  a.callTools.actRound(roomA, 'stop')
  await over

  // A leaves the call: its copy of the round goes, B keeps its own
  const gone = next(a, 'round', (id, view) => id === roomA && view === null)
  await a.calls.leaveCall(roomA)
  await gone
  t.exception(() => a.callTools.actRound(roomA, 'next'), /Join the call first/)
  t.ok(b._live.get(roomB).round.view.finished)

  // A comes back and gets B's state as B holds it
  const back = next(a, 'round', (id, view) => id === roomA && view && view.finished)
  a.calls.joinCall(roomA)
  await back
  await sleep(10)
  t.pass('whoever comes in later hears the round as it is')
})

test('should split the call into groups that hear only themselves, and bring them back', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)

  t.exception(
    () => a.callTools.startBreakout(roomA, { mode: 'count', n: 2, secs: 120 }),
    /Join the call/
  )
  t.exception(() => a.callTools.endBreakout(roomA), /Join the call first/)
  const bothA = next(
    a,
    'call',
    callWith(roomA, (people) => people.length === 2)
  )
  const bothB = next(
    b,
    'call',
    callWith(roomB, (people) => people.length === 2)
  )
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  await Promise.all([bothA, bothB])
  t.exception(() => a.callTools.endBreakout(roomA), /no break/)
  t.exception(() => a.callTools.breakoutLine(roomA, 'hi'), /no break/)
  t.exception(() => a.callTools.breakoutLine(roomA, ''), /1 to 200 characters/)

  // Two people, two groups: each alone, and nothing goes between them
  const mine = next(a, 'breakout', (id, view) => id === roomA && view && !view.ended)
  const theirs = next(b, 'breakout', (id, view) => id === roomB && view && !view.ended)
  const tiles = next(
    b,
    'call',
    callWith(roomB, (people) => people.every((p) => p.group !== null))
  )
  a.callTools.startBreakout(roomA, { mode: 'count', n: 2, secs: 120 })
  const [, started] = await mine
  const [, heard] = await theirs
  t.is(started.count, 2)
  t.alike(heard.groups, started.groups, 'the same groups on both devices')
  t.not(started.mine, heard.mine, 'each in a group of their own')
  const [, people] = await tiles
  t.ok(
    people.find((p) => p.me).group === heard.mine &&
      people.find((p) => !p.me).group === started.mine,
    'every person in the call carries their group'
  )
  t.is(
    a.transfers.sendAudio(roomA, b4a.from('frame'), { seq: 1, at: 1 }),
    0,
    'no audio to the other group'
  )
  t.exception(
    () => b.callTools.startBreakout(roomB, { mode: 'count', n: 2, secs: 60 }),
    /already on/
  )

  // B moves to A's group: they hear each other again
  const moved = next(
    a,
    'breakout',
    (id, view) => id === roomA && view.groups[started.mine].length === 2
  )
  b.callTools.moveBreakout(roomB, started.mine)
  await moved
  t.ok(a._live.get(roomA).presence.hears(idB.hex), 'A hears B in its group')
  t.ok(b._live.get(roomB).presence.hears(idA.hex), 'and B hears A')

  // A line to every group
  const line = next(b, 'breakout-line', (id) => id === roomB)
  const own = next(a, 'breakout-line', (id) => id === roomA)
  a.callTools.breakoutLine(roomA, '  One minute   left ')
  t.alike((await line)[1], { from: idA.hex, text: 'One minute left' })
  t.alike((await own)[1], { from: idA.hex, text: 'One minute left' }, 'and on its own screen')

  // B ends it for everyone
  const back = next(a, 'breakout', (id, view) => id === roomA && view?.ended)
  b.callTools.endBreakout(roomB)
  await back
  t.ok(a._live.get(roomA).presence.hears(idB.hex))
  t.is(a.calls.getCall(roomA).find((p) => p.me).group, null, 'no groups once it is over')

  // A line after the break is not heard
  let lines = 0
  a.on('breakout-line', () => lines++)
  b._live.get(roomB).presence.messages.sendLine('late')
  await new Promise((resolve) => setTimeout(resolve, 100))
  t.is(lines, 0, 'a line with no break on is dropped')

  // Leaving the call drops this device's copy
  const gone = next(a, 'breakout', (id, view) => id === roomA && view === null)
  await a.calls.leaveCall(roomA)
  await gone
  t.exception(() => a.callTools.moveBreakout(roomA, 0), /Join the call first/)
})

test("should keep a secure room's call free of any breakout", async (t) => {
  const { a, roomA } = await twoPeople(t)
  const live = a._live.get(roomA)
  Object.defineProperty(live.room, 'secure', { get: () => true, configurable: true })
  a.calls.joinCall(roomA)
  t.is(live.breakout, undefined, 'no break to start')
  t.is(live.presence.breakoutSource(), null, 'nothing to say of one')
  t.ok(live.presence.hears('a'.repeat(64)), 'and everyone in the call hears everyone')
  t.exception(
    () => a.callTools.startBreakout(roomA, { mode: 'count', n: 2, secs: 60 }),
    /secure room has no breakouts/
  )
  delete live.room.secure
  await a.calls.leaveCall(roomA)
})

test("should keep a secure room's call free of any round", async (t) => {
  const { a, roomA } = await twoPeople(t)
  const live = a._live.get(roomA)
  Object.defineProperty(live.room, 'secure', { get: () => true, configurable: true })
  a.calls.joinCall(roomA)
  t.is(live.round, undefined, 'no round to start')
  t.exception(() => a.callTools.startRound(roomA, 60), /secure room has no round/)
  delete live.room.secure
  await a.calls.leaveCall(roomA)
})

test('should present a PDF in the call: pages asked for and sent to who asked, the page followed', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const jpeg = Buffer.alloc(300, 9)
  jpeg.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x04, 0x38, 0x07, 0x80])
  const data = jpeg.toString('base64')

  t.exception(
    () => a.callTools.startDeck(roomA, { name: 'a.pdf', pages: 5 }),
    /Join the call first/
  )
  t.exception(() => a.callTools.deckGo(roomA, 2), /Join the call first/)
  const bothA = next(
    a,
    'call',
    callWith(roomA, (people) => people.length === 2)
  )
  const bothB = next(
    b,
    'call',
    callWith(roomB, (people) => people.length === 2)
  )
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  await Promise.all([bothA, bothB])
  t.exception(() => a.callTools.deckGo(roomA, 2), /not presenting/)
  t.exception(() => b.callTools.deckWant(roomB, 2), /Nobody else is presenting/)

  // A presents: B sees it, with A as the presenter
  const seenB = next(b, 'deck', (id, view) => id === roomB && view)
  const seenA = next(a, 'deck', (id, view) => id === roomA && view)
  a.callTools.startDeck(roomA, { name: 'Roadmap.pdf', pages: 5 })
  const [, theirs] = await seenB
  t.alike(
    [theirs.by, theirs.name, theirs.pages, theirs.page, theirs.mine],
    [idA.hex, 'Roadmap.pdf', 5, 1, false]
  )
  t.is((await seenA)[1].mine, true)
  t.exception(
    () => b.callTools.deckGo(roomB, 2),
    /not presenting/,
    'only the presenter turns pages'
  )
  t.exception(() => b.callTools.stopDeck(roomB), /not presenting/)
  t.exception(
    () => a.callTools.deckWant(roomA, 2),
    /Nobody else is presenting/,
    'the presenter asks nobody'
  )

  // B asks for page 3, A hears it and answers it
  const wanted = next(a, 'deck-want', (id, want) => id === roomA && want)
  b.callTools.deckWant(roomB, 3)
  const [, want] = await wanted
  t.alike([want.from, want.deck, want.page], [idB.hex, theirs.deck, 3])
  t.exception(
    () =>
      a.callTools.deckSend(roomA, {
        to: 5,
        deck: theirs.deck,
        page: 3,
        width: 10,
        height: 10,
        data
      }),
    /identity key/
  )
  t.exception(
    () =>
      a.callTools.deckSend(roomA, {
        to: idB.hex,
        deck: 'ab'.repeat(8),
        page: 3,
        width: 10,
        height: 10,
        data
      }),
    /not presenting/
  )
  t.exception(
    () =>
      a.callTools.deckSend(roomA, {
        to: idB.hex,
        deck: theirs.deck,
        page: 3,
        width: 10,
        height: 10,
        data: 'nope'
      }),
    /Not a page/
  )
  t.exception(
    () =>
      b.callTools.deckSend(roomB, {
        to: idA.hex,
        deck: theirs.deck,
        page: 3,
        width: 10,
        height: 10,
        data
      }),
    /not presenting/
  )
  const got = next(b, 'deck-page', (id, page) => id === roomB && page)
  a.callTools.deckSend(roomA, {
    to: idB.hex,
    deck: theirs.deck,
    page: 3,
    width: 1280,
    height: 720,
    data
  })
  const [, page] = await got
  t.alike(
    [page.from, page.deck, page.page, page.width, page.height, page.data],
    [idA.hex, theirs.deck, 3, 1280, 720, data]
  )

  // A turns a page: B follows
  const turned = next(b, 'deck', (id, view) => id === roomB && view && view.page === 4)
  a.callTools.deckGo(roomA, 4)
  await turned

  // B takes over: A's presentation is replaced on both devices
  const replaced = next(a, 'deck', (id, view) => id === roomA && view && view.by === idB.hex)
  b.callTools.startDeck(roomB, { name: 'Mine.pdf', pages: 2 })
  t.is((await replaced)[1].mine, false)
  t.exception(() => a.callTools.deckGo(roomA, 2), /not presenting/)

  // B stops: it ends for everyone
  const ended = next(a, 'deck', (id, view) => id === roomA && view === null)
  b.callTools.stopDeck(roomB)
  await ended

  // A leaves the call: its copy goes
  const gone = next(a, 'deck', (id, view) => id === roomA && view === null)
  await a.calls.leaveCall(roomA)
  await gone
  t.exception(
    () => a.callTools.startDeck(roomA, { name: 'a.pdf', pages: 5 }),
    /Join the call first/
  )
  await b.calls.leaveCall(roomB)
})

test('should not take a page nobody asked of the presenter, nor from anyone else', async (t) => {
  const { a, b, idA, idB, roomA, roomB } = await twoPeople(t)
  const bothA = next(
    a,
    'call',
    callWith(roomA, (people) => people.length === 2)
  )
  const bothB = next(
    b,
    'call',
    callWith(roomB, (people) => people.length === 2)
  )
  a.calls.joinCall(roomA)
  b.calls.joinCall(roomB)
  await Promise.all([bothA, bothB])
  const jpeg = Buffer.alloc(300, 9)
  jpeg.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x04, 0x38, 0x07, 0x80])
  const page = (deck, number) => ({
    deck,
    page: number,
    width: 100,
    height: 100,
    data: jpeg.toString('base64')
  })
  const seen = next(b, 'deck', (id, view) => id === roomB && view)
  a.callTools.startDeck(roomA, { name: 'a.pdf', pages: 3 })
  const [, view] = await seen
  const heard = []
  a.on('deck-want', (id, want) => heard.push(want))
  b.on('deck-page', (id, got) => heard.push(got))
  const presenceA = a._live.get(roomA).presence
  const presenceB = b._live.get(roomB).presence
  // a page for another deck, or past the last one, is not taken; nor a want for them
  presenceA.messages.sendDeckTo(idB.hex, 'page', page('ab'.repeat(8), 1))
  presenceA.messages.sendDeckTo(idB.hex, 'page', page(view.deck, 9))
  presenceB.messages.sendDeckTo(idA.hex, 'want', { deck: 'ab'.repeat(8), page: 1 })
  presenceB.messages.sendDeckTo(idA.hex, 'want', { deck: view.deck, page: 9 })
  // and a page from someone who is not the presenter is not taken (A is, B is not)
  presenceB.messages.sendDeckTo(idA.hex, 'page', page(view.deck, 1))
  await new Promise((resolve) => setTimeout(resolve, 300))
  t.is(heard.length, 0)
  t.is(presenceA.deckSource().by, idA.hex, 'what a newcomer is told')
  await a.calls.leaveCall(roomA)
  await b.calls.leaveCall(roomB)
})

test("should keep a secure room's call free of any presentation", async (t) => {
  const { a, roomA } = await twoPeople(t)
  const live = a._live.get(roomA)
  Object.defineProperty(live.room, 'secure', { get: () => true, configurable: true })
  a.calls.joinCall(roomA)
  t.is(live.deck, undefined, 'no presentation to start')
  t.exception(
    () => a.callTools.startDeck(roomA, { name: 'a.pdf', pages: 2 }),
    /secure room has no presentation/
  )
  delete live.room.secure
  await a.calls.leaveCall(roomA)
})
