const test = require('brittle')
const b4a = require('b4a')
const Corestore = require('corestore')
const Hyperblobs = require('hyperblobs')
const LocalBlobServer = require('../workers/lib/blobserver')
const { isLocal, hasToken } = LocalBlobServer
const http = typeof Bare !== 'undefined' ? require('bare-http1') : require('http')

const SECRET = 'what only this device should play'

async function serve(t) {
  const store = new Corestore(await t.tmp())
  const blobs = new Hyperblobs(store.get({ name: 'blobs' }))
  await blobs.ready()
  const id = await blobs.put(b4a.from(SECRET))
  const other = store.get({ name: 'not-blobs' })
  await other.ready()
  await other.append(b4a.from('a core no room opened as blobs'))
  // As the account's: only the blobs core a room opened is served
  const server = new LocalBlobServer(store.session(), {
    resolve: (key) => (b4a.equals(key, blobs.core.key) ? { key } : null)
  })
  t.teardown(async () => {
    await server.close()
    await blobs.close()
    await other.close()
    await store.close()
  })
  await server.listen()
  const link = server.getLink(blobs.core.key, { blob: id, type: 'text/plain' })
  return { server, link, id, other }
}

// A GET as another program on this computer would make it, with any headers
function get(link, headers = {}) {
  const url = new URL(link)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        method: 'GET',
        host: '127.0.0.1',
        port: Number(url.port),
        path: url.pathname + url.search,
        headers
      },
      (res) => {
        const chunks = []
        res.on('data', (data) => chunks.push(data))
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: b4a.toString(b4a.concat(chunks))
          })
        })
      }
    )
    req.on('error', reject)
    req.end()
  })
}

test('should serve a blob to the view on 127.0.0.1, with a token and no CORS', async (t) => {
  const { server, link } = await serve(t)
  t.ok(link.startsWith('http://127.0.0.1:' + server.port + '/'), 'a loopback link')
  t.is(server.origin, 'http://127.0.0.1:' + server.port)
  t.is(server.server.address().address, '127.0.0.1', 'listens on loopback only')
  t.ok(/[?&]token=[a-z0-9]{52}(&|$)/.test(link), 'a 32-byte random token in the link')
  const host = '127.0.0.1:' + server.port
  const res = await get(link, { host })
  t.is(res.status, 200)
  t.is(res.body, SECRET)
  t.absent(res.headers['access-control-allow-origin'], 'no page elsewhere may read it')
  t.is(res.headers['content-security-policy'], 'sandbox', 'nothing it serves runs')
  t.is((await get(link, { host, origin: 'null' })).status, 200, "Capy's page (a file)")
  t.is((await get(link, { host, origin: 'file://' })).status, 200)
})

test('should refuse a request without the token, from a web page, or by another name', async (t) => {
  const { server, link, id, other } = await serve(t)
  const host = '127.0.0.1:' + server.port
  const without = link.replace(/[?&]token=[^&]*/, '')
  t.is((await get(without, { host })).status, 403, 'no token')
  const wrong = link.replace(/token=[^&]*/, 'token=' + 'y'.repeat(52))
  t.is((await get(wrong, { host })).status, 403, 'a guessed token')
  t.is((await get(link.replace(/token=[^&]*/, 'token=y'), { host })).status, 403, 'a short one')
  t.is((await get(link, { host: 'evil.example:' + server.port })).status, 403, 'DNS rebinding')
  t.is((await get(link, { host: 'localhost:' + server.port })).status, 403, 'another name')
  t.is((await get(link, { host, origin: 'https://evil.example' })).status, 403, 'a web page')
  t.is((await get(link, { host, origin: 'http://127.0.0.1:8080' })).status, 403)
  // With the token, a core no room opened as blobs still isn't served
  const elsewhere = server.getLink(other.key, { blob: id, type: 'text/plain' })
  t.is((await get(elsewhere, { host })).status, 404, 'only the rooms’ blobs cores')
})

test('should check the Host, the Origin and the token on their own', (t) => {
  t.ok(isLocal({ headers: { host: '127.0.0.1:5' } }, 5))
  t.absent(isLocal({}, 5), 'no headers')
  t.absent(isLocal({ headers: { host: '127.0.0.1:6' } }, 5), 'another port')
  t.absent(isLocal({ headers: { host: '127.0.0.1:5', origin: 'https://a.b' } }, 5))
  t.ok(hasToken('/x?key=a&token=abc', 'abc'))
  t.ok(hasToken('/x?token=abc&key=a', 'abc'))
  t.absent(hasToken('/x?token=abd', 'abc'))
  t.absent(hasToken('/x?key=a', 'abc'))
  t.absent(hasToken(null, 'abc'))
})
