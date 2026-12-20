const { performance } = require('perf_hooks')
const createTestnet = require('hyperdht/testnet')
const DHT = require('hyperdht')
const Hyperswarm = require('hyperswarm')
const fs = require('fs')
const path = require('path')

exports.TOPIC = 'ca'.repeat(32)

// the keys, cleared and secure files go beside the storage: inside the test's tmp dir, so they go with it
exports.storage = async function storage(t) {
  const dir = path.join(await t.tmp(), 'store')
  await fs.promises.mkdir(dir)
  return dir
}

exports.createSwarms = async function createSwarms(t, n) {
  const { bootstrap } = await createTestnet(3, (fn) => t.teardown(fn, { order: 2 }))
  const swarms = []
  for (let i = 0; i < n; i++) {
    const swarm = new Hyperswarm({ dht: new DHT({ bootstrap, host: '127.0.0.1' }) })
    swarm.on('connection', (connection) => connection.on('error', noop))
    t.teardown(() => swarm.destroy(), { order: 1 })
    swarms.push(swarm)
  }
  swarms.bootstrap = bootstrap
  return swarms
}

exports.waitFor = function waitFor(emitter, name, filter = () => true) {
  return new Promise((resolve) => {
    emitter.on(name, function onevent(value) {
      if (!filter(value)) return
      emitter.removeListener(name, onevent)
      resolve(value)
    })
  })
}

exports.memoryWords = function memoryWords(initial = null) {
  const { wordsHash } = require('../../workers/lib/erase')
  let saved = initial
  return {
    read: () => Promise.resolve(saved),
    hash: () => Promise.resolve(saved === null ? null : wordsHash(saved)),
    write: (words) => {
      saved = words
      return Promise.resolve()
    },
    remove: () => {
      saved = null
      return Promise.resolve()
    },
    get saved() {
      return saved
    }
  }
}

const nets = new WeakMap()
exports.linkKeys = function linkKeys(t, room) {
  let rooms = nets.get(t)
  if (!rooms) nets.set(t, (rooms = new Set()))
  rooms.add(room)
  const others = () =>
    [...rooms].filter((other) => other !== room && other.opened && !other.closing)
  const ask = async (ids) => {
    for (const other of others()) {
      const found = await other.messageKeys.keysFor(ids)
      if (found.length > 0 && !room.closing) await room.messageKeys.addKeys(found)
    }
  }
  room.on('keys', (entries) => {
    for (const other of others()) other.messageKeys.addKeys(entries).catch(() => {})
  })
  room.on('missing', (ids) => ask(ids).catch(() => {}))
  room.messageKeys.settled().then(() => ask(room.messageKeys.missingKeys()).catch(() => {}))
}

exports.addLegacyMessage = async function addLegacyMessage(room, text, info) {
  const Dispatch = require('../../spec/dispatch')
  const { signable } = require('../../workers/lib/identity')
  const b4a = require('b4a')
  const crypto = require('hypercore-crypto')
  const id = String(info.at).padStart(15, '0') + '-' + b4a.toString(crypto.randomBytes(4), 'hex')
  const proof = room.identity ? room.identity.sign(signable.message(room.hex, id, text)) : null
  await room.base.append(Dispatch.encode('@capy/add-message', { id, text, info, proof }))
  return id
}

exports.newIdentity = function newIdentity() {
  const { Identity, generateWords } = require('../../workers/lib/identity')
  return Identity.from(generateWords())
}

exports.webp = function webp({ chunk = 'VP8 ', width = 64, height = 64, size = 64, riff } = {}) {
  const b4a = require('b4a')
  const bytes = new Uint8Array(size)
  const put = (at, text) => {
    for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i)
  }
  const le = (at, value, n) => {
    for (let i = 0; i < n; i++) {
      bytes[at + i] = value & 0xff
      value = Math.floor(value / 256)
    }
  }
  put(0, 'RIFF')
  le(4, riff ?? size - 8, 4)
  put(8, 'WEBP')
  put(12, chunk)
  if (chunk === 'VP8 ') {
    bytes.set([0x9d, 0x01, 0x2a], 23)
    le(26, width, 2)
    le(28, height, 2)
  }
  if (chunk === 'VP8L') {
    bytes[20] = 0x2f
    le(21, width - 1 + (height - 1) * 16384, 4)
  }
  if (chunk === 'VP8X') {
    le(24, width - 1, 3)
    le(27, height - 1, 3)
  }
  return b4a.from(bytes.buffer)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
exports.sleep = sleep

exports.next = function next(emitter, name, filter = () => true) {
  return new Promise((resolve) => {
    emitter.on(name, function onevent(...args) {
      if (!filter(...args)) return
      emitter.removeListener(name, onevent)
      resolve(args)
    })
  })
}

exports.until = async function until(fn, what = 'it') {
  const start = performance.now()
  while (!(await fn())) {
    if (performance.now() - start > 60000) throw new Error('timed out waiting for ' + what)
    await sleep(20)
  }
}

// a base can read writable for a moment while it drains: this is what it says once it is done
exports.writableNow = async function writableNow(base) {
  if (!base) return false
  await base.update()
  return base.writable
}

exports.counter = async function counter(room, name) {
  const found = await room.base.view.get('@capy/counters', { name })
  return found ? found.count : 0
}

exports.filesHaving = function filesHaving(dir, needle) {
  const found = []
  const check = (file) => {
    if (fs.readFileSync(file).includes(needle)) found.push(file)
  }
  const walk = (at) => {
    for (const name of fs.readdirSync(at)) {
      const file = path.join(at, name)
      if (fs.statSync(file).isDirectory()) walk(file)
      else check(file)
    }
  }
  walk(dir)
  if (fs.existsSync(dir + '-keys.json')) check(dir + '-keys.json')
  return found
}

function noop() {}
