// Link previews: a link typed in the composer gets a card (the page's title, description,
// site name and a small picture) that the SENDER's worker makes and the message carries in its
// sealed box, so the people in the room never fetch anything and the site never sees them.
//
// Everything here is pure: the network comes in (`fetch` is bare-fetch's, `agents` its HTTP and
// HTTPS agents, made with guardedLookup over bare-dns's lookup; workers/web.js wires them), so
// the tests drive every guard. What a preview may reach, checked before each request and again
// on every redirect, and at connect time on the addresses the name resolved to (no window for a
// name that resolves public once and private the next time):
//
// - http or https only, on their default ports, no user name or password in the link;
// - never a private, loopback, link-local, multicast, unique-local, reserved or unspecified
//   address (IPv4 and IPv6, IPv4 in IPv6 included), nor localhost, *.local and the like, nor a
//   name with no dot (it would resolve through the local network's search domain);
// - 3 redirects, 5 s for everything (a request's own signal aborted only while it waits for its
//   answer, a body's reader cancelled while it streams: see deadlineOf), 512 KB of HTML (read
//   as it streams and cut there) and 2 MB of picture at most; only text/html for the page and a
//   raster image/* for the picture;
// - no cookies (bare-fetch has no jar and none is sent) and a User-Agent that names no version
//   or system.
//
// A preview a peer wrote is read with previewOf: a modified app may put anything in its box, so
// a preview that isn't the shape and size this module makes is dropped and the message kept.
const b4a = require('b4a')
const { photoOf } = require('./trust')
const { codeRanges, inCode } = require('./code')

const LIMITS = {
  redirects: 3,
  timeout: 5000, // ms, the page and its picture together
  html: 512 * 1024, // bytes of HTML read, at most
  image: 2 * 1024 * 1024 // bytes of picture, at most
}
const MAX_URL = 2048
const MAX_TITLE = 200
const MAX_DESCRIPTION = 300
const MAX_SITE = 80
const USER_AGENT = 'Mozilla/5.0 (compatible; Capy)'
const HTML_TYPE = /^text\/html\s*(;|$)/i
const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp|avif|bmp)\s*(;|$)/i
const REDIRECT = new Set([301, 302, 303, 307, 308])
// Names that are this computer or its network, whatever they resolve to
const LOCAL_NAMES =
  /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|home\.arpa)$/
// What a person sees of a link's text: no control characters, and no bidi overrides that would
// show it reversed
const UNSHOWN = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g
const HAS_UNSHOWN = new RegExp(UNSHOWN.source)
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"'`]+/gi
const TRAILING = /[.,;:!?)\]}'"»”’]+$/

// Addresses ---------------------------------------------------------------------------------

// [a, b, c, d] for a dotted IPv4 address, or null
function ipv4Of(text) {
  if (typeof text !== 'string') return null
  const parts = text.split('.')
  if (parts.length !== 4) return null
  const bytes = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n > 255) return null
    bytes.push(n)
  }
  return bytes
}

// The eight 16-bit groups of an IPv6 address (an IPv4 tail included), or null. A zone (%en0) is
// refused: only link-local addresses have one
function ipv6Of(text) {
  if (typeof text !== 'string' || text.length === 0 || text.includes('%')) return null
  const halves = text.split('::')
  if (halves.length > 2) return null
  const groupsOf = (half) => (half === '' ? [] : half.split(':'))
  if (halves.length === 1) {
    const words = wordsOf(groupsOf(halves[0]), true)
    return words && words.length === 8 ? words : null
  }
  const head = wordsOf(groupsOf(halves[0]), false)
  const tail = wordsOf(groupsOf(halves[1]), true)
  if (!head || !tail || head.length + tail.length > 7) return null
  return [...head, ...new Array(8 - head.length - tail.length).fill(0), ...tail]
}

// 16-bit words of IPv6 groups; the last group may be an IPv4 address when `last` says these
// end the address
function wordsOf(groups, last) {
  const words = []
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]
    if (group.includes('.')) {
      const v4 = last && i === groups.length - 1 ? ipv4Of(group) : null
      if (!v4) return null
      words.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
    } else if (/^[0-9a-f]{1,4}$/i.test(group)) {
      words.push(parseInt(group, 16))
    } else {
      return null
    }
  }
  return words
}

