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
    let from = where.from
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
    if (
      this.account.identity &&
      this.account.rejoin &&
      (await this.account.devices._removedHere())
    ) {
      const back = await this._askFor(this.account.base.local.key)
      if (back === null) from = await this._goOnHere(this.account.location)
    }
    if (this.account.pairing || !(await this.account.devices._removedHere())) {
      if (await this._until(this._writable())) {
        from = await this._goOnHere(from ?? this.account.location)
      }
    }
    if (from !== undefined) await this._import(from)
    this.account.pairing = false
  }

  async _moveTo(location, from) {
    this.account.location = location
    await this.account._pointer.append({ name: location, from })
  }

  async _goOnHere(from) {
    await this.account.base.close()
    await this._moveTo('account-' + randomId().slice(0, 16), from)
    await this._openBase(null)
    return from
  }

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

  _askingAs(key) {
    const { platform } = this.account.device
    return { name: deviceLabel({ key, platform }), platform }
  }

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
      this.account._sync().catch(logged('account sync'))
      if (this.account.opened && !this.account.closing) this.account._trust().catch(noop)
    })
    await this.account.base.ready()
    await this.account.base.checkLost()
    if (this.account.mirror) this.account.mirror.addAutobase(this.account.base)
    this.account.swarm.join(this.account.base.discoveryKey)
    this.account.view.core.download({ start: 0, end: -1 })
  }

  // use the store's local core as writer: Autobase would reuse this device's earlier writer
  _makeBase(store, asked = null) {
    const base = new Base(store, asked ? asked.key : null, {
      encrypt: true,
      encryptionKey: asked ? asked.encryptionKey : null,
      keyPair: asked ? keyPairOf(store) : null,
      open: (store) => HyperDB.bee(store.get('view'), Db, { extension: false, autoUpdate: true }),
      apply: async (nodes, view, host) => {
        const key = b4a.toString(base.key, 'hex')
        for (const node of nodes) {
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
    base.lostMessage = 'Still waiting for your other devices'
    // Autobase throws a base error nobody listens to and takes the worker down
    base.on('error', logged('account base'))
    return base
  }

  // a plain session() would be the default namespace, not this identity's
  _storeAt(location) {
    if (location) return this.account.store.namespace(location)
    return this.account.store.session({ namespace: this.account.store.ns })
  }

  _roomStore(id) {
    return this.account.store.namespace(id)
  }

  startFresh() {
    if (!this.account._fresh) throw new Error('Not waiting for another device')
    this.account._fresh()
  }

  useLinkCode(code) {
    if (!this.account._ask) throw new Error('Not waiting for another device')
    this.account._ask.link(code)
  }

  linkCode() {
    if (!this.account._answer) throw new Error('Devices need an identity')
    return this.account._answer.link()
  }

  async _letIn(asked, invite = null) {
    // a request that comes while this device opens waits: it is never resent on that link
    const open = await this.account.opening.then(
      () => true,
      () => false
    )
    if (!open || this.account.closing || !this.account.base.canWrite) return null
    const signed = invite && signable.pairing(invite.id, asked)
    if (
      signed &&
      (await revokedIn(this.account.view, asked.proof, signed, this.account.identity.key))
    ) {
      return null
    }
    const mine = this.account.base.key
    const answer = { key: mine, encryptionKey: this.account.base.encryptionKey }
    if (await this._mine(asked.key)) return null
    if (asked.account) {
      if (b4a.equals(asked.account, mine)) return null
      if (!(await this._original()) && b4a.compare(asked.account, mine) < 0) return null
    }
    const current = await this.account.view.get('@capy/devices', { key: asked.key })
    if (current && asked.at < current.at) return null
    if (current && asked.at === current.at) return current.removed ? null : answer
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

  async _mine(key) {
    const names = await this._places()
    names.add(await this._mergeAt())
    for (const name of names) {
      if (name === this.account.location) {
        if (b4a.equals(this.account.base.local.key, key)) return true
        continue
      }
      if (!this.account._writers.has(name)) {
        this.account._writers.set(name, await localKeyOf(this._storeAt(name)))
      }
      if (b4a.equals(this.account._writers.get(name), key)) return true
    }
    return false
  }

  async _places() {
    const names = new Set([''])
    for (let i = 0; i < this.account._pointer.length; i++) {
      names.add((await this.account._pointer.get(i)).name)
    }
    return names
  }

  // same merge place at every start until one finishes: a random one left a DHT request each
  async _mergeAt() {
    let done = 0
    for (const name of await this._places()) if (name.startsWith('account-merge-')) done++
    return 'account-merge-' + done
  }

  async _original() {
    const devices = await this.account.view.find('@capy/devices', {}).toArray()
    return devices.some((device) => device.origin === 'created')
  }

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
      await base.ready()
      await base.close()
      await this.account._pointer.append({ name: location, from: leaving })
      this.account.emit('moved')
    }
    merging().catch(noop)
  }

  async _import(location) {
    const old = this._makeBase(this._storeAt(location))
    await old.ready()
    const records = []
    for (const room of await old.view.find('@capy/rooms', {}).toArray()) {
      const here = await this.account.view.get('@capy/rooms', { id: room.id })
      const entry = here ? roomprefs.imported(here, room) : room
      if (entry) records.push(Dispatch.encode('@capy/add-room', entry))
    }
    for (const gone of await old.view.find('@capy/forgotten-rooms', {}).toArray()) {
      records.push(Dispatch.encode('@capy/forget-room', gone))
    }
    const profile = await old.view.get('@capy/profiles', { key: this.account.identity.key })
    const here = await this.account.view.get('@capy/profiles', { key: this.account.identity.key })
    if (profile && !(here && here.at >= profile.at)) {
      records.push(Dispatch.encode('@capy/set-profile', profile))
    }
    for (const contact of await old.view.find('@capy/contacts', {}).toArray()) {
      const current = await this.account.view.get('@capy/contacts', { key: contact.key })
      if (current && current.at >= contact.at) continue
      const record = { ...contact, by: this.account.identity.key }
      record.proof = this.account.identity.sign(signable.contact(this.account.hex, record))
      records.push(Dispatch.encode('@capy/set-contact', record))
    }
    for (const offer of await old.view.find('@capy/contact-offers', {}).toArray()) {
      const current = await this.account.view.get('@capy/contact-offers', { id: offer.id })
      if (current && current.at >= offer.at) continue
      const record = { ...offer, by: this.account.identity.key }
      record.proof = this.account.identity.sign(signable.contactOffer(this.account.hex, record))
      records.push(Dispatch.encode('@capy/set-contact-offer', record))
    }
    for (const add of await old.view.find('@capy/contact-adds', {}).toArray()) {
      const current = await this.account.view.get('@capy/contact-adds', add)
      if (current && current.at >= add.at) continue
      const record = { ...add, by: this.account.identity.key }
      record.proof = this.account.identity.sign(signable.contactAdd(this.account.hex, record))
      records.push(Dispatch.encode('@capy/set-contact-add', record))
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
