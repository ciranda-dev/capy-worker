// Account's methods that open it: where it lives, its base, letting a device in, merging what another place had
const Autobase = require('autobase')
const { Base } = require('./lost')
const HyperDB = require('hyperdb')
const logged = require('./logged')
const b4a = require('b4a')
const Db = require('../../spec/db')
const Dispatch = require('../../spec/dispatch')
const Room = require('./room')
const { Ask, deviceLabel, entryName, platformOf } = require('./devices')
const { revokedIn } = require('./lineage')
const { record } = require('./checks')
const { signable } = require('./identity')
const roomprefs = require('./roomprefs')
const { localKeyOf, localOf, noop, randomId } = require('./account-store')

module.exports = class AccountOpen {
  constructor(account) {
    this.account = account
  }

  async _openAccount() {
    await this.account._pointer.ready()
    const last = this.account._pointer.length
    const where = last > 0 ? await this.account._pointer.get(last - 1) : {}
    this.account.location = where.name || ''
    let from = where.from // an account this device left: what it had there comes here
    // A device with nothing of this account yet asks your other devices for it. Started fresh
    // instead, the account goes in a new place of this identity's store: the writer it asked
    // with may still be let in somewhere, and must never be another account's. A new place that
    // brings an account along (_goOnHere) isn't nothing, even before its first write
    // a linked device opens the account its words device let it into, at the place
    // the session made for it (Account.linkAt), until its local core knows it: nothing to ask
    let asked = null
    if (this.account.joined && (await isNew(this._storeAt(this.account.location)))) {
      asked = this.account.joined
    }
    this.account.joined = null
    const asks = this.account.identity && this.account.pair && from === undefined && !asked
    if (asks && (await isNew(this._storeAt(this.account.location)))) {
      asked = await this._askFor(await localKeyOf(this._storeAt(this.account.location)))
      if (asked === null) await this._moveTo('account-' + randomId().slice(0, 16))
    }
    await this._openBase(asked)
    // A device that was removed: with the words typed again it asks to come back with the same
    // writer (a newer request: the old one, replayed, wouldn't do), and once in it writes again
    // in the account and, asking each room's members again, in its rooms (roomOpen._claim). With
    // none of your other devices around it goes on here, with what it has (_goOnHere). Opened with
    // the words it kept, it logs out instead (the session does, on 'removed')
    if (
      this.account.identity &&
      this.account.rejoin &&
      (await this.account.devices._removedHere())
    ) {
      const back = await this._askFor(this.account.base.local.key)
      if (back === null) from = await this._goOnHere(this.account.location)
    }
    // The device that let this one in adds it as a writer; this waits until that arrives. It
    // may never: the device went away first (or a merge's did). Then this one can go on here
    if (this.account.pairing || !(await this.account.devices._removedHere())) {
      if (await this._until(this._writable())) {
        from = await this._goOnHere(from ?? this.account.location)
      }
    }
    if (from !== undefined) await this._import(from)
    this.account.pairing = false
  }

  // From now on the account lives at `location`, and brings the one at `from` along if given
  async _moveTo(location, from) {
    this.account.location = location
    await this.account._pointer.append({ name: location, from })
  }

  // Goes on without your other devices (startFresh while it waits): the words are the whole
  // identity, so no other device is needed. A new account in a new place of the store, as a
  // fresh start, which brings what this device has of the account at `from` (its rooms,
  // profile and contacts, _import) and, as any fresh start, merges into your others' when one
  // shows up. The account it leaves is one this device can't write in (it was removed, or never
  // became a writer)
  async _goOnHere(from) {
    await this.account.base.close()
    await this._moveTo('account-' + randomId().slice(0, 16), from)
    await this._openBase(null)
    return from
  }

  // Asks your other devices to let this one in, with `key` as its writer. Resolves with their
  // account's { key, encryptionKey }, or null to go on here instead (startFresh)
  async _askFor(key) {
    this.account._ask = new Ask(this.account.blind, this.account.identity, {
      key,
      ...this._askingAs(key)
    })
    const fresh = new Promise((resolve) => {
      this.account._fresh = () => resolve(null)
    })
    this._waiting()
    const answer = await this._until(Promise.race([this.account._ask.promise, fresh]))
    this.account._fresh = null
    await this.account._ask.close()
    this.account._ask = null
    return answer
  }

  _waiting() {
    this.account.pairing = true
    this.account.emit('pairing')
  }

  // What a request to come in says this device is, with `key` its writer: its label,
  // which the device that lets it in writes again from the key anyway (an app before 1.0.12 keeps
  // the name a request gives), and its platform
  _askingAs(key) {
    const { platform } = this.account.device
    return { name: deviceLabel({ key, platform }), platform }
  }

  // Resolves with false once the base can write, which it may already, or with true to go on
  // here instead (startFresh)
  _writable() {
    if (this.account.base.writable) return Promise.resolve(false)
    this._waiting()
    return new Promise((resolve) => {
      const done = (here) => {
        this.account._fresh = null
        this.account.base.removeListener('writable', writable)
        resolve(here)
      }
      const writable = () => done(false)
      this.account.base.on('writable', writable)
      this.account._fresh = () => done(true)
    })
  }

  _until(promise) {
    return Promise.race([promise, this.account._closed])
  }

  async _openBase(asked) {
    this.account.base = this._makeBase(this._storeAt(this.account.location), asked)
    this.account.base.on('update', () => {
      this.account.emit('update')
      this.account._sync().catch(logged('account sync')) // the base closing under it, say
      if (this.account.opened && !this.account.closing) this.account._trust().catch(noop) // another device of yours
    })
    await this.account.base.ready()
    // (lost.js): what this device wrote in the account and its core lost, counted before
    // anything writes there (then it writes nothing by itself until it has it back)
    await this.account.base.checkLost()
    // The blind peers keep the account available too; a base this account leaves (a
    // device removed that starts fresh) goes off the mirror when it closes
    if (this.account.mirror) this.account.mirror.addAutobase(this.account.base)
    this.account.swarm.join(this.account.base.discoveryKey)
    this.account.view.core.download({ start: 0, end: -1 }) // as the docs' ChatAccount
  }

  // The account's Autobase in `store`: a new one, or the one `asked` names (a device of yours
  // let this one in). Joining, its writer is the local core of that store, the key it asked
  // with: Autobase would otherwise take the writer this device had in that account before, if
  // it was in it, which it keeps by the account's key whatever the namespace
  // a Base (lost.js), which refuses to write over what this device lost
  _makeBase(store, asked = null) {
    const base = new Base(store, asked ? asked.key : null, {
      encrypt: true,
      encryptionKey: asked ? asked.encryptionKey : null,
      keyPair: asked ? keyPairOf(store) : null,
      open: (store) => HyperDB.bee(store.get('view'), Db, { extension: false, autoUpdate: true }),
      apply: async (nodes, view, host) => {
        const key = b4a.toString(base.key, 'hex')
        for (const node of nodes) {
          // A block that isn't one of the operations, or one a handler refuses, is skipped
          // the same on every device, as in a room
          const op = Room.decodeOp(node.value)
          if (op === null) continue
          await Room.dispatch(this.account.router, op, {
            view,
            base: host,
            from: node.from.key,
            key
          })
        }
        await view.flush()
      },
      close: (view) => view.close()
    })
    base.lostMessage = 'Still waiting for your other devices' // what an append refused for it says
    // An error Autobase can't go on from (a view that can't flush, a block it can't read) closes
    // the base; with nobody listening Autobase would throw it, and take the worker down with it
    base.on('error', logged('account base'))
    return base
  }

  // A session of the store at `location` (Autobase closes the store it's given). A plain
  // session() would be the default namespace, not this identity's
  _storeAt(location) {
    if (location) return this.account.store.namespace(location)
    return this.account.store.session({ namespace: this.account.store.ns })
  }

  // Each room in its own namespace, so two rooms never share a local writer core
  _roomStore(id) {
    return this.account.store.namespace(id)
  }

  // Go on on this device instead of waiting for another one to let it in: when you have no
  // other device around, or none at all. A device new to the account starts an empty one; one
  // that has the account (it was removed, or let in and never made a writer) keeps its rooms
  // and profile (_goOnHere). If one of your devices shows up later, this account merges into
  // theirs
  startFresh() {
    if (!this.account._fresh) throw new Error('Not waiting for another device')
    this.account._fresh()
  }

  // Also ask the device showing this link code (Settings → Devices on it)
  useLinkCode(code) {
    if (!this.account._ask) throw new Error('Not waiting for another device')
    this.account._ask.link(code)
  }

  // A code another device of yours types to be let in, for the next 10 minutes: { code, expires }
  linkCode() {
    if (!this.account._answer) throw new Error('Devices need an identity')
    return this.account._answer.link()
  }

  // Whether to let a device that proved the words in (devices.Answer): a new one, or a removed
  // one asking anew, always; a merge only into the account that wins (the one made with the
  // identity, else the smaller key); an older request than the one it came in with never (a
  // replay). The very request it came in with gets the same answer again, adding nothing:
  // blind-pairing sends it both over the DHT and over a connection
  async _letIn(asked, invite = null) {
    // A request that comes while this device opens waits for it: one not answered now is
    // never sent again over that connection
    const open = await this.account.opening.then(
      () => true,
      () => false
    )
    if (!open || this.account.closing || !this.account.base.canWrite) return null
    // Never a device this account removed for good (its lineage revoked, lineage.js)
    const signed = invite && signable.pairing(invite.id, asked)
    if (
      signed &&
      (await revokedIn(this.account.view, asked.proof, signed, this.account.identity.key))
    ) {
      return null
    }
    const mine = this.account.base.key
    const answer = { key: mine, encryptionKey: this.account.base.encryptionKey }
    // A request from a writer of this very store is this device's own, from an account it has
    // since left or an ask a restart left on the DHT: it is not another device, and whatever
    // wrote it is gone, so it never gets an entry
    if (await this._mine(asked.key)) return null
    if (asked.account) {
      if (b4a.equals(asked.account, mine)) return null
      if (!(await this._original()) && b4a.compare(asked.account, mine) < 0) return null
    }
    const current = await this.account.view.get('@capy/devices', { key: asked.key })
    if (current && asked.at < current.at) return null
    if (current && asked.at === current.at) return current.removed ? null : answer
    // Its label from its key and platform, never the name it gives itself (an app before
    // sent its host name); or the name the person gave it here, when it comes back
    const platform = platformOf(asked.platform)
    const record = {
      key: asked.key,
      name: entryName({
        key: asked.key,
        platform,
        nickname: await this.account.devices._nicknameOf(asked.key)
      }),
      platform,
      origin: asked.account ? 'merged' : 'paired',
      at: asked.at,
      seen: asked.at
    }
    record.proof = this.account.identity.sign(signable.device(record))
    await this.account.base.append(Dispatch.encode('@capy/set-device', record))
    return answer
  }

  // Whether `key` is a writer this store made for the account, in any place it has had it: the
  // default one, each the pointer names and the one a merge asks with next
  async _mine(key) {
    const names = await this._places()
    names.add(await this._mergeAt())
    for (const name of names) {
      if (name === this.account.location) {
        if (b4a.equals(this.account.base.local.key, key)) return true // open: its key is known
        continue
      }
      if (!this.account._writers.has(name)) {
        this.account._writers.set(name, await localKeyOf(this._storeAt(name)))
      }
      if (b4a.equals(this.account._writers.get(name), key)) return true
    }
    return false
  }

  // The places of this store that held this identity's account: the default one and each the
  // pointer names
  async _places() {
    const names = new Set([''])
    for (let i = 0; i < this.account._pointer.length; i++) {
      names.add((await this.account._pointer.get(i)).name)
    }
    return names
  }

  // Where a merge puts this device. The same place at every start until one finishes: a
  // place with a random name per start left a request on the DHT each, and the account that
  // answered them, when a device of yours showed up, listed every one as a device that never
  // opened. The pointer names the places of the merges that finished
  async _mergeAt() {
    let done = 0
    for (const name of await this._places()) if (name.startsWith('account-merge-')) done++
    return 'account-merge-' + done
  }

  // Whether this account began with the identity (sign-up), rather than started fresh after a
  // restore or from before devices were listed
  async _original() {
    const devices = await this.account.view.find('@capy/devices', {}).toArray()
    return devices.some((device) => device.origin === 'created')
  }

  // A fresh account looks for the one your other devices share and, let in, moves this device
  // there: a new writer in a new place of the store, then the account opens again from there
  // and brings this one's rooms and profile along (_import)
  async _startMerge() {
    const location = await this._mergeAt()
    const leaving = this.account.location
    const key = await localKeyOf(this._storeAt(location))
    const account = this.account.base.key
    this.account._merge = new Ask(this.account.blind, this.account.identity, {
      key,
      account,
      ...this._askingAs(key)
    })
    const merging = async () => {
      const answer = await this._until(this.account._merge.promise)
      await this.account._merge.close()
      const base = this._makeBase(this._storeAt(location), answer)
      await base.ready() // keeps the account's key and encryption key in that place
      await base.close()
      await this.account._pointer.append({ name: location, from: leaving })
      this.account.emit('moved')
    }
    merging().catch(noop)
  }

  // After a merge, or going on here (_goOnHere): the rooms, the profile and the contacts of the
  // account this device left, then a note that they came
  async _import(location) {
    const old = this._makeBase(this._storeAt(location))
    await old.ready()
    const records = []
    for (const room of await old.view.find('@capy/rooms', {}).toArray()) {
      const here = await this.account.view.get('@capy/rooms', { id: room.id })
      // And what was pinned, muted or read there and is newer than here, into the entry
      const entry = here ? roomprefs.imported(here, room) : room
      if (entry) records.push(Dispatch.encode('@capy/add-room', entry))
    }
    // And the ones it left stay left (apply keeps the first word)
    for (const gone of await old.view.find('@capy/forgotten-rooms', {}).toArray()) {
      records.push(Dispatch.encode('@capy/forget-room', gone))
    }
    const profile = await old.view.get('@capy/profiles', { key: this.account.identity.key })
    const here = await this.account.view.get('@capy/profiles', { key: this.account.identity.key })
    if (profile && !(here && here.at >= profile.at)) {
      records.push(Dispatch.encode('@capy/set-profile', profile))
    }
    // Who you verified or blocked, signed again for this account: a contact names the
    // account it's kept in
    for (const contact of await old.view.find('@capy/contacts', {}).toArray()) {
      const current = await this.account.view.get('@capy/contacts', { key: contact.key })
      if (current && current.at >= contact.at) continue
      const { key, verified, blocked, name, at } = contact
      const record = { key, verified, blocked, name, at, by: this.account.identity.key }
      record.proof = this.account.identity.sign(signable.contact(this.account.hex, record))
      records.push(Dispatch.encode('@capy/set-contact', record))
    }
    for (const record of await old.view.find('@capy/extension-records', {}).toArray()) {
      if (await this.account.view.get('@capy/extension-records', record)) continue
      records.push(Dispatch.encode('@capy/add-extension-record', record))
    }
    await old.close()
    await this.account.base.append(records)
    await this.account._pointer.append({ name: this.account.location })
  }
}

async function isNew(store) {
  const { length, referrer } = await localOf(store)
  return length === 0 && referrer === null
}

async function keyPairOf(store) {
  const local = Autobase.getLocalCore(store)
  await local.ready()
  const keyPair = local.keyPair
  await local.close()
  return keyPair
}
