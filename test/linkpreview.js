const test = require('brittle')
const b4a = require('b4a')
const lp = require('../workers/lib/linkpreview')
const { network, html, deps } = require('./helpers/linkpreview')

// Link previews: the guards on what the sender's worker may fetch, the limits, the
// parsing, and how a preview a peer wrote is read. The network is a stand-in: `fetch` answers
// from a table of pages, as bare-fetch would with redirect: 'manual'.

// A WebP header the way the view's canvas writes one (as test/trust.js builds them)
function webp({ width = 64, height = 64, size = 64 } = {}) {
  const bytes = new Uint8Array(size)
  const put = (at, text) => {
    for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i)
  }
  const le = (at, value, n) => {
    for (let i = 0; i < n; i++) {
      bytes[at + i] = value & 0xff
      value = Math.floor(value / 256)
    }
  }
  put(0, 'RIFF')
  le(4, size - 8, 4)
  put(8, 'WEBP')
  put(12, 'VP8 ')
  bytes.set([0x9d, 0x01, 0x2a], 23)
  le(26, width, 2)
  le(28, height, 2)
  return b4a.from(bytes.buffer)
}

const IMAGE = b4a.toString(webp(), 'base64')

test('should read IPv4 and IPv6 addresses, and nothing else', (t) => {
  t.alike(lp.ipv4Of('8.8.4.4'), [8, 8, 4, 4])
  t.is(lp.ipv4Of('1.2.3'), null)
  t.is(lp.ipv4Of('1.2.3.256'), null)
  t.is(lp.ipv4Of('1.2.3.x'), null)
  t.is(lp.ipv4Of('1.2.3.0004'), null)
  t.is(lp.ipv4Of(7), null)
  t.alike(lp.ipv6Of('2606:4700::1'), [0x2606, 0x4700, 0, 0, 0, 0, 0, 1])
  t.alike(lp.ipv6Of('::'), [0, 0, 0, 0, 0, 0, 0, 0])
  t.alike(lp.ipv6Of('::ffff:127.0.0.1'), [0, 0, 0, 0, 0, 0xffff, 0x7f00, 1])
  t.alike(lp.ipv6Of('1:2:3:4:5:6:7:8'), [1, 2, 3, 4, 5, 6, 7, 8])
  t.alike(lp.ipv6Of('1:2:3:4:5:6:1.2.3.4'), [1, 2, 3, 4, 5, 6, 0x102, 0x304])
  t.alike(lp.ipv6Of('fe80::'), [0xfe80, 0, 0, 0, 0, 0, 0, 0])
  t.is(lp.ipv6Of('1:2:3:4:5:6:7'), null, 'too few groups')
  t.is(lp.ipv6Of('1::2::3'), null, 'two ::')
  t.is(lp.ipv6Of('1:2:3:4:5:6:7::8'), null, ':: standing for nothing')
  t.is(lp.ipv6Of('fe80::1%en0'), null, 'a zone')
  t.is(lp.ipv6Of('1.2.3.4::'), null, 'an IPv4 part that is not last')
  t.is(lp.ipv6Of('::1.2.3.4:1'), null)
  t.is(lp.ipv6Of('::1.2.3.999'), null)
  t.is(lp.ipv6Of('12345::'), null)
  t.is(lp.ipv6Of('g::'), null)
  t.is(lp.ipv6Of(''), null)
  t.is(lp.ipv6Of(null), null)
})

test('should refuse every address that is not on the internet at large', (t) => {
  const refused = [
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '100.64.0.1',
    '100.127.255.255',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254', // the cloud metadata address
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.8',
    '192.0.2.1',
    '192.88.99.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.0.1',
    '198.51.100.7',
    '203.0.113.9',
    '224.0.0.1',
    '239.255.255.250',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '[::1]',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
    '::ffff:169.254.169.254',
    '::127.0.0.1', // IPv4-compatible, long gone
    '64:ff9b::10.0.0.1',
    '64:ff9b:1::1',
    '100::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fec0::1',
    'ff02::1',
    '2001::1', // Teredo
    '2001:10::1',
    '2001:db8::1',
    '2002:7f00:1::1', // 6to4
    '3fff::1',
    'localhost',
    'example.com',
    '',
    null
  ]
  for (const address of refused) t.absent(lp.isPublicAddress(address), String(address))
  const allowed = [
    '8.8.8.8',
    '1.1.1.1',
    '100.63.255.255',
    '100.128.0.1',
    '172.15.255.255',
    '172.32.0.1',
    '192.0.1.1',
    '192.169.0.1',
    '198.20.0.1',
    '223.255.255.255',
    '2606:4700:4700::1111',
    '[2a00:1450:4001:80b::200e]',
    '::ffff:8.8.8.8',
    '64:ff9b::8.8.8.8',
    '2001:4860:4860::8888'
  ]
  for (const address of allowed) t.ok(lp.isPublicAddress(address), address)
})

