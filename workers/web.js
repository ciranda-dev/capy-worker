const fetch = require('bare-fetch')
const http = require('bare-http1')
const https = require('bare-https')
const dns = require('bare-dns')
const { AbortController } = require('bare-abort-controller')
const { createPreviewer, guardedLookup } = require('./lib/linkpreview')

const lookup = guardedLookup(dns.lookup)
const agents = {
  'http:': new http.Agent({ lookup, keepAlive: false }),
  'https:': new https.Agent({ lookup, keepAlive: false })
}

module.exports = createPreviewer({ fetch, agents, AbortController })