// Whether an IPv4 address is one on the internet at large: not this network, not a reserved one
function isPublicIPv4([a, b, c]) {
  if (a === 0 || a === 10 || a === 127) return false // this network, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return false // shared address space (CGNAT)
  if (a === 169 && b === 254) return false // link-local
  if (a === 172 && b >= 16 && b <= 31) return false // private
  if (a === 192 && b === 168) return false // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false // IETF, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false // 6to4 relays
  if (a === 198 && (b === 18 || b === 19)) return false // benchmarking
  if (a === 198 && b === 51 && c === 100) return false // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false // TEST-NET-3
  if (a >= 224) return false // multicast, reserved, broadcast
  return true
}

// Whether an IPv6 address is a global unicast one, or holds a public IPv4 address (mapped, or
// NAT64's well-known prefix)
function isPublicIPv6(w) {
  const v4 = () => [w[6] >> 8, w[6] & 0xff, w[7] >> 8, w[7] & 0xff]
  const zero = (from, to) => w.slice(from, to).every((x) => x === 0)
  if (zero(0, 5) && w[5] === 0xffff) return isPublicIPv4(v4()) // ::ffff:a.b.c.d
  if (w[0] === 0x64 && w[1] === 0xff9b && zero(2, 6)) return isPublicIPv4(v4()) // 64:ff9b::/96
  if ((w[0] & 0xe000) !== 0x2000) return false // outside 2000::/3: ::, ::1, fc00::/7, fe80::/10, ff00::/8…
  if (w[0] === 0x2001 && w[1] < 0x200) return false // 2001::/23: Teredo, ORCHID, benchmarking…
  if (w[0] === 0x2001 && w[1] === 0xdb8) return false // documentation
  if (w[0] === 0x2002) return false // 6to4: an IPv4 address of any kind behind it
  if ((w[0] & 0xfff0) === 0x3ff0) return false // 3fff::/20, documentation
  return true
}

// Whether a literal address (IPv4, or IPv6 with or without its brackets) may be reached. Anything
// that isn't an address is refused
function isPublicAddress(address) {
  if (typeof address !== 'string') return false
  const bare = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address
  const v4 = ipv4Of(bare)
  if (v4) return isPublicIPv4(v4)
  const v6 = ipv6Of(bare)
  if (v6) return isPublicIPv6(v6)
  return false
}

function isAddress(host) {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  return ipv4Of(bare) !== null || ipv6Of(bare) !== null
}

// Whether a URL's host may be asked for at all: a public address, or a name with a dot that isn't
// this computer's or its network's. A name's addresses are checked when it is resolved
function isAllowedHost(hostname) {
  if (typeof hostname !== 'string' || hostname.length === 0) return false
  const host = hostname.toLowerCase().replace(/\.$/, '')
  if (isAddress(host)) return isPublicAddress(host)
  if (!host.includes('.') || LOCAL_NAMES.test(host)) return false
  return /^[a-z0-9.-]+$/.test(host) // URL makes names ASCII (punycode); anything else is odd
}

// A link a preview may be made of, as a URL, or null: http or https, its default port, no
// credentials, a host isAllowedHost takes, at most MAX_URL characters
function urlOf(link) {
  if (typeof link !== 'string' || link.length === 0 || link.length > MAX_URL) return null
  let url
  try {
    url = new URL(link)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username || url.password || url.port !== '') return null
  if (!isAllowedHost(url.hostname)) return null
  return url
}

// A lookup for bare-tcp (and Node's net) that refuses a name whose addresses aren't all public:
// the agents connect only through it, so the address checked is the address dialled
function guardedLookup(lookup) {
  return function (host, opts, cb) {
    if (typeof opts === 'function') {
      cb = opts
      opts = {}
    }
    const all = opts?.all === true
    lookup(host, { ...opts, all: true }, (err, addresses) => {
      if (err) return cb(err)
      const list = Array.isArray(addresses) ? addresses : []
      if (list.length === 0 || !list.every((entry) => isPublicAddress(entry?.address))) {
        return cb(blocked(host))
      }
      if (all) cb(null, list)
      else cb(null, list[0].address, list[0].family)
    })
  }
}

function blocked(host) {
  const err = new Error(`${host} isn't on the public internet`)
  err.code = 'LINK_BLOCKED'
  return err
}

// Fetching ----------------------------------------------------------------------------------

