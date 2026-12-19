const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const fs = require('fs')
const path = require('path')
const { WholeFile } = require('./shred')
const { purgeStore, STATE, savedState } = require('./secure')

// Log out and erase: this device forgets an identity and everything it kept of it. A
// room's log can't be taken back from the others (P2P has no delete), so what goes is this
// computer's copy: first the keys (the rooms' message keys and prekeys' private halves, as a
// delete shreds them, then the cores whose user data holds the rooms' and the account's
// encryption keys), then every core of the identity's account and rooms, its freed-up lists, its
// AI folders, its secure rooms and the words.
//
// An erase is planned while the account is open (Account#erasePlan: the namespaces that are
// this identity's and the cores its account and rooms opened by key) and the plan is written to
// a small file first, as a secure room keeps its erase rules: a Capy killed halfway finishes it
// at the next start, before anyone logs in (Session#_open). A room another identity of this
// computer is also in stays: its cores are that identity's copy too (sharedBases). What the
// account's and rooms' Autobases made is looked for again once they're closed (the plan's `made`):
// one still open while the plan is made can make a core after it (a view its new indexers sign)
//
// Each identity's store has a generation: the corestore derives a named core's key pair from its
// namespace, so the same words would make the same writers again, and a writer that starts over
// at block 0 where the others hold its old blocks forks. After an erase the identity's account
// and rooms start in a namespace of a new generation, with new writers. Generations are kept by
// a tag only the words give (tagOf), so the file says nothing of who was here.

const PLAN = 1 // the plan's version
const GENERATIONS = 'generations.json'
const TAG = b4a.from('capy/erased')
const HEX = /^[0-9a-f]{64}$/
// The views an Autobase of Capy's has (its system, its encryption, the HyperDB view): before it
// knows its indexers it makes each with a prologue of its own (Autobase's _deriveStaticHash)
const VIEWS = ['_system', '_encryption', 'view']

// The opaque name of an identity's generation: from its pairing secret, which only the words give
function tagOf(identity) {
  return b4a.toString(crypto.hash([TAG, identity.pairingSecret]), 'hex')
}

// What says that a words file holds these words, without keeping them in the plan
function wordsHash(text) {
  const words = String(text).trim().split(/\s+/).join(' ')
  return b4a.toString(crypto.hash(b4a.from(words)), 'hex')
}

// A plan as read back: { v, identity, tag, words, namespaces, cores, rooms, made }, or null. made
// ([{ key, writers }], hex) is missing from a plan an app before 1.0.18 wrote
function planOf(data) {
  if (!data || data.v !== PLAN || !HEX.test(data.identity) || !HEX.test(data.tag)) return null
  const hexes = (list) => Array.isArray(list) && list.every((item) => HEX.test(item))
  if (!hexes(data.namespaces) || !hexes(data.cores) || !hexes(data.rooms)) return null
  if (data.words !== null && !HEX.test(data.words)) return null
  const base = (item) => HEX.test(item?.key) && hexes(item.writers)
  if (data.made !== undefined && !(Array.isArray(data.made) && data.made.every(base))) return null
  return data
}

// The erases on their way, a file each (<identity>.json), and the generations. dir null keeps
// both in memory (tests, or a session made without one)
class Erasure {
  constructor(dir = null) {
    this.dir = dir
    this.plans = new Map() // identity -> plan, without a directory
    this.generations = null // tag -> generation, once read
    this._saver = new WholeFile(dir && path.join(dir, GENERATIONS), () =>
      JSON.stringify({ v: 1, tags: Object.fromEntries(this.generations) })
    )
  }

  // Written whole before anything goes, so a crash leaves the plan or nothing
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
      // A plan that can't be read can't be finished: it goes, the identity's words stay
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

