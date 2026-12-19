const test = require('brittle')
const b4a = require('b4a')
const {
  Deck,
  MAX_PAGES,
  MAX_PAGE_BYTES,
  deckOf,
  wantOf,
  pageOf,
  compare
} = require('../workers/lib/deck')

const key = (n) => String(n).repeat(64).slice(0, 64)
const A = key(1)
const B = key(2)
const C = key(3)
const ID = '00112233445566778899aabbccddeeff'
const DEV = 'ffeeddccbbaa99887766554433221100' // another device of the same person

const state = (extra = {}) => ({
  gen: 1,
  deck: ID,
  by: A,
  name: 'Roadmap.pdf',
  pages: 12,
  page: 1,
  rev: 0,
  ended: false,
  ...extra
})

// A JPEG as far as the worker can tell: its first bytes
const jpeg = (size = 100) => {
  const bytes = b4a.alloc(size, 7)
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x04, 0x38, 0x07, 0x80]) // a frame header: 1920 x 1080
  return bytes
}
const pageMessage = (extra = {}) => ({
  deck: ID,
  page: 3,
  width: 1920,
  height: 1080,
  data: b4a.toString(jpeg(), 'base64'),
  ...extra
})

function make({ me = A, keys = [A, B, C], grace = 20, beat = 10000, now } = {}) {
  const sent = []
  const views = []
  let n = 0
  const deck = new Deck({
    me,
    grace,
    beat,
    now,
    random: () => (++n).toString(16).padStart(16, '0'),
    onSend: (wire) => sent.push(wire),
    onChange: (view) => views.push(view)
  })
  deck.roster(keys)
  return { deck, sent, views }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('should read a state a peer sent, and refuse what is not one', (t) => {
  t.alike(deckOf(state()), state())
  t.is(deckOf(null), null)
  t.is(deckOf('x'), null)
  for (const bad of [
    { gen: -1 },
    { gen: 1.5 },
    { gen: 1e9 },
    { rev: -1 },
    { rev: 'x' },
    { ended: 'no' },
    { deck: 5 },
    { deck: 'short' },
    { deck: 'zz112233445566778899aabbccddeeff' },
    { deck: 'a'.repeat(33) },
    { by: 'a'.repeat(63) },
    { by: 'g'.repeat(64) },
    { by: 7 },
    { name: '' },
    { name: 5 },
    { name: 'x'.repeat(121) },
    { pages: 0 },
    { pages: MAX_PAGES + 1 },
    { pages: 2.5 },
    { page: 0 },
    { page: 13 },
    { page: 'x' },
    { dev: 5 },
    { dev: 'short' },
    { dev: 'zz112233445566778899aabbccddeeff' }
  ]) {
    t.is(deckOf(state(bad)), null, JSON.stringify(bad))
  }
  t.alike(deckOf({ ...state(), extra: 'dropped' }), state(), 'only what it knows is kept')
  t.alike(deckOf(state({ dev: DEV })), state({ dev: DEV }), 'which device presents it, kept')
})

test('should read the page somebody wants', (t) => {
  t.alike(wantOf({ deck: ID, page: 4, extra: 1 }), { deck: ID, page: 4 })
  t.is(wantOf(null), null)
  t.is(wantOf({ deck: 'nope', page: 4 }), null)
  t.is(wantOf({ deck: 5, page: 4 }), null)
  t.is(wantOf({ deck: ID, page: 0 }), null)
  t.is(wantOf({ deck: ID, page: MAX_PAGES + 1 }), null)
  t.is(wantOf({ deck: ID, page: 1.5 }), null)
})

test('should read a page image as bytes, and only a JPEG of a sane size', (t) => {
  const page = pageOf(pageMessage())
  t.is(page.page, 3)
  t.alike(page.data, jpeg(), 'the same bytes')
  t.alike([page.width, page.height], [1920, 1080])
  t.is(pageOf(null), null)
  t.is(pageOf(pageMessage({ deck: 'x' })), null, 'for a deck that is one')
  t.is(pageOf(pageMessage({ width: 0 })), null)
  t.is(pageOf(pageMessage({ width: 9000 })), null)
  t.is(pageOf(pageMessage({ height: 1.5 })), null)
  t.is(pageOf(pageMessage({ height: 9000 })), null)
  t.is(pageOf(pageMessage({ data: 5 })), null)
  t.is(pageOf(pageMessage({ data: '' })), null)
  t.is(pageOf(pageMessage({ data: 'not base64!' })), null)
  t.is(pageOf(pageMessage({ data: 'abc' })), null, 'a length that is not a multiple of 4')
  t.is(pageOf(pageMessage({ data: 'A'.repeat(4 * 1024 * 1024) })), null, 'too long a text')
  const png = b4a.alloc(50, 1)
  png[0] = 0x89
  t.is(pageOf(pageMessage({ data: b4a.toString(png, 'base64') })), null, 'not a JPEG')
  const big = jpeg(MAX_PAGE_BYTES + 3)
  t.is(pageOf(pageMessage({ data: b4a.toString(big, 'base64') })), null, 'too many bytes')
  t.is(pageOf(pageMessage({ data: '====' })), null, 'nothing in it')
})

test('should rank states the same way on every device', (t) => {
  t.ok(compare(state({ gen: 2 }), state()) > 0, 'a later presentation wins')
  t.ok(compare(state(), state({ gen: 2 })) < 0)
  t.ok(compare(state({ deck: '0'.repeat(16) }), state()) > 0, 'two at once: the smaller deck')
  t.ok(compare(state(), state({ deck: '0'.repeat(16) })) < 0)
  t.ok(compare(state({ rev: 3 }), state({ rev: 2 })) > 0, 'a later change')
  t.ok(compare(state({ ended: true }), state()) > 0, 'an end over a page')
  t.ok(compare(state(), state({ ended: true })) < 0)
  t.ok(compare(state({ page: 2 }), state({ page: 3 })) > 0, 'the same rev: content decides')
  t.ok(compare(state({ page: 3 }), state({ page: 2 })) < 0)
  t.is(compare(state(), state()), 0)
})

test('should start presenting on page 1 and tell the others', (t) => {
  const { deck, sent, views } = make()
  t.is(deck.view, null)
  t.is(deck.wire(), null)
  deck.start({ name: '  Roadmap.pdf ', pages: 12 })
  t.alike(deck.view, {
    deck: '0000000000000001',
    by: A,
    name: 'Roadmap.pdf',
    pages: 12,
    page: 1,
    mine: true
  })
  t.is(sent.length, 1, 'said to the call')
  t.is(sent[0].gen, 1)
  t.is(views.length, 1)
  t.exception(() => deck.start({ name: ' ', pages: 3 }), /needs a name/)
  t.exception(() => deck.start({ name: 5, pages: 3 }), /needs a name/)
  t.exception(() => deck.start({ name: 'x', pages: 0 }), /1 to 2000 pages/)
  t.exception(() => deck.start({ name: 'x', pages: MAX_PAGES + 1 }), /1 to 2000 pages/)
  deck.start({ name: 'x'.repeat(200), pages: 2 })
  t.is(deck.view.name.length, 120, 'a long name is cut')
  t.not(deck.view.deck, '0000000000000001', 'with a deck of its own')
  t.is(sent[1].gen, 2, 'a new one replaces the one before it')
  deck.close()
})

test('should turn pages and stop, only as its presenter', (t) => {
  const { deck, sent, views } = make()
  t.exception(() => deck.go(2), /not presenting/)
  t.exception(() => deck.stop(), /not presenting/)
  deck.start({ name: 'a.pdf', pages: 3 })
  deck.go(2)
  t.is(deck.view.page, 2)
  t.is(sent.at(-1).rev, 1)
  const told = sent.length
  deck.go(2)
  t.is(sent.length, told, 'the same page says nothing')
  t.exception(() => deck.go(0), /not in the document/)
  t.exception(() => deck.go(4), /not in the document/)
  t.exception(() => deck.go(1.5), /not in the document/)
  deck.stop()
  t.is(deck.view, null, 'nothing is presented after it')
  t.is(sent.at(-1).ended, true)
  t.is(views.at(-1), null)
  t.exception(() => deck.go(1), /not presenting/, 'and it can not be turned')
  deck.close()
})

test('should follow somebody else’s presentation, only from them and only a better one', (t) => {
  const { deck, sent, views } = make({ me: B })
  deck.receive(state(), A)
  t.alike(deck.view, {
    deck: ID,
    by: A,
    name: 'Roadmap.pdf',
    pages: 12,
    page: 1,
    mine: false
  })
  t.is(sent.length, 0, 'a state that is not ours is never repeated')
  const seen = views.length
  deck.receive(state(), A)
  deck.receive(state({ rev: 0, page: 1 }), A)
  t.is(views.length, seen, 'the same state changes nothing')
  deck.receive(state({ rev: 1, page: 5 }), A)
  t.is(deck.view.page, 5, 'their page is followed')
  deck.receive(state({ rev: 0, page: 2 }), A)
  t.is(deck.view.page, 5, 'an older state is ignored')
  deck.receive(state({ rev: 9, page: 7, by: C }), A)
  t.is(deck.view.page, 5, 'a state that says it is someone else’s is not theirs to send')
  deck.receive(state({ rev: 9, page: 7, by: B }), B)
  t.is(deck.view.page, 5, 'nor one from ourselves')
  deck.receive({ nonsense: true }, A)
  t.is(deck.view.page, 5)
  t.exception(() => deck.go(2), /not presenting/, 'only the presenter turns it')
  t.exception(() => deck.stop(), /not presenting/)
  deck.receive(state({ rev: 2, page: 6, ended: true }), A)
  t.is(deck.view, null, 'it ends for everyone')
  t.is(views.at(-1), null)
  deck.close()
})

test('should let the latest presentation take the place of the one before, on every device', (t) => {
  const a = make({ me: A })
  const b = make({ me: B })
  a.deck.start({ name: 'a.pdf', pages: 4 })
  b.deck.receive(a.sent[0], A)
  t.is(b.deck.view.by, A)
  b.deck.start({ name: 'b.pdf', pages: 6 })
  t.is(b.sent.at(-1).gen, 2)
  a.deck.receive(b.sent.at(-1), B)
  t.is(a.deck.view.by, B, 'the one who started first is replaced')
  t.is(a.deck.view.mine, false, 'so its view says it is no longer presenting')
  t.exception(() => a.deck.go(2), /not presenting/)
  // two at once, the same gen: the smaller deck wins on both
  const c = make({ me: C })
  c.deck.start({ name: 'c.pdf', pages: 3 })
  const d = make({ me: A })
  d.deck.start({ name: 'd.pdf', pages: 3 })
  const [one, two] = [c, d]
  one.deck.receive(d.sent[0], A)
  two.deck.receive(c.sent[0], C)
  t.is(one.deck.view.deck, two.deck.view.deck, 'they end with the same one')
  for (const x of [a, b, c, d]) x.deck.close()
})

test('should close a presentation when its presenter leaves the call, after a grace', async (t) => {
  const { deck, views } = make({ me: B, keys: [A, B], grace: 40 })
  deck.receive(state(), A)
  t.ok(deck.view)
  deck.roster([B])
  t.ok(deck.view, 'not at once: a connection may blink')
  deck.roster([B])
  await sleep(80)
  t.is(deck.view, null, 'then it is gone')
  t.is(views.at(-1), null, 'and the view is told')
  deck.roster([A, B])
  t.ok(deck.view, 'it is back when they are')

  deck.roster([B])
  deck.roster([A, B])
  await sleep(80)
  t.ok(deck.view, 'a presenter who came back in time keeps it')

  // a timer that fires before the deck's clock says the grace is up waits the rest, so the
  // view is still told (the event loop's clock can run a millisecond ahead of Date.now)
  let clock = 0
  const lagging = make({ me: B, keys: [A, B], grace: 20, now: () => clock })
  lagging.deck.receive(state(), A)
  lagging.deck.roster([B])
  clock = 10
  await sleep(40)
  t.ok(lagging.deck.view, 'not before its clock says so')
  t.not(lagging.views.at(-1), null)
  clock = 20
  await sleep(40)
  t.is(lagging.views.at(-1), null, 'and told once it does')
  lagging.deck.close()

  // yours stays, whoever is in the call
  const mine = make({ me: A, keys: [A], grace: 10 })
  mine.deck.start({ name: 'a.pdf', pages: 2 })
  mine.deck.roster([A])
  await sleep(40)
  t.ok(mine.deck.view)
  mine.deck.close()
  deck.close()
})

test('should repeat its state now and then, only while it is the presenter', async (t) => {
  const { deck, sent } = make({ beat: 20 })
  await sleep(60)
  t.is(sent.length, 0, 'nothing to say')
  deck.start({ name: 'a.pdf', pages: 2 })
  const before = sent.length
  await sleep(80)
  t.ok(sent.length > before, 'it says it again')
  deck.stop()
  const stopped = sent.length
  await sleep(60)
  t.is(sent.length, stopped, 'not once it ended')
  deck.close()

  const other = make({ me: B, beat: 20 })
  other.deck.receive(state(), A)
  await sleep(60)
  t.is(other.sent.length, 0, 'and never somebody else’s')
  other.deck.close()
})

test('should say nothing once closed', (t) => {
  const { deck, views } = make()
  deck.start({ name: 'a.pdf', pages: 2 })
  deck.close()
  const told = views.length
  deck.roster([A, B])
  t.is(views.length, told)
  t.is(deck.view, null)
  t.is(deck.wire(), null)
})

test('should show a PDF your other device presents, and never take it for its own', async (t) => {
  // The phone and the computer of one person, A: the computer presents
  const computer = make({ me: A, keys: [A, B] })
  const phone = make({ me: A, keys: [A, B], grace: 40 })
  phone.deck.roster([A, B], { yours: 1 })
  computer.deck.start({ name: 'Roadmap.pdf', pages: 4 })
  const said = computer.sent.at(-1)
  t.ok(said.dev, 'it says which device presents it')
  t.is(computer.deck.view.mine, true)
  phone.deck.receive(said, A)
  t.alike(
    phone.deck.view,
    { deck: said.deck, by: A, name: 'Roadmap.pdf', pages: 4, page: 1, mine: false },
    'the phone follows it as a presentation, not its own'
  )
  t.is(phone.sent.length, 0, 'and never repeats it')
  t.is(phone.deck.wire(), null, 'nor hands it to someone who comes in')
  t.exception(() => phone.deck.go(2), /not presenting/, 'only the computer turns it')
  t.exception(() => phone.deck.stop(), /not presenting/)
  computer.deck.go(3)
  phone.deck.receive(computer.sent.at(-1), A)
  t.is(phone.deck.view.page, 3, 'its pages are followed')

  // the computer's own state coming back to it changes nothing
  const told = computer.views.length
  computer.deck.receive(computer.sent.at(-1), A)
  t.is(computer.views.length, told)
  t.is(computer.deck.view.mine, true)

  // the computer leaves the call: gone after the grace, as anyone's
  phone.deck.roster([A, B], { yours: 0 })
  t.ok(phone.deck.view, 'not at once')
  await sleep(80)
  t.is(phone.deck.view, null, 'then it is gone')
  phone.deck.roster([A, B], { yours: 1 })
  t.ok(phone.deck.view, 'back when it is')
  phone.deck.roster([A, B], { yours: 'x' })
  t.is(phone.deck.yours, 0, 'what is not a count is none')
  computer.deck.close()
  phone.deck.close()
})

test('should drop a state of its own person that doesn’t say which device presents it', (t) => {
  const { deck, views } = make({ me: A })
  deck.roster([A, B], { yours: 1 })
  deck.receive(state(), A)
  t.is(deck.view, null, 'an older app’s, of this person: it can’t say it isn’t ours')
  t.is(views.length, 0)
  deck.start({ name: 'a.pdf', pages: 2 })
  const own = deck.wire()
  deck.receive({ ...own, rev: own.rev + 5, page: 2 }, A)
  t.is(deck.view.page, 1, 'nor one that says it is this device’s own')
  t.is(deck.view.mine, true)
  deck.close()
})

test('should hand only its own presentation to whoever comes in', (t) => {
  const { deck } = make({ me: B })
  deck.receive(state(), A)
  t.ok(deck.view)
  t.is(deck.wire(), null, 'somebody else’s is theirs to repeat')
  deck.start({ name: 'b.pdf', pages: 2 })
  t.is(deck.wire().by, B)
  deck.close()
})