// The first link in a message's text, as it is typed (a sentence's last dot or bracket isn't
// part of it), or null. A link in code is code, not a link
function firstLink(text) {
  if (typeof text !== 'string') return null
  for (const link of linksIn(text)) {
    if (urlOf(link)) return link
  }
  return null
}

// One GET, its redirects followed by hand (each new place checked as the first was): the
// response and the URL it came from. kind: 'html' or 'image'. Each request has a signal of its
// own, aborted only while it waits for its answer (see deadlineOf)
async function get(url, kind, { fetch, agents, AbortController, deadline }) {
  let place = url
  for (let hop = 0; hop <= LIMITS.redirects; hop++) {
    if (!urlOf(place.href)) throw blocked(place.hostname)
    deadline.check()
    const controller = new AbortController()
    const stop = deadline.watch(() => controller.abort(timedOut()))
    let res
    try {
      res = await fetch(place.href, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        signal: controller.signal,
        agent: agents[place.protocol],
        headers: {
          'user-agent': USER_AGENT,
          accept: kind === 'html' ? 'text/html' : 'image/*'
        }
      })
    } finally {
      stop() // the answer is in: from here this signal is never aborted
    }
    const location = res.headers.get('location')
    if (REDIRECT.has(res.status) && location) {
      await drop(res)
      place = new URL(location, place)
      continue
    }
    if (res.status < 200 || res.status > 299) {
      await drop(res)
      throw new Error(`The page answered ${res.status}`)
    }
    const type = res.headers.get('content-type') || ''
    if (!(kind === 'html' ? HTML_TYPE : IMAGE_TYPE).test(type)) {
      await drop(res)
      throw new Error(`Not ${kind === 'html' ? 'a page' : 'a picture'}: ${type || 'no type'}`)
    }
    return { res, url: place, type: type.split(';')[0].trim().toLowerCase() }
  }
  throw new Error('Too many redirects')
}

async function drop(res) {
  try {
    await res.body?.cancel()
  } catch {}
}

// At most `max` bytes of a body, read as it streams. truncate: stop there and keep what came
// (HTML: what a preview needs is at the top); otherwise a body that goes past it is refused.
// When the time runs out while it reads, its reader is cancelled (never the request's signal),
// and a body cut short so is none. The reader always lets go of the body once it is done
async function readCapped(res, max, { truncate = false, deadline }) {
  const declared = Number(res.headers.get('content-length'))
  if (!truncate && Number.isFinite(declared) && declared > max) {
    await drop(res)
    throw new Error('Too big')
  }
  if (!res.body) return b4a.alloc(0)
  deadline.check()
  const reader = res.body.getReader()
  const stop = deadline.watch(() => cancel(reader, timedOut()))
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      chunks.push(value)
      size += value.byteLength
      if (size > max && !truncate) throw new Error('Too big')
      if (truncate && size >= max) break
    }
  } finally {
    stop()
    await cancel(reader) // what is left isn't read (nothing, when it ended)
    release(reader)
  }
  deadline.check()
  const body = b4a.concat(chunks)
  return size > max ? body.subarray(0, max) : body
}

async function cancel(reader, reason) {
  try {
    await reader.cancel(reason)
  } catch {}
}

// The body unlocked again: a cancel that comes after this one finds it closed, not locked
function release(reader) {
  try {
    reader.releaseLock()
  } catch {}
}

function timedOut() {
  return new Error('Timed out')
}

// The time a preview has, the page and its picture together (LIMITS.timeout). What is in flight
// when it runs out is stopped its own way: a request still waiting for its answer by aborting
// that request's signal, a body being read by cancelling its reader. A signal is never aborted
// once its response is in: bare-fetch's abort cancels the response's body then, and that cancel
// rejects ("Stream is locked") while a reader holds the body, where no catch of ours reaches it
// (a slow page's preview took the whole worker down with it).
// watch(fn): fn runs if the time runs out before the function it returns is called
function deadlineOf({ setTimeout: arm = setTimeout, clearTimeout: disarm = clearTimeout }) {
  let expired = false
  let stop = null
  const timer = arm(() => {
    expired = true
    const fn = stop
    stop = null
    try {
      if (fn) fn()
    } catch {} // a timer's error would be the worker's
  }, LIMITS.timeout)
  return {
    check() {
      if (expired) throw timedOut()
    },
    watch(fn) {
      stop = fn
      return () => {
        if (stop === fn) stop = null
      }
    },
    close() {
      stop = null
      disarm(timer)
    }
  }
}

