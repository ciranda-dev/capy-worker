// A room survives a writer whose blocks Autobase can't take, or that floods this device:
// this device refuses to read that writer any further, instead of closing the whole room or
// filling its disk. Nothing of Autobase is patched: the room hands Autobase a Corestore session
// of its own (JudgedStore, below) and every block of another writer's core goes through this
// device's judgement as it is decoded, before Autobase links it.
//
// The docs ask apply to skip a malformed node, never throw on it: "apply replays this node on
// every peer forever, including on restart, so a malformed one—bad JSON, a typo, or a node from a
// hostile peer—must be skipped, never thrown" (docs.pears.com/p2p/how-to/store-and-replicate/
// build-a-multiwriter-database-with-autobee/). room.js does that for every node apply sees. But a
// member running a modified app can append to its own core a block Autobase itself can't link
// before any apply: a node naming the same head twice ('Corrupted DAG', an assertion in
// autobase/lib/writer.js, which safety-catch rethrows). Autobase 7.28.2 then fails its whole
// update, and an error while updating closes the base ("Triggered when an error is triggered while
// updating the autobase", docs.pears.com/p2p/reference/building-blocks/autobase/#baseonerror-err--),
// on every device in the room, again at each start: anyone with a writer could take a room from
// everyone.
//
// What Autobase does take: a block its core can't decode. Autobase reads a writer's blocks with
// `core.get` on the Hypercore the Corestore it was given hands it for that key, decoded with the
// `valueEncoding` it asks for (docs.pears.com/p2p/reference/helpers/corestore/#storegetkey---name-
// a-name-hypercoreopts, docs.pears.com/p2p/reference/building-blocks/hypercore/), and a block the
// encoding can't decode stops that one writer: Hypercore reports it as a decoding error, Autobase
// marks the writer frozen, reads no further block of it and goes on with the others, which are
// linearized and applied as before. So the room's Corestore session wraps the encoding Autobase
// asks for in one that decodes the block and then judges it: a node Autobase can't link (`judge`,
// below), or any block of a writer this device refuses from now on (`refuse`, the flood guard's
// call, guard.js), is reported as a block that doesn't decode. Autobase then stops that writer by
// itself, and the session tells the room ('refused', for a block that doesn't decode at all too),
// which stops the core here, clears what it hadn't read and shows the person; the owner or an admin
// takes the writer out (the remove: host.removeWriter, docs.pears.com/p2p/reference/
// building-blocks/autobase/#await-hostremovewriterkey), after which nothing reads its core.
//
// Only this device's own reading changes (a local refusal): nothing is sent, nobody else is acted
// on, and what was applied stays. `judge` is deterministic, so every device refuses the same block,
// and a room opened again (a restart) reads the writer's good blocks again and refuses the same bad
// one. A flood's refusal is kept by the room (refusals.js, a file of this device's per room) and
// handed back here at the next open, so that writer is refused from its first block on: the
// growth the guard watches starts over at each open, and a writer's pace (guard.js) is
// judged only once its blocks are read again.
//
// What this relies on, of the installed versions and not of the docs: that Autobase opens each
// writer's core through the store it was given, by key with its own value encoding, and that it
// freezes a writer whose block doesn't decode instead of failing the update (autobase 7.28.2:
// index.js `_makeWriterCore`, lib/writer.js `_loadNextNode` sets `frozen` and `_updateAll`'s
// safety-catch lets a decoding error go), so `autobase` is pinned to exactly 7.28.2. The first two
// tests of test/malicious.js fail if either goes away (the third pins this module's own part). No
// module under autobase/lib is loaded, and no field of Autobase's is set.
//
// What it can't see: a fault that spans blocks. A batch cut so the linearizer can't follow it (a
// node saying more follow, linked only by the next one's implicit link) fails an assertion of the
// linearizer's ('Batch is linked partially'), and no judgement of one block tells it from an
// honest batch, which Autobase writes whenever appends overlap. That one still closes the room's
// base (the room's `error` listener and survive.js keep the worker and the other rooms); the
// backstop is the owner or an admin removing the writer, and Holepunch has the report.
const b4a = require('b4a')
const Corestore = require('corestore')
const idEnc = require('hypercore-id-encoding')

// A Corestore session of `store` (the same cores, streams, namespace and primary key, as
// store.session({ namespace: store.ns }) makes one) whose cores by key decode their blocks
// through this device's judgement when they are asked for with an encoding object, as Autobase
// asks for its writers' cores (and for the bootstrap's and the indexers' checkpoints, the same
// writers' cores). Cores by name (the local writer at its first start), by manifest or preload
// (the views), cores read raw or with a named encoding, and this device's own writer (`own`, its
// key, which Autobase opens by key at every start after the first: its blocks are this device's
// own and never judged) are untouched. Closing it closes the cores made from it, as any session's
// does, and never `store`. Emits 'refused' (writerKeyHex, reason) once per writer this device
// reads no further
class JudgedStore extends Corestore {
  constructor(store, own = null) {
    super(null, {
      root: store.root || store,
      namespace: store.ns,
      manifestVersion: store.manifestVersion
    })
    this.own = own
    this.refused = new Map() // writer key (hex) -> why this device reads it no further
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

  // This device reads the writer `key` (a buffer or hex) no further, from now on: every block of
  // it is refused as it is decoded, so Autobase stops it at its next one. `reason`: 'flooding'
  // (guard.js) or 'bad-block' (judged, below). Idempotent: the first reason stays, the room is
  // told once
  refuse(key, reason) {
    const hex = typeof key === 'string' ? key : b4a.toString(key, 'hex')
    if (this.refused.has(hex)) return
    this.refused.set(hex, reason)
    this.emit('refused', hex, reason)
  }

  // fn(writerKeyHex, reason) for every writer refused here: the ones refused already first (a
  // restart judges a bad block again while the base opens, before the room listens), then each
  // one as it is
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

// `encoding` with its decode judged for the core `key` (hex) of `store`: a block of a writer
// refused here, a block that doesn't decode and one that decodes to a node this device won't take
// all throw, a plain error, once the store has the writer refused. The cost is one Map lookup per
// block, and one pass over a node's heads. `judged` names the core it judges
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

// What Autobase 7.28.2 can't link, read off a decoded oplog message (its `node`: `heads`, each a
// writer's `key` and `length`, `batch` and `value`). Returns why, or null for a block Autobase
// takes. Pure. Anything not shaped as a node is Autobase's business and passes.
//
// The same head twice (the same writer at the same length) fails Autobase's 'Corrupted DAG'
// assertion while that head isn't indexed yet (and once it is, Autobase drops both copies: this
// refuses it either way, so every device judges it alike). Autobase's own `append` never writes it:
// a node's heads (Linearizer#getHeads) are the linearizer's live heads, each a node of its own, and
// the system's heads it was opened at, one per writer (System#addHead keeps no two) and each at
// most that writer's indexed length, below any live node of it; so no key and length comes twice,
// after a reboot or a fast-forward too. The same writer at two lengths does come from an honest
// append (a system head and a live node), so it passes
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
