const BlobServer = require('hypercore-blob-server')
const crypto = require('hypercore-crypto')

const HOST = '127.0.0.1'

module.exports = class LocalBlobServer extends BlobServer {
  constructor(store, opts = {}) {
    super(store, { ...opts, host: HOST, token: crypto.randomBytes(32), anyPort: true })
  }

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

function hasToken(url, token) {
  const match = /[?&]token=([^&]*)/.exec(typeof url === 'string' ? url : '')
  if (!match || match[1].length !== token.length) return false
  let diff = 0
  for (let i = 0; i < token.length; i++) diff |= match[1].charCodeAt(i) ^ token.charCodeAt(i)
  return diff === 0
}

module.exports.isLocal = isLocal
module.exports.hasToken = hasToken
