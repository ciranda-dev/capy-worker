const b4a = require('b4a')
const Corestore = require('corestore')
const idEnc = require('hypercore-id-encoding')

class JudgedStore extends Corestore {
  constructor(store, own = null) {
    super(null, {
      root: store.root || store,
      namespace: store.ns,
      manifestVersion: store.manifestVersion
    })
    this.own = own
    this.refused = new Map()
  }

  get(opts) {
    if (!opts || typeof opts !== 'object' || b4a.isBuffer(opts)) return super.get(opts)
    const encoding = opts.valueEncoding
    if (opts.name || !opts.key || !encoding || typeof encoding.decode !== 'function') {
      return super.get(opts)
    }
    const key = b4a.isBuffer(opts.key) ? opts.key : idEnc.decode(opts.key)
    if (this.own && b4a.equals(key, this.own)) return super.get(opts)
    return super.get({ ...opts, valueEncoding: judged(encoding, b4a.toString(key, 'hex'), this) })
  }

  refuse(key, reason) {
    const hex = typeof key === 'string' ? key : b4a.toString(key, 'hex')
    if (this.refused.has(hex)) return
    this.refused.set(hex, reason)
    this.emit('refused', hex, reason)
  }

  onRefused(fn) {
    for (const [key, reason] of this.refused) fn(key, reason)
    this.on('refused', fn)
  }

  isRefused(key) {
    return this.refused.has(typeof key === 'string' ? key : b4a.toString(key, 'hex'))
  }

  reasonOf(key) {
    return this.refused.get(typeof key === 'string' ? key : b4a.toString(key, 'hex')) || null
  }
}

function judged(encoding, key, store) {
  return {
    judged: key,
    preencode: (state, message) => encoding.preencode(state, message),
    encode: (state, message) => encoding.encode(state, message),
    decode(state) {
      const refused = store.refused.get(key)
      if (refused) throw new Error(`Refused here: ${refused}`)
      let message = null
      try {
        message = encoding.decode(state)
      } catch (err) {
        store.refuse(key, 'bad-block')
        throw new Error("Refused here: it doesn't decode", { cause: err })
      }
      const fault = judge(message)
      if (fault === null) return message
      store.refuse(key, 'bad-block')
      throw new Error(`Refused here: ${fault}`)
    }
  }
}

function judge(message) {
  const node = message && typeof message === 'object' ? message.node : null
  if (!node || typeof node !== 'object' || !Array.isArray(node.heads)) return null
  const seen = new Set()
  for (const head of node.heads) {
    if (!head || !b4a.isBuffer(head.key)) continue
    const id = b4a.toString(head.key, 'hex') + ':' + head.length
    if (seen.has(id)) return 'heads'
    seen.add(id)
  }
  return null
}

module.exports = { JudgedStore, judged, judge }
