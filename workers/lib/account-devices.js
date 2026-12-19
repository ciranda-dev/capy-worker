const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const Room = require('./room')
const { deviceCode, deviceLabel, entryName, nicknameOf, removalOf } = require('./devices')
const { revocationOf } = require('./lineage')
const { record, nextAt } = require('./checks')
const { cleanName } = require('./limits')
const { signable } = require('./identity')
const { LEAVE_WAIT, noop } = require('./account-store')
const { partsOf } = require('./account-view')

module.exports = class AccountDevices {
  constructor(account) {
    this.account = account
  }

  async _removedHere() {
    const mine = await this.account.view.get('@capy/devices', { key: this.account.base.local.key })
    if (mine?.removed) return true
    if (!this.account.identity || this.account.identity.words) return false
    const key = { key: this.account.identity.key, device: this.account.base.local.key }
    return !!(await this.account.view.get('@capy/revocations', key))
  }

  async removedInfo() {
    const device = this.account.base.local.key
    const entry = await this.account.view.get('@capy/removed-by', { device })
    const by = entry && (await this.account.view.get('@capy/devices', { key: entry.by }))
    const revoked = await this.account.view.get('@capy/revocations', {
      key: this.account.identity.key,
      device
    })
    const label = by ? await this._labelOf(by) : null
    return {
      by: label ? label.name : null,
      byLabel: label ? partsOf(label) : null,
      at: revoked ? revoked.at : Date.now()
    }
  }

  async deviceNames() {
    const names = new Set()
    for (const device of await this.account.view.find('@capy/devices', {}).toArray()) {
      names.add(device.name)
    }
    for (const name of (await this._nicknames()).values()) names.add(name)
    return [...names]
  }

  async _nicknameOf(key) {
    const named = await this.account.view.get('@capy/device-names', { device: key })
    return named ? named.name : ''
  }

  async _nicknames() {
    const names = new Map()
    for (const one of await this.account.view.find('@capy/device-names', {}).toArray()) {
      if (one.name) names.set(b4a.toString(one.device, 'hex'), one.name)
    }
    return names
  }

  async _labelOf(entry, names = null) {
    const hex = b4a.toString(entry.key, 'hex')
    const nickname = names ? names.get(hex) || '' : await this._nicknameOf(entry.key)
    const platform = cleanName(entry.platform)
    return {
      name: deviceLabel({ key: entry.key, platform, nickname }),
      platform,
      code: deviceCode(entry.key),
      nickname
    }
  }

  _ownLabel() {
    const key = this.account.base.local.key
    const { platform } = this.account.device
    return { name: deviceLabel({ key, platform }), platform, code: deviceCode(key), nickname: '' }
  }

  async _seen() {
    const key = this.account.base.local.key
    const current = await this.account.view.get('@capy/devices', { key })
    if (current?.removed) return
    const now = Date.now()
    const platform = this.account.device.platform || current?.platform || ''
    const name = entryName({ key, platform, nickname: await this._nicknameOf(key) })
    let record = current ? { ...current, seen: now } : null
    if (!record) {
      record = { key, name, platform, origin: this.account.origin, at: now, seen: now }
      record.proof = this.account.identity.sign(signable.device(record))
    } else if (current.name !== name || current.platform !== platform) {
      record = { ...record, name, platform }
      record.proof = this.account.identity.sign(signable.device(record))
    }
    if (this.account.closing || !this.account.base.canWrite) return
    try {
      await this.account.base.append(Dispatch.encode('@capy/set-device', record))
    } catch (err) {
      // Autobase waits for an update in flight first, which may be the one that removes it
      if (this.account.base.canWrite) throw err
    }
  }

  async getDevices() {
    const local = this.account.base.local.key
    const devices = await this.account.view.find('@capy/devices', {}).toArray()
    const keys = new Map()
    for (const one of await this.account.view.find('@capy/device-keys', {}).toArray()) {
      keys.set(b4a.toString(one.writer, 'hex'), one)
    }
    const nicknames = await this._nicknames()
    const labels = new Map()
    for (const device of devices) {
      labels.set(b4a.toString(device.key, 'hex'), await this._labelOf(device, nicknames))
    }
    return devices
      .filter((device) => !device.removed)
      .map(({ key, origin, at, seen }) => {
        const hex = b4a.toString(key, 'hex')
        const me = b4a.equals(key, local)
        const opened = origin === 'created' || origin === 'started' || seen > at
        const kind = keys.get(hex) || null
        const words = kind ? kind.words : true
        const from = kind?.by && !b4a.equals(kind.by, key) ? b4a.toString(kind.by, 'hex') : null
        const adder = from ? labels.get(from) || null : null
        const linked = !!kind?.lineage
        const current = !!kind
        const since = kind ? kind.at : null
        const { name, platform, code, nickname } = labels.get(hex)
        return {
          key: hex,
          name,
          platform,
          code,
          nickname,
          at,
          seen,
          opened,
          me,
          words,
          linked,
          by: adder ? adder.name : null,
          byLabel: adder ? partsOf(adder) : null,
          current,
          since
        }
      })
      .sort((a, b) => a.at - b.at)
  }

  async removeDevice(key) {
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) {
      throw new Error('key must be a device key')
    }
    if (!this.account.identity) throw new Error('Devices need an identity')
    const device = b4a.from(key, 'hex')
    if (b4a.equals(device, this.account.base.local.key)) {
      throw new Error('That is this device: log out instead')
    }
    const record = await this.account.view.get('@capy/devices', { key: device })
    if (!record || record.removed) throw new Error('No such device')
    await this._remove(device, record.at)
  }

  async renameDevice(key, name) {
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) {
      throw new Error('key must be a device key')
    }
    if (!this.account.identity) throw new Error('Devices need an identity')
    const nickname = nicknameOf(name)
    if (!this.account.base.writable) throw new Error('Still waiting for your other devices')
    const device = b4a.from(key, 'hex')
    const current = await this.account.view.get('@capy/devices', { key: device })
    if (!current || current.removed) throw new Error('No such device')
    const named = await this.account.view.get('@capy/device-names', { device })
    if ((named ? named.name : '') === nickname) return
    const record = { device, key: this.account.identity.key, name: nickname, at: nextAt(named) }
    record.proof = this.account.identity.sign(signable.deviceName(this.account.hex, record))
    const { removed, ...kept } = current
    const entry = {
      ...kept,
      name: entryName({ key: device, platform: current.platform, nickname })
    }
    entry.proof = this.account.identity.sign(signable.device(entry))
    await this.account.base.append([
      Dispatch.encode('@capy/set-device-name', record),
      Dispatch.encode('@capy/set-device', entry)
    ])
  }

  async _remove(device, at, lineage = null) {
    const kind = lineage
      ? null
      : await this.account.view.get('@capy/device-keys', { writer: device })
    const known = lineage || kind?.lineage
    const revoked = known ? { device, lineage: known, at: Date.now() } : null
    const records = [
      Dispatch.encode(
        '@capy/remove-device',
        removalOf(this.account.identity, this.account.hex, device, at)
      )
    ]
    if (revoked) {
      const revocation = revocationOf(this.account.identity, this.account.hex, revoked)
      records.push(Dispatch.encode('@capy/revoke-device', revocation))
    }
    await this.account.base.append(records)
    await Promise.all(
      [...this.account._live.values()].map(async ({ room }) => {
        await room.members.removeDevice(device, at).catch(noop)
        if (revoked) {
          await room.members.revokeDevice(device, revoked.lineage, revoked.at).catch(noop)
        }
      })
    )
  }

  async leave() {
    if (this.account.identity.words) throw new Error('Only a linked device leaves')
    const mine = await this.account.view.get('@capy/devices', { key: this.account.base.local.key })
    await this._remove(this.account.base.local.key, mine.at, this.account.identity.lineage)
    await Room.flushed(this.account.base.local, LEAVE_WAIT)
    await Promise.all([...this.account._live.values()].map(({ room }) => room.flushed(LEAVE_WAIT)))
  }

  async removeUnopened({ olderThan = 0 } = {}) {
    if (!this.account.identity) throw new Error('Devices need an identity')
    const now = Date.now()
    let removed = 0
    for (const device of await this.getDevices()) {
      if (device.opened || device.me || now - device.at < olderThan) continue
      await this.removeDevice(device.key)
      removed++
    }
    return removed
  }

  async _retire() {
    await this.removeUnopened({ olderThan: this.account.unopenedFor })
  }
}