test('should take only names on the internet, and public addresses', (t) => {
  t.ok(lp.isAllowedHost('example.com'))
  t.ok(lp.isAllowedHost('EXAMPLE.com.'), 'case and a trailing dot')
  t.ok(lp.isAllowedHost('xn--caf-dma.fr'), 'a name in punycode')
  t.ok(lp.isAllowedHost('8.8.8.8'))
  t.ok(lp.isAllowedHost('[2606:4700::1]'))
  for (const host of [
    'localhost',
    'LOCALHOST',
    'app.localhost',
    'printer.local',
    'nas.lan',
    'router.home',
    'db.internal',
    'box.home.arpa',
    'intranet',
    'router',
    '127.0.0.1',
    '[::1]',
    '[::ffff:192.168.0.1]',
    'bad_name.com',
    '',
    null
  ]) {
    t.absent(lp.isAllowedHost(host), String(host))
  }
})

test('should make previews of http and https links only, with no credentials or other port', (t) => {
  t.is(lp.urlOf('https://example.com/a?b#c').href, 'https://example.com/a?b#c')
  t.is(lp.urlOf('http://example.com').href, 'http://example.com/')
  t.is(lp.urlOf('https://example.com:443/').href, 'https://example.com/', 'its default port')
  for (const link of [
    'ftp://example.com/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
    'https://user:pass@example.com/',
    'https://user@example.com/',
    'https://example.com:8443/',
    'http://example.com:22/',
    'http://127.0.0.1/',
    'http://0x7f.1/', // the URL parser makes it 127.0.0.1
    'http://2130706433/', // and this
    'http://0177.0.0.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://localhost:3000/',
    'http://169.254.169.254/latest/meta-data/',
    'https://printer.local/',
    'not a link',
    '',
    'https://' + 'a'.repeat(2048) + '.com/',
    null
  ]) {
    t.is(lp.urlOf(link), null, String(link).slice(0, 60))
  }
})

test('should resolve a name only to public addresses', async (t) => {
  const lookup = (answers) => (host, opts, cb) => {
    t.is(opts.all, true, 'asks for every address')
    const answer = answers[host]
    if (answer instanceof Error) cb(answer)
    else cb(null, answer)
  }
  const guarded = lp.guardedLookup(
    lookup({
      'example.com': [
        { address: '93.184.215.14', family: 4 },
        { address: '2606:2800:21f:cb07:6820:80da:af6b:8b2c', family: 6 }
      ],
      'rebind.example': [
        { address: '93.184.215.14', family: 4 },
        { address: '127.0.0.1', family: 4 }
      ],
      'mapped.example': [{ address: '::ffff:10.0.0.1', family: 6 }],
      'empty.example': [],
      'odd.example': null,
      'gone.example': new Error('ENOTFOUND')
    })
  )
  const ask = (host, opts) =>
    new Promise((resolve) => {
      const done = (err, address, family) => resolve({ err, address, family })
      if (opts === undefined) guarded(host, done)
      else guarded(host, opts, done)
    })
  const all = await ask('example.com', { all: true, family: 0 })
  t.is(all.err, null)
  t.is(all.address.length, 2, 'every address, as bare-tcp asks')
  const one = await ask('example.com', { family: 0 })
  t.alike([one.address, one.family], ['93.184.215.14', 4], 'or the first, as Node asks')
  const bare = await ask('example.com')
  t.is(bare.address, '93.184.215.14', 'with no options')
  for (const host of ['rebind.example', 'mapped.example', 'empty.example', 'odd.example']) {
    const { err } = await ask(host, { all: true })
    t.is(err?.code, 'LINK_BLOCKED', host + ': one private address is enough to say no')
  }
  t.is((await ask('gone.example', { all: true })).err.message, 'ENOTFOUND')
})

