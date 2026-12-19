// Link previews' network: bare-fetch, as the Pear docs use it
// (https://docs.pears.com/bare/reference/bare/modules/bare-fetch/), over HTTP and HTTPS agents
// of their own whose connections resolve names only through lib/linkpreview.js's guard, so a
// name that resolves to this computer or its network is refused at the moment it is dialled.
// The agents keep no connection alive and nothing here keeps cookies. Bare-only (bare-http1,
// bare-https and bare-dns are Bare's), so it lives outside workers/lib and main.js hands it to
// the session; the checks, the parsing and the limits are lib/linkpreview.js's, tested in Node.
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
