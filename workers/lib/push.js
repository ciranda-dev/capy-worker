const { performance } = require('perf_hooks')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')

const KINDS = ['message', 'ring', 'watch']
const NS = Object.fromEntries(
  crypto.namespace('capy/push', KINDS.length).map((ns, i) => [KINDS[i], ns])
)
// 1 s floor per topic, never a fold: a 30 s fold left a burst's last messages unpushed
const GAP = { message: 1000, ring: 10000, watch: 1000 }
const KEEP = Math.max(...Object.values(GAP))
const MAX_WAKE = 64
const IDENTITY = /^[0-9a-f]{64}$/

function pushKey(secret, identity, kind) {
  if (!NS[kind]) throw new Error('kind must be message, ring or watch')
  if (!b4a.isBuffer(secret) || secret.byteLength !== 32) throw new Error('secret must be 32 bytes')
  if (!IDENTITY.test(identity)) throw new Error('identity must be an identity key')
  return crypto.hash([NS[kind], secret, b4a.from(identity, 'hex')])
}

function topicOf(key) {
  return b4a.toString(crypto.discoveryKey(key), 'hex')
}

function topicsFor(secret, identity) {
  return Object.fromEntries(KINDS.map((kind) => [kind, topicOf(pushKey(secret, identity, kind))]))
}

function whoToWake({ members, gone = new Set(), online = new Set(), me = null }) {
  const out = []
  for (const key of members) {
    if (out.length === MAX_WAKE) break
    if (key === me || gone.has(key) || online.has(key) || out.includes(key)) continue
    if (IDENTITY.test(key)) out.push(key)
  }
  return out
}

class Pusher {
  constructor({ send, now = () => performance.now() }) {
    this.send = send
    this.now = now
    this.sent = new Map()
  }

  wake(kind, { secret, core, target = null, who, index = null, extras = null }) {
    if (!NS[kind] || !b4a.isBuffer(secret) || core.length === 0) return 0
    const watch = kind === 'watch'
    if (watch && (extras === null || !isIndex(index, core.length))) return 0
    const block = watch ? index : core.length - 1
    const now = this.now()
    for (const [topic, at] of this.sent) if (now - at >= KEEP) this.sent.delete(topic)
    let asked = 0
    for (const identity of who) {
      const extra = watch ? extras.get(identity) : null
      if (watch && !extra) continue
      const key = pushKey(secret, identity, kind)
      const discoveryKey = crypto.discoveryKey(key)
      const topic = b4a.toString(discoveryKey, 'hex')
      const last = this.sent.get(topic)
      if (last !== undefined && now - last < GAP[kind]) continue
      this.sent.set(topic, now)
      asked++
      const opts = { roomKey: key, roomDiscoveryKey: discoveryKey, index: block, target }
      if (watch) opts.extra = extra
      this.send(core, opts, kind)
    }
    return asked
  }
}

function isIndex(index, length) {
  return Number.isSafeInteger(index) && index >= 0 && index < length
}

module.exports = { Pusher, pushKey, topicOf, topicsFor, whoToWake, KINDS, GAP, MAX_WAKE }