// The preview of a link: { url (as typed), title, description, siteName, image: { type, data }
// or null }, or it throws (no page, not one, no title, a guard said no, the time ran out).
// deps: { fetch, agents: { 'http:', 'https:' }, AbortController, setTimeout, clearTimeout }
async function fetchPreview(link, deps) {
  const url = urlOf(link)
  if (!url) throw new Error('Not a link a preview can be made of')
  const deadline = deadlineOf(deps)
  const opts = {
    fetch: deps.fetch,
    agents: deps.agents,
    AbortController: deps.AbortController,
    deadline
  }
  try {
    const page = await get(url, 'html', opts)
    const html = await readCapped(page.res, LIMITS.html, { truncate: true, deadline })
    const meta = metaOf(textOf(html, page.res.headers.get('content-type')), page.url)
    if (!meta.title) throw new Error('The page has no title')
    let image = null
    if (meta.image) {
      try {
        const picture = await get(meta.image, 'image', opts)
        // cut short by the time running out, it throws: half a picture is none
        const data = await readCapped(picture.res, LIMITS.image, { deadline })
        if (data.byteLength > 0) image = { type: picture.type, data }
      } catch {} // a preview without its picture
    }
    return {
      url: link,
      title: meta.title,
      description: meta.description,
      siteName: meta.siteName,
      image
    }
  } finally {
    deadline.close()
  }
}

// One preview per link for a while, so typing on after a link doesn't fetch it again: a
// function (link) => preview or null. At most `size` links, each for `ttl` ms
function createPreviewer(deps, { size = 32, ttl = 10 * 60 * 1000, now = Date.now } = {}) {
  const cache = new Map()
  return function preview(link) {
    const hit = cache.get(link)
    if (hit && now() - hit.at < ttl) return hit.promise
    const promise = fetchPreview(link, deps).catch(() => null)
    cache.delete(link)
    cache.set(link, { at: now(), promise })
    if (cache.size > size) cache.delete(cache.keys().next().value)
    return promise
  }
}

// Parsing -----------------------------------------------------------------------------------

// The HTML's text: UTF-8, unless its type says Latin-1 (or windows-1252, which is near enough)
function textOf(bytes, type) {
  const latin = /charset\s*=\s*"?(iso-8859-1|latin1|windows-1252|us-ascii)/i.test(type)
  return b4a.toString(bytes, latin ? 'latin1' : 'utf8')
}

// What a page says of itself: { title, description, siteName, image (a URL or null) }. Its
// scripts, styles, comments and templates are dropped first (some sites put their tags in the
// body, so all of what was read is looked at); Open Graph first, then Twitter's cards, then <title> and the meta description
function metaOf(html, base) {
  const doc = String(html)
    .replace(/<!--[\s\S]*?(-->|$)/g, ' ')
    .replace(/<(script|style|template|noscript|svg)\b[\s\S]*?(<\/\1\s*>|$)/gi, ' ')
  const tags = new Map()
  for (const match of doc.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs = attributesOf(match[1])
    const name = (attrs.property || attrs.name || '').toLowerCase()
    if (name && attrs.content !== undefined && !tags.has(name)) tags.set(name, attrs.content)
  }
  const title = doc.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)
  const pick = (...names) => {
    for (const name of names) {
      const value = clean(tags.get(name))
      if (value) return value
    }
    return ''
  }
  const image = pick(
    'og:image',
    'og:image:url',
    'og:image:secure_url',
    'twitter:image',
    'twitter:image:src'
  )
  return {
    title: cut(pick('og:title', 'twitter:title') || clean(title?.[1]), MAX_TITLE),
    description: cut(pick('og:description', 'twitter:description', 'description'), MAX_DESCRIPTION),
    siteName: cut(pick('og:site_name', 'application-name'), MAX_SITE),
    image: imageUrlOf(image, base)
  }
}

// A tag's attributes, names lowercased, values as written
function attributesOf(text) {
  const attrs = {}
  for (const match of text.matchAll(
    /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  )) {
    const name = match[1].toLowerCase()
    if (name in attrs) continue
    attrs[name] = match[2] ?? match[3] ?? match[4] ?? '' // clean decodes it
  }
  return attrs
}

