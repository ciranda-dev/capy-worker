// Link previews over the real network stack (1.0.9's crash): bare-fetch, bare-http1 and
// bare-stream, against a server on this computer that answers its headers and then trickles the
// body on past the time a preview has. In 1.0.9 the time running out aborted the request's
// signal while our reader held its body; bare-fetch's abort then cancelled that locked body,
// and the rejection ("Stream is locked") was nobody's: the worker aborted. Here no rejection may
// go unhandled, and the preview gives up (the page) or goes without its picture.
//
// The guards refuse 127.0.0.1 and any port but 80, so the links name a public-looking host on
// the default port and the test's agent dials the local server instead: only the connection is
// the test's, every check and limit is the app's. Bare-only (bare-http1, bare-tcp, bare-fetch);
// in Node it is skipped.
const test = require('brittle')

if (typeof Bare === 'undefined') {
  test.skip('link previews over bare-fetch run in Bare', () => {})
} else {
  run()
}

function run() {
  const http = require('bare-http1')
  const tcp = require('bare-tcp')
  const fetch = require('bare-fetch')
  const { AbortController } = require('bare-abort-controller')
  const lp = require('../workers/lib/linkpreview')

  const TIME = 600 // ms a preview has here, in place of LIMITS.timeout's 5 s
  const PIXEL = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  // The pages: one whose body trickles, one whose picture's body trickles, one whose answer
  // never comes, and a quick one
  function serve() {
    const timers = new Set()
    const server = http.createServer((req, res) => {
      res.on('error', () => {})
      req.socket.on('error', () => {})
      const trickle = (first) => {
        res.write(first)
        const timer = setInterval(() => {
          if (!res.destroyed) res.write(' ')
        }, 100)
        timers.add(timer)
        res.on('close', () => clearInterval(timer))
      }
      if (req.url === '/trickle') {
        res.setHeader('content-type', 'text/html')
        trickle('<html><head><title>Slow')
      } else if (req.url === '/with-picture') {
        res.setHeader('content-type', 'text/html')
        res.end('<title>Has a picture</title><meta property="og:image" content="/slow.png">')
      } else if (req.url === '/slow.png') {
        res.setHeader('content-type', 'image/png')
        trickle(PIXEL)
      } else if (req.url === '/silent') {
        // the headers never come
      } else {
        res.setHeader('content-type', 'text/html')
        res.end('<title>Quick</title>')
      }
    })
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        resolve({
          port: server.address().port,
          close() {
            for (const timer of timers) clearInterval(timer)
            return new Promise((resolve) => server.close(resolve))
          }
        })
      })
    })
  }

  // An agent that dials the local server whatever host the link names
  function agentTo(port) {
    class Local extends http.Agent {
      createConnection(opts) {
        return tcp.createConnection({ ...opts, host: '127.0.0.1', port })
      }
    }
    return new Local({ keepAlive: false })
  }

  // Every rejection nobody handled while a test runs (in 1.0.9 one aborted the worker)
  function watchRejections() {
    const seen = []
    const onrejection = (reason) => seen.push(reason)
    Bare.on('unhandledRejection', onrejection)
    return {
      seen,
      async stop() {
        await new Promise((resolve) => setTimeout(resolve, 300)) // late ones too
        Bare.off('unhandledRejection', onrejection)
      }
    }
  }

  async function withServer(t, fn) {
    const server = await serve()
    const timeout = lp.LIMITS.timeout
    lp.LIMITS.timeout = TIME
    const rejections = watchRejections()
    try {
      const agent = agentTo(server.port)
      await fn({ fetch, agents: { 'http:': agent, 'https:': agent }, AbortController })
    } finally {
      lp.LIMITS.timeout = timeout
      await rejections.stop()
      await server.close()
    }
    t.alike(
      rejections.seen.map((err) => err?.message ?? String(err)),
      [],
      'no rejection went unhandled'
    )
  }

  test('a page whose body trickles past the time gives up, and nothing goes unhandled', async (t) => {
    await withServer(t, async (deps) => {
      const started = Date.now()
      await t.exception(lp.fetchPreview('http://slow.example.com/trickle', deps), /Timed out/)
      t.ok(Date.now() - started < TIME + 1000, 'it gave up on time')
    })
  })

  test('a picture whose body trickles past the time is left out of the preview', async (t) => {
    await withServer(t, async (deps) => {
      const preview = await lp.fetchPreview('http://slow.example.com/with-picture', deps)
      t.is(preview.title, 'Has a picture', 'the page keeps its preview')
      t.is(preview.image, null, 'without the picture')
    })
  })

  test('a page whose answer never comes gives up', async (t) => {
    await withServer(t, async (deps) => {
      await t.exception(lp.fetchPreview('http://slow.example.com/silent', deps), /Timed out/)
    })
  })

  test('a quick page still has its preview, and the time running out later stops nothing', async (t) => {
    await withServer(t, async (deps) => {
      const preview = await lp.fetchPreview('http://quick.example.com/', deps)
      t.is(preview.title, 'Quick')
      await new Promise((resolve) => setTimeout(resolve, TIME + 100))
    })
  })

  test("the worker's previewer loads with bare-fetch and its guarded agents", async (t) => {
    const preview = require('../workers/web')
    t.is(typeof preview, 'function')
    t.is(await preview('http://localhost/'), null, 'and refuses this computer')
  })
}
