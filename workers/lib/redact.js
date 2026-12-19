const wordlist = require('./wordlist.json')

const BIP39 = new Set(wordlist)
const RUN = 6
const MAX_GAP = 12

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
const SIX_DIGITS = /(?<![\w.:/,-])\d{6}(?![\w.:/,-])/g
const PIN_FIELDS = /"(salt|hash|data)"\s*:\s*"[^"]*"/g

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

function dense(text) {
  const count = (pattern) => (text.match(pattern) || []).length
  return count(/\d/g) >= 4 && count(/[A-Z]/g) >= 4 && count(/[a-z]/g) >= 4
}

function link(match) {
  if (!/^file:/i.test(match)) return '[link]'
  return codePath(match.replace(/^file:\/*/i, '/'))
}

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