function imageUrlOf(link, base) {
  if (!link) return null
  try {
    const url = new URL(link, base)
    return urlOf(url.href) ? url : null
  } catch {
    return null
  }
}

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  middot: '·',
  bull: '•',
  copy: '©',
  reg: '®',
  trade: '™'
}

// HTML's character references: the named ones above, and any number that is a character
function decode(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);?/gi, (whole, ref) => {
    if (ref[0] === '#') {
      const code =
        ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : Number(ref.slice(1))
      if (!Number.isSafeInteger(code) || code <= 0 || code > 0x10ffff) return ''
      if (code >= 0xd800 && code <= 0xdfff) return ''
      return String.fromCodePoint(code)
    }
    const named = ENTITIES[ref.toLowerCase()]
    return named === undefined ? whole : named
  })
}

// Text as a card shows it: decoded, any tags left out, on one line, nothing unshown
function clean(text) {
  if (typeof text !== 'string') return ''
  return decode(text.replace(/<[^>]*>/g, ' '))
    .replace(UNSHOWN, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// At most `max` characters, whole ones (a pair of surrogates stays together), with … when cut
function cut(text, max) {
  if (text.length <= max) return text
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return (
    chars
      .slice(0, max - 1)
      .join('')
      .trimEnd() + '…'
  )
}

// Previews in messages ----------------------------------------------------------------------

// A preview as a message carries it, checked: { url, title, description?, siteName?, image? }
// with url one of the links in `text` (as firstLink reads them, so the card is of a link the
// message shows), the texts as clean and cut makes them, and image base64 of a small WebP that
// trust.photoOf takes. Null for anything else: the message is kept, without its card
function previewOf(preview, text) {
  if (preview === null || typeof preview !== 'object' || Array.isArray(preview)) return null
  const { url, title, description = '', siteName = '', image = null } = preview
  for (const key of Object.keys(preview)) {
    if (!['url', 'title', 'description', 'siteName', 'image'].includes(key)) return null
  }
  if (!urlOf(url) || typeof text !== 'string' || !linksIn(text).includes(url)) return null
  if (!isShown(title, MAX_TITLE) || title.length === 0) return null
  if (!isShown(description, MAX_DESCRIPTION) || !isShown(siteName, MAX_SITE)) return null
  if (image !== null && !imageOf(image)) return null
  const out = { url, title }
  if (description) out.description = description
  if (siteName) out.siteName = siteName
  if (image !== null) out.image = image
  return out
}

// Every link in a text a preview could be of: none in code
function linksIn(text) {
  const code = codeRanges(text)
  return [...text.matchAll(URL_IN_TEXT)]
    .filter((match) => !inCode(code, match.index, match.index + match[0].length))
    .map((match) => match[0].replace(TRAILING, ''))
}

// Text as clean leaves it: no control characters or bidi overrides, no space at either end
function isShown(text, max) {
  return (
    typeof text === 'string' &&
    Array.from(text).length <= max &&
    !HAS_UNSHOWN.test(text) &&
    text.trim() === text
  )
}

// The WebP of a base64 image photoOf takes, or null
function imageOf(base64) {
  if (typeof base64 !== 'string' || base64.length % 4 !== 0) return null
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return null
  const bytes = b4a.from(base64, 'base64')
  return photoOf(bytes) ? bytes : null
}

// What the view shows of a checked preview: its host (as the link names it, punycode and all,
// so a look-alike name shows as what it is) and its picture as a data: URL
function previewView(preview) {
  const view = {
    url: preview.url,
    host: new URL(preview.url).hostname.replace(/^www\./, ''),
    title: preview.title
  }
  if (preview.description) view.description = preview.description
  if (preview.siteName) view.siteName = preview.siteName
  if (preview.image) view.image = 'data:image/webp;base64,' + preview.image
  return view
}

module.exports = {
  URL_IN_TEXT,
  TRAILING,
  LIMITS,
  MAX_TITLE,
  MAX_DESCRIPTION,
  MAX_SITE,
  USER_AGENT,
  ipv4Of,
  ipv6Of,
  isPublicAddress,
  isAllowedHost,
  urlOf,
  guardedLookup,
  firstLink,
  fetchPreview,
  createPreviewer,
  metaOf,
  decode,
  clean,
  cut,
  previewOf,
  previewView,
  imageOf
}