  // The next generation of the identity whose tag this is: its store starts over, new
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

// The rooms (their base keys, hex) that another identity of this computer is also in: an
// Autobase's local core keeps the base it belongs to (its 'referrer'), so a local core in a
// namespace that isn't one of `mine` names a base someone else here uses. Read from the store's
// aliases, the names its cores were made under
async function sharedBases(store, mine) {
  const bases = new Set()
  for await (const { alias, discoveryKey } of store.storage.createAliasStream()) {
    if (alias.name !== 'local' || mine.has(b4a.toString(alias.namespace, 'hex'))) continue
    const referrer = await referrerOf(store.get({ discoveryKey, active: false })).catch(noop)
    if (referrer) bases.add(b4a.toString(referrer, 'hex'))
  }
  return bases
}

// Every core of these Autobases (the account, the rooms) this store holds, opened now or not:
// bases are [{ key, writers }], writers what its system lists (its members' writers and its
// anchors). A view is signed by its indexers, which are writers of its base, or, made before
// the base knew them, has a prologue only its base and view name give. Discovery keys, as hex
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
      // A view's signers are its indexers' signing keys, which their writers' manifests name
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

// The base a local core belongs to; a core that doesn't open is no one's room
async function referrerOf(core) {
  try {
    await core.ready()
    return await core.getUserData('referrer')
  } finally {
    await core.close()
  }
}

// Carries out a plan on `store` (the whole store, every session of the identity closed). Every
// step can run again: a plan a crash cut short is run from the start at the next start.
// keysDir, clearedDir and dirs hold a folder per identity; secureDir a folder per secure room,
// whose state names its identity; words is the words file (words.js); purgeRoom(base) what else a room
// keeps outside the store (the big files: bigFiles.purgeRoom)
async function run(
  store,
  plan,
  { keysDir = null, clearedDir = null, dirs = [], secureDir = null, words = null, purgeRoom = null }
) {
  const { identity } = plan
  // The keys first: with them gone, what the steps below haven't reached yet can't be read
  if (keysDir) await removeDir(path.join(keysDir, identity))
  // What the bases made, as the store has it now that they're closed (the plan has what they had
  // made when it was made), before any core goes: a view is found by its signers, which its
  // indexers' writers' manifests name
  const made = await basesCores(
    store,
    (plan.made || []).map(({ key, writers }) => ({
      key: b4a.from(key, 'hex'),
      writers: writers.map((writer) => b4a.from(writer, 'hex'))
    }))
  )
  // Then the cores made under the identity's names: its writers, whose user data holds the
  // rooms' and the account's encryption keys, its keys cores and its files' cores
  for (const ns of plan.namespaces) {
    const named = []
    for await (const discoveryKey of store.list(b4a.from(ns, 'hex'))) named.push({ discoveryKey })
    await store.purge(named, { force: true })
  }
  // The cores its account and rooms opened by key: the others' writers, the views, the blobs
  await store.purge(
    [...new Set([...plan.cores, ...made])].map((discoveryKey) => ({
      discoveryKey: b4a.from(discoveryKey, 'hex')
    })),
    { force: true }
  )
  if (purgeRoom) for (const base of plan.rooms) await purgeRoom(base)
  // A purge only marks the database's records deleted: a compaction writes its files again
  // without them (what the disk keeps of the old files until it reuses the space isn't reached)
  await store.storage.db.compact().catch(noop)
  if (clearedDir) await removeDir(path.join(clearedDir, identity))
  for (const dir of dirs) await removeDir(path.join(dir, identity))
  if (secureDir) await eraseSecure(secureDir, identity)
  // The words, by the hash the plan keeps of them, read without opening a seal (words.js), so a
  // sealed copy this device can't open goes too
  if (words && plan.words && (await words.hash()) === plan.words) await words.remove()
}

// The identity's secure rooms that a log out cut short: purged, then removed
async function eraseSecure(secureDir, identity) {
  const names = await fs.promises.readdir(secureDir).catch(() => [])
  for (const id of names) {
    const dir = path.join(secureDir, id)
    // A sealed one says whose it is outside the seal: no keychain needed to erase it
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
