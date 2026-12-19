const test = require('brittle')
const b4a = require('b4a')
const lp = require('../workers/lib/linkpreview')
const { network, Controller, html, deps } = require('./helpers/linkpreview')

test('should fetch a page as its preview, with its picture', async (t) => {
  const net = network({
    'https://example.com/post': html(
      '<title>Post</title><meta property="og:description" content="About it"><meta property="og:site_name" content="Example"><meta property="og:image" content="https://cdn.example.com/a.png">'
    ),
    'https://cdn.example.com/a.png': {
      headers: { 'content-type': 'image/png', 'content-length': '6' },
      chunks: ['abc', 'def']
    }
  })
  const preview = await lp.fetchPreview('https://example.com/post', deps(net))
  t.is(preview.url, 'https://example.com/post', 'the link as typed')
  t.is(preview.title, 'Post')
  t.is(preview.description, 'About it')
  t.is(preview.siteName, 'Example')
  t.is(preview.image.type, 'image/png')
  t.is(b4a.toString(preview.image.data), 'abcdef')
  const [page, picture] = net.calls
  t.is(page.opts.redirect, 'manual', 'redirects are followed by hand')
  t.is(page.opts.credentials, 'omit')
  t.is(page.opts.agent, 'https-agent', 'through the guarded agent')
  t.is(page.opts.headers['user-agent'], lp.USER_AGENT)
  t.absent(
    /Capy\/|Mac|Windows|Linux|Bare/.test(lp.USER_AGENT),
    'one that names no version or system'
  )
  t.absent('cookie' in page.opts.headers, 'no cookies')
  t.is(page.opts.headers.accept, 'text/html')
  t.is(picture.opts.headers.accept, 'image/*')
})

test('should follow up to three redirects, checking each place again', async (t) => {
  const hop = (location, status = 302) => ({ status, headers: { location }, chunks: ['x'] })
  const net = network({
    'http://example.com/a': hop('https://example.com/b', 301),
    'https://example.com/b': hop('/c', 307),
    'https://example.com/c': hop('https://www.example.com/d', 308),
    'https://www.example.com/d': html('<title>Here</title>')
  })
  const preview = await lp.fetchPreview('http://example.com/a', deps(net))
  t.is(preview.title, 'Here')
  t.is(preview.url, 'http://example.com/a')
  t.alike(
    net.calls.map((call) => call.opts.agent),
    ['http-agent', 'https-agent', 'https-agent', 'https-agent'],
    'each hop through the agent of its scheme'
  )
  t.ok(
    net.responses.slice(0, 3).every((res) => res.state.cancelled),
    'each redirect dropped'
  )

  const four = network({
    'https://example.com/1': hop('/2'),
    'https://example.com/2': hop('/3'),
    'https://example.com/3': hop('/4'),
    'https://example.com/4': hop('/5'),
    'https://example.com/5': html('<title>too far</title>')
  })
  await t.exception(lp.fetchPreview('https://example.com/1', deps(four)), /Too many redirects/)
  t.is(four.calls.length, 4, 'the fourth redirect is not followed')

  for (const location of [
    'http://127.0.0.1/admin',
    'http://localhost/',
    'http://[::1]:80/',
    'http://169.254.169.254/latest/meta-data/',
    'file:///etc/passwd',
    'https://example.com:8443/'
  ]) {
    const net = network({ 'https://example.com/go': hop(location) })
    await t.exception(
      lp.fetchPreview('https://example.com/go', deps(net)),
      /isn't on the public internet/
    )
    t.is(net.calls.length, 1, 'never asked: ' + location)
  }

  const noLocation = network({ 'https://example.com/x': { status: 302, chunks: [] } })
  await t.exception(lp.fetchPreview('https://example.com/x', deps(noLocation)), /answered 302/)
})

test('should read a page in Latin-1 when it says so', async (t) => {
  const net = network({
    'https://example.com/': {
      headers: { 'content-type': 'text/html; charset=ISO-8859-1' },
      chunks: [b4a.from('<title>Caf\xe9</title>', 'latin1')]
    }
  })
  t.is((await lp.fetchPreview('https://example.com/', deps(net))).title, 'Café')
})

test('should drop a redirect with no body, or one that fails to close', async (t) => {
  const net = network({
    'https://example.com/a': { status: 301, headers: { location: '/b' }, chunks: null },
    'https://example.com/b': {
      headers: { 'content-type': 'application/pdf' },
      chunks: ['%PDF'],
      fail: { after: -1, cancel: true }
    }
  })
  await t.exception(lp.fetchPreview('https://example.com/a', deps(net)), /Not a page/)
})