test('should find the first link in a message as it is typed', (t) => {
  t.is(lp.firstLink('look https://example.com/a.'), 'https://example.com/a')
  t.is(lp.firstLink('(see https://example.com/x)'), 'https://example.com/x')
  t.is(lp.firstLink('http://localhost:3000 then https://example.com'), 'https://example.com')
  t.is(lp.firstLink('Https://Example.com/A'), 'Https://Example.com/A')
  t.is(lp.firstLink('no link here'), null)
  t.is(lp.firstLink('ftp://example.com'), null)
  t.is(lp.firstLink(null), null)
})

test('should parse Open Graph, Twitter cards, the title and the description', (t) => {
  const base = new URL('https://example.com/post/1')
  const page = `<!doctype html><html><head>
    <meta charset="utf-8">
    <title>Plain &amp; simple</title>
    <meta name="description" content="The description">
    <meta property="og:title" content="  Open &quot;Graph&quot;   title &#x1F600; ">
    <meta property="og:title" content="a second one is ignored">
    <meta property=og:site_name content='The &lt;Site&gt;'>
    <meta name="twitter:description" content="From Twitter">
    <meta property="og:image" content="/img/cover.png">
    <script>document.write('<meta property="og:description" content="from a script">')</script>
    <style>meta { content: "x" }</style>
    <!-- <meta property="og:description" content="from a comment"> -->
  </head><body><meta property="og:description" content="late, but read"></body></html>`
  t.alike(lp.metaOf(page, base), {
    title: 'Open "Graph" title 😀',
    description: 'late, but read',
    siteName: 'The <Site>',
    image: new URL('https://example.com/img/cover.png')
  })

  const plain = lp.metaOf(
    '<title>\n  Just a\ttitle <b>bold</b>\n</title><meta name="DESCRIPTION" content="Meta">',
    base
  )
  t.alike(plain, { title: 'Just a title bold', description: 'Meta', siteName: '', image: null })

  const twitter = lp.metaOf(
    '<meta name="twitter:title" content="T"><meta name="twitter:image" content="https://cdn.example.com/a.jpg"><meta name="application-name" content="App">',
    base
  )
  t.alike(twitter, {
    title: 'T',
    description: '',
    siteName: 'App',
    image: new URL('https://cdn.example.com/a.jpg')
  })

  const unsafeImages = [
    'http://127.0.0.1/a.png',
    'javascript:alert(1)',
    'https://user@example.com/a.png',
    'http://[::'
  ]
  for (const image of unsafeImages) {
    const meta = lp.metaOf(`<title>x</title><meta property="og:image" content="${image}">`, base)
    t.is(meta.image, null, 'no picture from ' + image)
  }

  const long = lp.metaOf(
    `<title>${'t'.repeat(500)}</title><meta name="description" content="${'d'.repeat(500)}"><meta property="og:site_name" content="${'s'.repeat(500)}">`,
    base
  )
  t.is(Array.from(long.title).length, lp.MAX_TITLE, 'the title cut to size')
  t.ok(long.title.endsWith('…'))
  t.is(Array.from(long.description).length, lp.MAX_DESCRIPTION)
  t.is(Array.from(long.siteName).length, lp.MAX_SITE)

  const unclosed = lp.metaOf(
    '<title>kept</title><script>never closed <meta property="og:title" content="no">',
    base
  )
  t.is(unclosed.title, 'kept', 'an unclosed script hides the rest')
  t.is(lp.metaOf('', base).title, '')
  t.is(
    lp.metaOf(
      '<meta property="og:title" property="x" content="first" content="second" async>',
      base
    ).title,
    'first',
    'a repeated attribute is read once, one with no value is fine'
  )
  t.is(lp.metaOf('<meta property="og:title">', base).title, '', 'a tag with no content')
})

test('should decode HTML entities, and drop what no one should see', (t) => {
  t.is(
    lp.decode('a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39; &apos;f&apos;'),
    `a & b <c> "d" 'e' 'f'`
  )
  t.is(lp.decode('&hellip;&mdash;&ndash;&rsquo;&lsquo;&ldquo;&rdquo;&laquo;&raquo;'), '…—–’‘“”«»')
  t.is(lp.decode('&middot;&bull;&copy;&reg;&trade;&nbsp;'), '·•©®™ ')
  t.is(lp.decode('&#65;&#x42;&#X43;&AMP;'), 'ABC&')
  t.is(lp.decode('&unknown; &amp'), '&unknown; &', 'an unknown name stays, a missing ; is fine')
  t.is(lp.decode('&#0;&#xD800;&#x110000;&#99999999999999999999;'), '', 'no character for these')
  t.is(lp.clean('a‮b\u0000c​d\n\te'), 'a b c d e', 'controls and bidi overrides')
  t.is(lp.clean(undefined), '')
  t.is(lp.cut('short', 10), 'short')
  t.is(lp.cut('😀'.repeat(5), 5), '😀'.repeat(5), 'counted by characters, not halves')
  t.is(lp.cut('😀'.repeat(6), 5), '😀'.repeat(4) + '…')
  t.is(lp.cut('abc def', 5), 'abc…', 'no space before the …')
})

