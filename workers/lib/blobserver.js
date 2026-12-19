const BlobServer = require('hypercore-blob-server')
const crypto = require('hypercore-crypto')

const HOST = '127.0.0.1'

// The docs' hypercore-blob-server, which hands the view this device's files and recordings
// over local HTTP (https://docs.pears.com/p2p/how-to/stream-and-share-media/stream-stored-video-in-a-peer-to-peer-app/),
// and the only HTTP Capy has. It listens on 127.0.0.1 only, every link carries a
// random token (32 bytes, new each run: its README's `token` option), and it answers only
// requests that name 127.0.0.1 and its port as their Host, so a web page that points a DNS
// name of its own at 127.0.0.1 gets nothing, and that come from no web origin (Capy's page
// is a file, whose requests say `null` or nothing). It sends no CORS header, so no page can
// read what it serves. The Host and Origin checks wrap the package's request handler
// (`_onrequest`, read in its source; the docs and README don't cover them).
module.exports = class LocalBlobServer extends BlobServer {
  constructor(store, opts = {}) {
    super(store, { ...opts, host: HOST, token: crypto.randomBytes(32), anyPort: true })
  }

  // Where it listens, for the view's network filter (electron/guard.js)
  get origin() {
    return 'http://' + HOST + ':' + this.port
  }

  _onrequest(req, res) {
    if (!isLocal(req, this.port) || !hasToken(req.url, this.token)) {
      res.statusCode = 403
      res.end()
      return
    }
    return super._onrequest(req, res)
  }
}

function isLocal(req, port) {
  const headers = req.headers || {}
  if (headers.host !== HOST + ':' + port) return false
  const origin = headers.origin
  return origin === undefined || origin === 'null' || origin === 'file://'
}

// The token in the link's query, compared in constant time
function hasToken(url, token) {
  const match = /[?&]token=([^&]*)/.exec(typeof url === 'string' ? url : '')
  if (!match || match[1].length !== token.length) return false
  let diff = 0
  for (let i = 0; i < token.length; i++) diff |= match[1].charCodeAt(i) ^ token.charCodeAt(i)
  return diff === 0
}

module.exports.isLocal = isLocal
module.exports.hasToken = hasToken
