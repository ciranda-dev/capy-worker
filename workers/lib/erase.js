const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const fs = require('fs')
const path = require('path')
const { WholeFile } = require('@ciranda/tombstone')
const { purgeStore, STATE, savedState } = require('./secure')

const PLAN = 1
const GENERATIONS = 'generations.json'
const TAG = b4a.from('capy/erased')
const HEX = /^[0-9a-f]{64}$/
const VIEWS = ['_system', '_encryption', 'view']

function tagOf(identity) {
  return b4a.toString(crypto.hash([TAG, identity.pairingSecret]), 'hex')
}

function wordsHash(text) {
  const words = String(text).trim().split(/\s+/).join(' ')
  return b4a.toString(crypto.hash(b4a.from(words)), 'hex')
}

function planOf(data) {
  if (!data || data.v !== PLAN || !HEX.test(data.identity) || !HEX.test(data.tag)) return null
  const hexes = (list) => Array.isArray(list) && list.every((item) => HEX.test(item))
  if (!hexes(data.namespaces) || !hexes(data.cores) || !hexes(data.rooms)) return null
  if (data.words !== null && !HEX.test(data.words)) return null
  const base = (item) => HEX.test(item?.key) && hexes(item.writers)
  if (data.made !== undefined && !(Array.isArray(data.made) && data.made.every(base))) return null
  return data
}

class Erasure {
  constructor(dir = null) {
    this.dir = dir
    this.plans = new Map()
    this.generations = null
    this._saver = new WholeFile(dir && path.join(dir, GENERATIONS), () =>
      JSON.stringify({ v: 1, tags: Object.fromEntries(this.generations) })
    )
  }

  // written whole before anything goes, so a crash leaves the plan or nothing
  async start(plan) {
    this.plans.set(plan.identity, plan)
    if (this.dir) await new WholeFile(this._file(plan.identity), () => JSON.stringify(plan)).save()
  }

  async pending() {
    if (!this.dir) return [...this.plans.values()]
    const names = await fs.promises.readdir(this.dir).catch(() => [])
    const plans = []
    for (const name of names.filter((name) => /^[0-9a-f]{64}\.json$/.test(name))) {
      const text = await fs.promises.readFile(path.join(this.dir, name), 'utf8').catch(noop)
      const plan = planOf(jsonOf(text))
      if (plan) plans.push(plan)
      else await fs.promises.rm(path.join(this.dir, name), { force: true })
    }
    return plans
  }

  async done(identity) {
    this.plans.delete(identity)
    if (this.dir) await fs.promises.rm(this._file(identity), { force: true })
  }

  async generation(tag) {
    await this._load()
    return this.generations.get(tag) || 0
  }

  async bump(tag) {
    await this._load()
    this.generations.set(tag, (this.generations.get(tag) || 0) + 1)
    await this._saver.save()
  }

  async _load() {
    if (this.generations) return
    const text = this.dir
      ? await fs.promises.readFile(path.join(this.dir, GENERATIONS), 'utf8').catch(noop)
      : null
    const tags = jsonOf(text)?.tags || {}
    this.generations = new Map(
      Object.entries(tags).filter(([tag, n]) => HEX.test(tag) && Number.isInteger(n) && n > 0)
    )
  }

  _file(identity) {
    return path.join(this.dir, identity + '.json')
  }

  async close() {
    await this._saver.close()
  }
}

async function sharedBases(store, mine) {
  const bases = new Set()
  for await (const { alias, discoveryKey } of store.storage.createAliasStream()) {
    if (alias.name !== 'local' || mine.has(b4a.toString(alias.namespace, 'hex'))) continue
    const referrer = await referrerOf(store.get({ discoveryKey, active: false })).catch(noop)
    if (referrer) bases.add(b4a.toString(referrer, 'hex'))
  }
  return bases
}

async function basesCores(store, bases) {
  const hex = (key) => b4a.toString(key, 'hex')
  const writers = new Set()
  const statics = new Set()
  const found = new Set()
  for (const { key, writers: keys } of bases) {
    found.add(hex(crypto.discoveryKey(key)))
    for (const writer of keys) {
      const discoveryKey = crypto.discoveryKey(writer)
      found.add(hex(discoveryKey))
      const manifest = (await store.storage.getAuth(discoveryKey))?.manifest
      for (const signer of manifest?.signers || []) writers.add(hex(signer.publicKey))
    }
    for (const name of VIEWS) statics.add(hex(crypto.hash([key, b4a.from(name)])))
  }
  for await (const discoveryKey of store.list()) {
    const manifest = (await store.storage.getAuth(discoveryKey))?.manifest
    if (manifest && madeBy(manifest, writers, statics)) found.add(hex(discoveryKey))
  }
  return found
}

function madeBy({ signers, prologue }, writers, statics) {
  const hex = (key) => b4a.toString(key, 'hex')
  if (signers.some((signer) => writers.has(hex(signer.publicKey)))) return true
  return signers.length === 0 && !!prologue && statics.has(hex(prologue.hash))
}

async function referrerOf(core) {
  try {
    await core.ready()
    return await core.getUserData('referrer')
  } finally {
    await core.close()
  }
}

async function run(
  store,
  plan,
  { keysDir = null, clearedDir = null, dirs = [], secureDir = null, words = null, purgeRoom = null }
) {
  const { identity } = plan
  // keys first: with them gone, what later steps haven't reached can't be read
  if (keysDir) await removeDir(path.join(keysDir, identity))
  const made = await basesCores(
    store,
    (plan.made || []).map(({ key, writers }) => ({
      key: b4a.from(key, 'hex'),
      writers: writers.map((writer) => b4a.from(writer, 'hex'))
    }))
  )
  for (const ns of plan.namespaces) {
    const named = []
    for await (const discoveryKey of store.list(b4a.from(ns, 'hex'))) named.push({ discoveryKey })
    await store.purge(named, { force: true })
  }
  await store.purge(
    [...new Set([...plan.cores, ...made])].map((discoveryKey) => ({
      discoveryKey: b4a.from(discoveryKey, 'hex')
    })),
    { force: true }
  )
  if (purgeRoom) for (const base of plan.rooms) await purgeRoom(base)
  // A purge only marks records deleted: compaction rewrites the files without them
  await store.storage.db.compact().catch(noop)
  if (clearedDir) await removeDir(path.join(clearedDir, identity))
  for (const dir of dirs) await removeDir(path.join(dir, identity))
  if (secureDir) await eraseSecure(secureDir, identity)
  if (words && plan.words && (await words.hash()) === plan.words) await words.remove()
}

async function eraseSecure(secureDir, identity) {
  const names = await fs.promises.readdir(secureDir).catch(() => [])
  for (const id of names) {
    const dir = path.join(secureDir, id)
    const saved = await savedState(
      await fs.promises.readFile(path.join(dir, STATE), 'utf8').catch(noop)
    )
    if (!saved || saved.identity !== identity) continue
    await purgeStore(new Corestore(dir))
    await removeDir(dir)
  }
}

function removeDir(dir) {
  return fs.promises.rm(dir, { recursive: true, force: true })
}

function jsonOf(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function noop() {}

module.exports = { Erasure, run, sharedBases, basesCores, tagOf, wordsHash, planOf, PLAN }