test('should refuse what is not a page, and a picture that is not one', async (t) => {
  for (const type of ['application/json', 'image/png', 'text/plain', 'text/htmlx', '']) {
    const net = network({ 'https://example.com/': html('<title>x</title>', type) })
    await t.exception(lp.fetchPreview('https://example.com/', deps(net)), /Not a page/, type)
    t.ok(net.responses[0].state.cancelled, 'its body is not read')
  }
  const missing = network({ 'https://example.com/': { status: 404, chunks: ['gone'] } })
  await t.exception(lp.fetchPreview('https://example.com/', deps(missing)), /answered 404/)
  const untitled = network({ 'https://example.com/': html('<p>no title</p>') })
  await t.exception(lp.fetchPreview('https://example.com/', deps(untitled)), /no title/)
  await t.exception(lp.fetchPreview('http://127.0.0.1/', deps(missing)), /Not a link/)
  t.is(missing.calls.length, 1, 'a refused link is never asked for')

  const page = '<title>T</title><meta property="og:image" content="https://example.com/i">'
  for (const picture of [
    { headers: { 'content-type': 'image/svg+xml' }, chunks: ['<svg/>'] },
    { headers: { 'content-type': 'text/html' }, chunks: ['x'] },
    { headers: { 'content-type': 'image/png' }, chunks: [] },
    { headers: { 'content-type': 'image/png' }, chunks: null },
    { status: 500, headers: { 'content-type': 'image/png' }, chunks: ['x'] },
    new Error('connection reset')
  ]) {
    const net = network({ 'https://example.com/': html(page), 'https://example.com/i': picture })
    const preview = await lp.fetchPreview('https://example.com/', deps(net))
    t.is(preview.title, 'T', 'the page still has its preview')
    t.is(preview.image, null, 'without a picture')
  }
})

test('should read at most 512 KB of HTML, and refuse a picture over 2 MB', async (t) => {
  const kb = 'x'.repeat(1024)
  const chunks = ['<title>Big</title>', ...Array.from({ length: 1024 }, () => kb)]
  const net = network({
    'https://example.com/': { headers: { 'content-type': 'text/html' }, chunks }
  })
  const preview = await lp.fetchPreview('https://example.com/', deps(net))
  t.is(preview.title, 'Big')
  const res = net.responses[0]
  t.ok(res.state.read * 1024 <= lp.LIMITS.html + 2048, 'stopped reading at the limit')
  t.ok(res.state.cancelled, 'and dropped the rest')

  const late = network({
    'https://example.com/': {
      headers: { 'content-type': 'text/html' },
      chunks: [...chunks.slice(1, 600), '<title>Too late</title>']
    }
  })
  await t.exception(
    lp.fetchPreview('https://example.com/', deps(late)),
    /no title/,
    'what is past the limit is never read'
  )

  const page = '<title>T</title><meta property="og:image" content="https://example.com/i">'
  const said = network({
    'https://example.com/': html(page),
    'https://example.com/i': {
      headers: { 'content-type': 'image/jpeg', 'content-length': String(lp.LIMITS.image + 1) },
      chunks: ['x']
    }
  })
  t.is(
    (await lp.fetchPreview('https://example.com/', deps(said))).image,
    null,
    'too big, as it says'
  )
  t.ok(said.responses[1].state.cancelled)

  const mb = 'y'.repeat(1024 * 1024)
  const streamed = network({
    'https://example.com/': html(page),
    'https://example.com/i': { headers: { 'content-type': 'image/webp' }, chunks: [mb, mb, 'z'] }
  })
  t.is(
    (await lp.fetchPreview('https://example.com/', deps(streamed))).image,
    null,
    'too big, as it came'
  )
  t.ok(streamed.responses[1].state.cancelled)

  const exact = network({
    'https://example.com/': html(page),
    'https://example.com/i': { headers: { 'content-type': 'image/gif' }, chunks: [mb, mb] }
  })
  const whole = await lp.fetchPreview('https://example.com/', deps(exact))
  t.is(whole.image.data.byteLength, lp.LIMITS.image, 'exactly 2 MB is fine')

  const broken = network({
    'https://example.com/': {
      headers: { 'content-type': 'text/html' },
      chunks: ['<title>a'],
      fail: { after: 1, message: 'reset', cancel: true }
    }
  })
  await t.exception(
    lp.fetchPreview('https://example.com/', deps(broken)),
    /reset/,
    'a body that breaks'
  )
})

test('should give up after 5 seconds in all', async (t) => {
  let timer = null
  const clock = {
    setTimeout: (fn, ms) => {
      t.is(ms, lp.LIMITS.timeout)
      timer = fn
      return 'timer'
    },
    clearTimeout: (id) => t.is(id, 'timer', 'the timer goes when it is done')
  }
  const slow = network({ 'https://example.com/': { wait: true } })
  const asked = lp.fetchPreview('https://example.com/', deps(slow, clock))
  await new Promise((resolve) => setImmediate(resolve))
  timer()
  await t.exception(asked, /Timed out/)

  // the picture runs out of time: the page keeps its preview, without it
  const page = '<title>T</title><meta property="og:image" content="https://example.com/i">'
  const net = network({
    'https://example.com/': html(page),
    'https://example.com/i': (opts) => {
      timer()
      return { headers: { 'content-type': 'image/png' }, chunks: ['half'] }
    }
  })
  const preview = await lp.fetchPreview('https://example.com/', deps(net, clock))
  t.is(preview.image, null, 'half a picture is none')

  // the page itself, cut short while it streams
  const cut = network({
    'https://example.com/': () => {
      setImmediate(() => timer())
      return { headers: { 'content-type': 'text/html' }, chunks: ['<title>x</title>'], hang: false }
    }
  })
  const cutClock = { ...clock, setTimeout: (fn) => ((timer = fn), 'timer') }
  const read = lp.fetchPreview('https://example.com/', deps(cut, cutClock))
  timer()
  await t.exception(read, /Timed out/)

  // with the runtime's own timers
  const quick = network({ 'https://example.com/': html('<title>Quick</title>') })
  t.is((await lp.fetchPreview('https://example.com/', deps(quick))).title, 'Quick')
})

