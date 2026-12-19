const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const logged = require('./logged')
const { sharedBases, basesCores } = require('./erase')
const { localOf } = require('./account-store')

module.exports = class AccountErase {
  constructor(account) {
    this.account = account
  }

  // Log out and erase: what this device holds of this identity, gathered while the
  // account is open, for erase.js to take once it's closed. namespaces: the ones whose named
  // cores are this identity's (the account's places and every room's); cores: what the account
  // and the rooms opened by key (the others' writers, the views); rooms: the rooms' base keys;
  // made: the open bases and their writers, whose cores erase.js looks for again once closed.
  // A room another identity of this computer is in too is left out whole: its cores are that
  // identity's copy as well (erase.sharedBases). Secure rooms go with the log out (_forget)
  async erasePlan() {
    const hex = (key) => b4a.toString(key, 'hex')
    const hexed = ({ base, cores, namespaces, autobase }) => ({
      base: base && hex(base),
      cores: cores.map(hex),
      namespaces: namespaces.map(hex),
      autobase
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
      // One still opening holds its local core: it has no base key here yet, nor anyone's writers
      const base = room
        ? room.base?.key
        : (await localOf(this.account.opener._roomStore(id))).referrer
      const { cores, namespaces } = room
        ? await room.space.erasable()
        : { cores: [], namespaces: [] }
      if (!room) namespaces.push(await nsOf(this.account.opener._roomStore(id)))
      rooms.push(hexed({ base, cores, namespaces, autobase: room?.base }))
    }
    // The extension's bases go as rooms do, left out when another identity here is in them too;
    // one that didn't open for this account says what it keeps through its package
    const { extension, _extension: extensionPackage } = this.account
    try {
      const kept = extension
        ? await extension.erasable()
        : ((await extensionPackage?.erasable?.(this.account)) ?? [])
      rooms.push(...kept.map(hexed))
    } catch (err) {
      logged('extension')(err) // the rest is still erased
    }
    const all = new Set([...mine, ...rooms.flatMap((room) => room.namespaces)])
    const shared = await sharedBases(this.account.store, all)
    const bases = []
    const open = [this.account.base]
    for (const room of rooms) {
      if (room.base && shared.has(room.base)) continue
      for (const ns of room.namespaces) mine.add(ns)
      for (const core of room.cores) cores.add(core)
      if (room.base) bases.push(room.base)
      if (room.base && room.autobase?.opened) open.push(room.autobase)
    }
    // And what those bases made and closed again (earlier views, anchors), found by manifest
    const made = []
    for (const base of open) made.push({ key: base.key, writers: await writersOf(base) })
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

// The namespace of a session made for asking it
async function nsOf(store) {
  const ns = store.ns
  await store.close()
  return ns
}

// The writers an Autobase's system lists: its members' and its anchors
async function writersOf(base) {
  const keys = []
  for await (const { key } of base.system.list()) keys.push(key)
  return keys
}
