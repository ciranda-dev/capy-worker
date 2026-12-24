const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const logged = require('./logged')
const { sharedBases, basesCores } = require('./erase')
const { localOf } = require('./account-store')
const { FILES } = require('./drives')

const ACCOUNT = [['@capy/devices', 'key']]
const ROOM = [
  ['@capy/writers', 'key'],
  ['@capy/claims', 'key'],
  ['@capy/members', 'writer']
]

module.exports = class AccountErase {
  constructor(account) {
    this.account = account
  }

  async erasePlan() {
    const hex = (key) => b4a.toString(key, 'hex')
    const hexed = ({ base, cores, namespaces, autobase, writers = [] }, tables = null) => ({
      base: base && hex(base),
      cores: cores.map(hex),
      namespaces: namespaces.map(hex),
      autobase,
      writers,
      tables
    })
    const mine = new Set([hex(this.account.store.ns)])
    for (const name of [
      ...(await this.account.opener._places()),
      await this.account.opener._mergeAt()
    ]) {
      mine.add(hex(await nsOf(this.account.opener._storeAt(name))))
    }
    const cores = new Set([
      hex(crypto.discoveryKey(this.account.base.key)),
      hex(this.account.base.local.discoveryKey),
      ...[...this.account.base.store.sessions].map((session) => hex(session.discoveryKey))
    ])
    const ids = new Set(this.account.rooms.keys())
    for (const item of await this.account.view.find('@capy/rooms', {}).toArray()) ids.add(item.id)
    const rooms = []
    for (const id of ids) {
      if (this.account._spaces.has(id)) continue
      const room = this.account.rooms.get(id)
      // a room still opening or not live may wait for blocks no peer sends: nothing of it is read from its view
      const live = room && this.account.roomList._open(id)
      const base = room
        ? room.base?.key
        : (await localOf(this.account.opener._roomStore(id))).referrer
      const cores = room ? await room.space.erasable(live) : []
      // named from a store of its own: the room's may be closed, or the room never opened here
      const namespaces = await namespacesOf(this.account.opener._roomStore(id))
      rooms.push(hexed({ base, cores, namespaces, autobase: live ? room.base : null }, ROOM))
    }
    const { extension, _extension: extensionPackage } = this.account
    try {
      const kept = extension
        ? await extension.erasable()
        : ((await extensionPackage?.erasable?.(this.account)) ?? [])
      rooms.push(...kept.map((item) => hexed(item)))
    } catch (err) {
      logged('extension')(err)
    }
    const all = new Set([...mine, ...rooms.flatMap((room) => room.namespaces)])
    const shared = await sharedBases(this.account.store, all)
    const bases = []
    const made = []
    const open = [{ autobase: this.account.base, tables: ACCOUNT, writers: [] }]
    for (const room of rooms) {
      if (room.base && shared.has(room.base)) continue
      for (const ns of room.namespaces) mine.add(ns)
      for (const core of room.cores) cores.add(core)
      if (room.base) bases.push(room.base)
      if (room.base && room.autobase?.opened) open.push(room)
      // a room not live is planned from its key alone: its view may never answer
      if (room.base && room.autobase === null) {
        made.push({ key: b4a.from(room.base, 'hex'), writers: [] })
      }
    }
    for (const { autobase: base, tables, writers } of open) {
      made.push({ key: base.key, writers: [...(await namedWriters(base, tables)), ...writers] })
    }
    for (const core of await basesCores(this.account.store, made)) cores.add(core)
    return {
      namespaces: [...mine],
      cores: [...cores],
      rooms: bases,
      made: made.map(({ key, writers }) => ({ key: hex(key), writers: writers.map(hex) })),
      shared: rooms.length - bases.length
    }
  }
}

async function nsOf(store) {
  const ns = store.ns
  await store.close()
  return ns
}

async function namespacesOf(store) {
  const files = await nsOf(store.namespace(FILES))
  return [await nsOf(store), files]
}

// from our views, not Autobase's system, which a reboot swaps out mid-read
async function namedWriters(base, tables) {
  const keys = [base.key]
  for (const [name, field] of tables || []) {
    for (const row of await base.view.find(name, {}).toArray()) keys.push(row[field])
  }
  return keys
}