test('should stop a slow body by its reader, never by aborting its request (1.0.9)', async (t) => {
  let timer = null
  const clock = { setTimeout: (fn) => ((timer = fn), 'timer'), clearTimeout: () => {} }
  const until = async (fn) => {
    while (!fn()) await new Promise((resolve) => setImmediate(resolve))
  }

  // The page's headers came, then its body trickles on past the time
  const slow = network({
    'https://example.com/': {
      headers: { 'content-type': 'text/html' },
      chunks: ['<title>x'],
      hang: true
    }
  })
  const asked = lp.fetchPreview('https://example.com/', deps(slow, clock))
  await until(() => slow.responses.length === 1)
  await new Promise((resolve) => setImmediate(resolve)) // its read is waiting
  t.execution(() => timer(), 'the timer never throws')
  await t.exception(asked, /Timed out/)
  const res = slow.responses[0]
  t.ok(res.state.cancelled, 'the reader is cancelled')
  t.is(res.state.lockedCancels, 0, 'nothing cancels the body while a reader holds it')
  t.absent(slow.calls[0].opts.signal.aborted, 'a request that answered is never aborted')
  t.is(res.state.released, 1, 'and the reader lets go of the body')

  // The page came whole, its picture's body trickles: the preview goes without it
  const page = '<title>T</title><meta property="og:image" content="https://example.com/i">'
  const picture = network({
    'https://example.com/': html(page),
    'https://example.com/i': {
      headers: { 'content-type': 'image/png' },
      chunks: ['half'],
      hang: true
    }
  })
  const withPicture = lp.fetchPreview('https://example.com/', deps(picture, clock))
  await until(() => picture.responses.length === 2)
  await new Promise((resolve) => setImmediate(resolve))
  timer()
  const preview = await withPicture
  t.is(preview.title, 'T', 'the page keeps its preview')
  t.is(preview.image, null, 'without the picture')
  t.ok(picture.responses[1].state.cancelled, "the picture's reader is cancelled")
  t.ok(
    picture.responses.every((r) => r.state.lockedCancels === 0 && r.state.released === 1),
    'neither body is cancelled while locked, and both are let go'
  )
  const [a, b] = picture.calls.map((call) => call.opts.signal)
  t.not(a, b, 'the page and its picture have a signal each')
  t.absent(a.aborted || b.aborted, 'and neither is aborted once its answer is in')
  t.execution(() => timer(), 'a timer that fires once it is all over finds nothing to stop')

  // An abort that throws stays in the timer: the request still waiting gives up all the same
  class Throwing extends Controller {
    abort(reason) {
      super.abort(reason)
      throw new Error('a listener threw')
    }
  }
  const waiting = network({ 'https://example.com/': { wait: true } })
  const given = lp.fetchPreview(
    'https://example.com/',
    deps(waiting, { ...clock, AbortController: Throwing })
  )
  await new Promise((resolve) => setImmediate(resolve))
  t.execution(() => timer(), 'the error goes no further than the timer')
  await t.exception(given, /Timed out/)

  // The time ran out between a redirect and the next place: the next one is never asked for
  const hop = network({
    'https://example.com/a': () => {
      timer()
      return { status: 302, headers: { location: '/b' }, chunks: ['x'] }
    },
    'https://example.com/b': html('<title>late</title>')
  })
  await t.exception(lp.fetchPreview('https://example.com/a', deps(hop, clock)), /Timed out/)
  t.is(hop.calls.length, 1, 'the redirect is not followed')

  // ...or between the answer and its body: the body is never read
  const late = network({
    'https://example.com/': () => {
      timer()
      return html('<title>late</title>')
    }
  })
  await t.exception(lp.fetchPreview('https://example.com/', deps(late, clock)), /Timed out/)
  t.is(late.responses[0].state.read, 0, 'nothing of it read')

  // A reader that fails to let go is no error of the preview's
  const sticky = network({
    'https://example.com/': { ...html('<title>Fine</title>'), fail: { after: -1, release: true } }
  })
  t.is((await lp.fetchPreview('https://example.com/', deps(sticky, clock))).title, 'Fine')
})
