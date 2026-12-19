const wordlist = require('./wordlist.json')

// What a report may never carry, taken out of any text before it leaves this device:
// the 24 words, keys, invites, links (a blob-server link holds its token), paths and file
// names, e-mail and IP addresses, and the names this device knows (yours, the rooms', the
// people's), and anything that could be the PIN lock's: six digits standing alone, and
// its record's salt, hash and sealed blob. Typed text (what the person wrote in the form) loses
// only the secrets: the words, keys, invites, links and a PIN; diagnostics lose everything above.

const BIP39 = new Set(wordlist)
const RUN = 6 // this many recovery-list words in a row read as words, whoever's they are
const MAX_GAP = 12 // what may sit between two words of a run: spaces, "3.", commas

// Code paths are kept from the app's own folders, so a stack trace still says where
const APP_DIRS = ['renderer', 'workers', 'electron', 'node_modules', 'spec', 'scripts']
const FILE_TYPES =
  'pdf|png|jpe?g|gif|webp|heic|heif|bmp|tiff?|mp4|m4v|mov|webm|mkv|avi|mp3|m4a|aac|wav|ogg|' +
  'opus|flac|zip|rar|7z|tar|gz|docx?|xlsx?|pptx?|odt|ods|rtf|txt|csv|tsv|json|md|key|pages|' +
  'numbers|svg|psd|sketch|fig|ics|vcf|html?|txt'

const LINK = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>()\]]*/gi
const POSIX_PATH = /(?<![\w.@-])(?:~|[A-Za-z]:)?(?:[/\\][^\s/\\'"`()<>:,;]+){2,}[/\\]?/g
const FILE = new RegExp(`[^\\s'"\`/\\\\:()<>,;[\\]]+\\.(?:${FILE_TYPES})\\b`, 'gi')
const EMAIL = /[^\s'"<>@()/\\[\]]+@[^\s'"<>@()/\\[\]]+\.[a-z]{2,}/gi
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g
const HEX = /\b[0-9a-f]{32,}\b/gi
const Z32 = /\b[ybndrfg8ejkmcpqxot1uwisza345h769]{40,}\b/g
const BASE64 = /[A-Za-z0-9+/_-]{40,}={0,2}/g
// The PIN lock (electron/pin.js): a PIN is six digits standing alone, and its record
// (pin-lock.json, a file name the FILE rule already cuts) holds a salt, a hash and a sealed blob
const SIX_DIGITS = /(?<![\w.:/,-])\d{6}(?![\w.:/,-])/g
const PIN_FIELDS = /"(salt|hash|data)"\s*:\s*"[^"]*"/g

// Full redaction, for diagnostics: anything that could say who, what or where. Links and
// e-mail addresses go first, whole, before a name inside one is cut out of it
function redact(text, secrets = {}) {
  if (typeof text !== 'string' || text === '') return ''
  let out = text.replace(LINK, link).replace(EMAIL, '[email]')
  out = known(out, secrets.values)
  out = words(out, secrets.words)
  out = out.replace(POSIX_PATH, codePath)
  out = out.replace(FILE, '[file]')
  out = out.replace(IPV4, '[ip]')
  return keys(out)
}

// The person's own text: what they meant to say stays, the secrets go, and so do paths (a
// path names whose computer it is), save the app's own code
function redactTyped(text, secrets = {}) {
  if (typeof text !== 'string' || text === '') return ''
  const values = (secrets.values || []).filter((value) => SECRET_LABELS.has(value?.label))
  let out = text.replace(LINK, '[link]')
  out = known(out, values)
  out = words(out, secrets.words)
  out = out.replace(POSIX_PATH, codePath)
  return keys(out)
}

const SECRET_LABELS = new Set(['[key]', '[invite]', '[words]'])

// Values this device knows by heart: longest first, so a room named "Design team" goes
// before a person named "Design"; whole words only, any case, never inside a [label]
// (someone named "Room" can't turn [room] into [[name]])
function known(text, values = []) {
  const list = values
    .filter((value) => value && typeof value.text === 'string' && value.text.trim().length >= 2)
    .map(({ text, label }) => ({ text: text.trim(), label }))
    .sort((a, b) => b.text.length - a.text.length)
  let out = text
  for (const { text: value, label } of list) {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}[])${escape(value)}(?![\\p{L}\\p{N}\\]])`, 'giu')
    out = out.replace(pattern, label)
  }
  return out
}

// Runs of recovery-list words: six or more of anyone's, or two or more of yours
function words(text, mine = []) {
  const own = new Set((mine || []).map((word) => String(word).toLowerCase()))
  const tokens = [...text.matchAll(/[A-Za-z]+/g)]
  const cuts = []
  let run = []
  const close = () => {
    const ours = run.filter((token) => own.has(token[0].toLowerCase())).length
    if (run.length >= RUN || (run.length >= 2 && ours >= 2)) {
      const last = run[run.length - 1]
      cuts.push([run[0].index, last.index + last[0].length])
    }
    run = []
  }
  for (const token of tokens) {
    const previous = run[run.length - 1]
    const gap = previous ? text.slice(previous.index + previous[0].length, token.index) : ''
    if (previous && gap.length > MAX_GAP) close()
    // A label put in already ([invite], [room]…) ends a run: its word is never one of yours
    const label = text[token.index - 1] === '[' && text[token.index + token[0].length] === ']'
    if (!label && BIP39.has(token[0].toLowerCase())) run.push(token)
    else close()
  }
  close()
  let out = text
  for (let i = cuts.length - 1; i >= 0; i--) {
    const [start, end] = cuts[i]
    out = out.slice(0, start) + '[words]' + out.slice(end)
  }
  return out
}

function keys(text) {
  return text
    .replace(PIN_FIELDS, '"$1":"[secret]"')
    .replace(SIX_DIGITS, '[number]')
    .replace(HEX, '[key]')
    .replace(Z32, '[key]')
    .replace(BASE64, (match) => (dense(match) ? '[data]' : match))
}

// Base64 has digits, capitals and small letters all through it; a long code path doesn't
function dense(text) {
  const count = (pattern) => (text.match(pattern) || []).length
  return count(/\d/g) >= 4 && count(/[A-Z]/g) >= 4 && count(/[a-z]/g) >= 4
}

// file:// links to the app's code keep their place in it; every other link goes
function link(match) {
  if (!/^file:/i.test(match)) return '[link]'
  return codePath(match.replace(/^file:\/*/i, '/'))
}

// A path in the app's own folders keeps the part from there (renderer/js/app.js:12:3);
// anyone else's path says nothing at all
function codePath(match) {
  const parts = match.split(/[/\\]/)
  const at = parts.findIndex((part) => APP_DIRS.includes(part))
  if (at === -1) return '[path]'
  return parts.slice(at).join('/')
}

function escape(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

module.exports = { redact, redactTyped }