test('should keep a link preview for a while, and none for a link that has none', async (t) => {
  let at = 0
  const net = network({
    'https://example.com/': html('<title>Once</title>'),
    'https://example.com/gone': { status: 404, chunks: [] }
  })
  const preview = lp.createPreviewer(deps(net), { size: 2, ttl: 1000, now: () => at })
  t.is((await preview('https://example.com/')).title, 'Once')
  t.is((await preview('https://example.com/')).title, 'Once')
  t.is(net.calls.length, 1, 'asked once')
  at = 1000
  await preview('https://example.com/')
  t.is(net.calls.length, 2, 'asked again once it is old')
  t.is(await preview('https://example.com/gone'), null, 'no card, and no error')
  t.is(await preview('http://localhost/'), null)
  t.is(net.calls.length, 3)
  await preview('https://example.com/')
  t.is(net.calls.length, 4, 'the oldest went when a third came')
  const defaults = lp.createPreviewer(deps(net))
  t.is((await defaults('https://example.com/')).title, 'Once')
})

test('should read a preview a peer wrote only when it is one a Capy makes', (t) => {
  const text = 'look at https://example.com/a, it is good'
  const good = {
    url: 'https://example.com/a',
    title: 'A page',
    description: 'All about it',
    siteName: 'Example',
    image: IMAGE
  }
  t.alike(lp.previewOf(good, text), good)
  t.alike(lp.previewOf({ url: good.url, title: 'T' }, text), { url: good.url, title: 'T' })
  t.alike(
    lp.previewOf({ url: good.url, title: 'T', description: '', siteName: '', image: null }, text),
    {
      url: good.url,
      title: 'T'
    }
  )
  const bad = [
    null,
    'a string',
    [good],
    { ...good, extra: 1 },
    { ...good, url: 'https://example.com/b' }, // not a link of the message
    { ...good, url: 'http://127.0.0.1/' },
    { ...good, url: 7 },
    { ...good, title: '' },
    { ...good, title: 7 },
    { ...good, title: ' padded' },
    { ...good, title: 'line\nbreak' },
    { ...good, title: 'right‮left' },
    { ...good, title: 'x'.repeat(lp.MAX_TITLE + 1) },
    { ...good, description: 'x'.repeat(lp.MAX_DESCRIPTION + 1) },
    { ...good, siteName: 'x'.repeat(lp.MAX_SITE + 1) },
    { ...good, siteName: 3 },
    { ...good, image: 'not base64!' },
    { ...good, image: 'abc' },
    { ...good, image: 'abc!' },
    {
      ...good,
      image: b4a.toString(b4a.from('a png, not a webp, long enough to be one'), 'base64')
    },
    { ...good, image: b4a.toString(webp({ width: 2000, height: 2000 }), 'base64') },
    { ...good, image: b4a.toString(webp({ size: 40 * 1024 }), 'base64') },
    { ...good, image: 7 }
  ]
  for (const preview of bad) {
    t.is(lp.previewOf(preview, text), null, JSON.stringify(preview)?.slice(0, 80))
  }
  t.is(lp.previewOf(good, null), null, 'a message with no text has no link')
})

test('should show a preview with its host and its picture', (t) => {
  t.alike(lp.previewView({ url: 'https://www.example.com/a', title: 'T' }), {
    url: 'https://www.example.com/a',
    host: 'example.com',
    title: 'T'
  })
  t.alike(
    lp.previewView({
      url: 'https://xn--80ak6aa92e.com/',
      title: 'T',
      description: 'D',
      siteName: 'S',
      image: IMAGE
    }),
    {
      url: 'https://xn--80ak6aa92e.com/',
      host: 'xn--80ak6aa92e.com',
      title: 'T',
      description: 'D',
      siteName: 'S',
      image: 'data:image/webp;base64,' + IMAGE
    },
    'a look-alike name shows as the punycode it is'
  )
})
