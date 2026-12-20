const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const { entryName, platformOf } = require('./devices')
const { DeviceLink } = require('./link')
const {
  WatchLink,
  codeOf: watchCodeOf,
  STATUS,
  NO_HEAD,
  FLAGS,
  MAX_WRITERS
} = require('./watchlink')
const { LinkChannel } = require('./watchchannel')
const { revocationsOf, signedIn } = require('./lineage')
const { record } = require('./checks')
const { isWriter } = require('./keybox')
const { signable, sameLineage } = require('./identity')
const { qrOf } = require('./qr')
const { isSecure } = require('./blind')
const { partsOf } = require('./account-view')
const { noop } = require('./account-store')

const PIN_RESET_FOR = 10 * 60 * 1000
const NOT_WORDS = 'New devices are added from the device that keeps your 24 words'

module.exports = class AccountLinks {
  constructor(account) {
    this.account = account
  }

  createDeviceLink() {
    if (!this.account.identity || !this.account.identity.words || !this.account.bootstrap) {
      throw new Error(NOT_WORDS)
    }
    if (!this.account.base.writable) throw new Error('Still waiting for your other devices')
    if (this.account._deviceLink) {
      this.account._deviceLink.cancel()
      this.account._deviceLink.close().catch(noop)
    }
    const own = this.account.devices._ownLabel()
    const link = new DeviceLink(this.account.blind, this.account.swarm, {
      name: own.name,
      platform: own.platform,
      code: own.code,
      admit: (asked) => this._admit(asked),
      secrets: () => ({
        identity: this.account.identity.key,
        pairingSecret: this.account.identity.pairingSecret
      })
    })
    link.on('state', (view) => {
      if (this.account._deviceLink === link) this.account.emit('device-link', view)
    })
    this.account._deviceLink = link
    return { link: link.link, expires: link.expires, ...qrOf(link.link) }
  }

  deviceLinkState() {
    return this.account._deviceLink ? this.account._deviceLink.view() : null
  }

  answerDeviceLink(accept) {
    if (!this.account._deviceLink) throw new Error('No device is waiting to be added')
    if (accept === true) this.account._deviceLink.accept()
    else this.account._deviceLink.decline()
  }

  cancelDeviceLink() {
    this.account._deviceLink?.cancel()
  }

  async _admit({ device, writer, platform }) {
    if (b4a.equals(writer, this.account.base.local.key)) throw new Error('That is this device')
    const current = await this.account.view.get('@capy/devices', { key: writer })
    if (current && !current.removed) throw new Error('That device is already on your account')
    const lineage = await this.account.bootstrap(device, [
      this.account.identity.lineage,
      ...(await this.lineages())
    ])
    const at = Date.now()
    const kept = platformOf(platform)
    const entry = {
      key: writer,
      name: entryName({
        key: writer,
        platform: kept,
        nickname: await this.account.devices._nicknameOf(writer)
      }),
      platform: kept,
      origin: 'paired',
      at,
      seen: at
    }
    entry.proof = this.account.identity.sign(signable.device(entry))
    const kind = {
      writer,
      key: this.account.identity.key,
      lineage,
      words: false,
      by: this.account.base.local.key,
      at
    }
    kind.proof = this.account.identity.sign(signable.deviceKey(this.account.hex, kind))
    await this.account.base.append([
      Dispatch.encode('@capy/set-device', entry),
      Dispatch.encode('@capy/set-device-key', kind)
    ])
    return {
      key: this.account.base.key,
      encryptionKey: this.account.base.encryptionKey,
      lineage,
      at
    }
  }

  createWatchLink(code) {
    if (!this.account.bootstrap) throw new Error(NOT_WORDS)
    const { nameplate, secret } = watchCodeOf(code)
    if (this.account._watchLink) this.account._watchLink.close().catch(noop)
    const own = this.account.devices._ownLabel()
    const link = new WatchLink(new LinkChannel(this.account.swarm), {
      nameplate,
      secret,
      identity: this.account.identity.key,
      label: { name: own.name, platform: own.platform, code: own.code },
      admit: (asked) => this._admit(asked),
      rooms: () => this._watchRooms(),
      addWriters: (list, sent, watch) => this._addWatchWriters(list, sent, watch)
    })
    link.on('state', (view) => {
      if (this.account._watchLink === link) this.account.emit('watch-link', view)
    })
    this.account._watchLink = link
    link.start()
    return link.view()
  }

  watchLinkState() {
    return this.account._watchLink ? this.account._watchLink.view() : null
  }

  answerWatchLink(accept) {
    if (!this.account._watchLink) throw new Error('No watch is waiting to be added')
    if (accept === true) this.account._watchLink.accept()
    else this.account._watchLink.decline()
  }

  cancelWatchLink() {
    this.account._watchLink?.cancel()
  }

  async _watchRooms() {
    const rooms = []
    for (const [id, { room }] of this.account._live) {
      if (await isSecure(room)) continue
      const flags = (await this.account.roomList._mutedOnList(id)) ? FLAGS.muted : 0
      rooms.push({
        id,
        name: room.name,
        flags,
        data: await room.members.forWatch({ max: MAX_WRITERS })
      })
    }
    return rooms
      .filter((one) => one.data !== null)
      .map(({ data, ...one }) => ({ ...one, ...data }))
      .sort((a, b) => b.last - a.last)
  }

  async _addWatchWriters(list, sent, { lineage, writer }) {
    const statuses = []
    const heads = []
    const done = new Set()
    const filing = []
    for (const { room: place, key, proof } of list) {
      const entry = sent[place]
      const live = entry && this.account._live.get(entry.id)
      if (!entry || done.has(place)) {
        statuses.push(STATUS.refused)
        heads.push(NO_HEAD)
        continue
      }
      done.add(place)
      if (!live) {
        statuses.push(STATUS.gone)
        heads.push(NO_HEAD)
        continue
      }
      const room = live.room
      const join = signable.join(b4a.toString(entry.topic, 'hex'), { writer: key })
      const own =
        sameLineage(proof, join, lineage) &&
        (await signedIn(room.base.view, proof, join, this.account.identity.key)) &&
        !(await isWriter(room.base, key))
      if (!own) {
        statuses.push(STATUS.refused)
        heads.push(NO_HEAD)
        continue
      }
      // the watch links its first block here: no member orders that block before its writer
      const length = await room.members.addWriter(key, {
        identity: this.account.identity.key,
        proof
      })
      if (this.account.mirror) filing.push(this.account.mirror.fileWatchWriter(room, key))
      statuses.push(STATUS.added)
      heads.push({ key: room.base.local.key, length })
    }
    await Promise.all(filing)
    const current = await this.account.view.get('@capy/devices', { key: writer })
    if (!current.removed) {
      await this.account.base.append(
        Dispatch.encode('@capy/set-device', { ...current, seen: Date.now() })
      )
    }
    return { statuses, heads }
  }

  async lineages() {
    const all = []
    for (const one of await this.account.view.find('@capy/device-keys', {}).toArray()) {
      if (one.lineage) all.push(one.lineage)
    }
    for (const one of await revocationsOf(this.account.view)) all.push(one.lineage)
    return all
  }

  async _sayWords() {
    if (!this.account.identity.words || !this.account.base.canWrite) return
    if (await this.account.view.get('@capy/device-keys', { writer: this.account.base.local.key })) {
      return
    }
    const record = {
      writer: this.account.base.local.key,
      key: this.account.identity.key,
      lineage: null,
      words: true,
      by: null,
      at: Date.now()
    }
    record.proof = this.account.identity.sign(signable.deviceKey(this.account.hex, record))
    await this.account.base.append(Dispatch.encode('@capy/set-device-key', record))
  }

  async becomeLinked(lineage) {
    if (!this.account.identity.words) throw new Error('The words aren’t on this device')
    const writer = this.account.base.local.key
    const record = {
      writer,
      key: this.account.identity.key,
      lineage,
      words: false,
      by: writer,
      at: Date.now()
    }
    record.proof = this.account.identity.sign(signable.deviceKey(this.account.hex, record))
    await this.account.base.append(Dispatch.encode('@capy/set-device-key', record))
  }

  async askPinReset() {
    if (!this.account.base.writable) throw new Error('Still waiting for your other devices')
    const at = Date.now()
    const ask = {
      nonce: crypto.randomBytes(32),
      device: this.account.base.local.key,
      key: this.account.identity.key,
      at
    }
    ask.proof = this.account.identity.sign(signable.pinReset(this.account.hex, ask))
    await this.account.base.append(Dispatch.encode('@capy/ask-pin-reset', ask))
    this.account._pinAsk = { nonce: ask.nonce, at, expires: at + PIN_RESET_FOR }
    const devices = (await this.account.devices.getDevices()).filter(
      (device) => !device.me && device.current
    )
    const me = await this.account.devices._labelOf({
      key: this.account.base.local.key,
      platform: this.account.device.platform
    })
    return {
      expires: this.account._pinAsk.expires,
      devices: devices.map((device) => device.name),
      labels: devices.map(partsOf),
      name: me.name,
      label: partsOf(me)
    }
  }

  stopPinReset() {
    this.account._pinAsk = null
  }

  async approvePinReset(nonce) {
    if (typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce)) throw new Error('No such ask')
    const ask = await this.account.view.get('@capy/pin-resets', { nonce: b4a.from(nonce, 'hex') })
    if (!ask || ask.approved || b4a.equals(ask.device, this.account.base.local.key)) {
      throw new Error('No such ask')
    }
    if (Date.now() - ask.at >= PIN_RESET_FOR) throw new Error('That ask has expired')
    const approval = {
      nonce: ask.nonce,
      device: ask.device,
      key: this.account.identity.key,
      at: Date.now()
    }
    approval.proof = this.account.identity.sign(signable.pinApproval(this.account.hex, approval))
    await this.account.base.append(Dispatch.encode('@capy/approve-pin-reset', approval))
  }

  async getPinResets() {
    const now = Date.now()
    const listed = new Map(
      (await this.account.devices.getDevices()).map((device) => [device.key, device])
    )
    const asks = []
    for (const ask of await this.account.view.find('@capy/pin-resets', {}).toArray()) {
      if (ask.approved || b4a.equals(ask.device, this.account.base.local.key)) continue
      if (now - ask.at >= PIN_RESET_FOR || ask.at > now + PIN_RESET_FOR) continue
      const device = b4a.toString(ask.device, 'hex')
      if (!listed.has(device)) continue
      const { name, platform, code, nickname } = listed.get(device)
      asks.push({
        nonce: b4a.toString(ask.nonce, 'hex'),
        device,
        name,
        platform,
        code,
        nickname,
        at: ask.at,
        expires: ask.at + PIN_RESET_FOR
      })
    }
    return asks.sort((a, b) => a.at - b.at)
  }

  async _syncPinResets() {
    if (!this.account.identity) return
    const asks = await this.getPinResets()
    const json = JSON.stringify(asks)
    if (json !== this.account._pinResetsSent) {
      this.account._pinResetsSent = json
      this.account.emit('pin-resets', asks)
    }
    const mine = this.account._pinAsk
    if (!mine) return
    const ask = await this.account.view.get('@capy/pin-resets', { nonce: mine.nonce })
    if (!ask?.approved) return
    this.account._pinAsk = null
    if (Date.now() >= mine.expires) return
    const by = await this.account.view.get('@capy/devices', { key: ask.approved })
    this.account.emit('pin-reset-approved', { by: (await this.account.devices._labelOf(by)).name })
  }
}
