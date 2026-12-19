// Account's methods for your devices: their names and labels, when each was seen, removing one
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

  // This device's own entry on the list says another device removed it; or this device
  // has no words and the account revoked its lineage
  async _removedHere() {
    const mine = await this.account.view.get('@capy/devices', { key: this.account.base.local.key })
    if (mine?.removed) return true
    if (!this.account.identity || this.account.identity.words) return false
    const key = { key: this.account.identity.key, device: this.account.base.local.key }
    return !!(await this.account.view.get('@capy/revocations', key))
  }

  // Who removed this device and when, for the screen it shows then: { by, byLabel, at },
  // by the removing device's label (_labelOf; null when unknown). When: the revocation's time,
  // which its signer wrote; a removal alone says no time (its `at` is when the device came in), so
  // then it's when this device heard of it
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

  // Every name the account holds for a device, for a bug report to leave out (feedback.secretsOf):
  // the ones the entries carry (an entry from before 1.0.12 holds the computer's host name, a
  // removed device's too) and the ones the person gave them
  async deviceNames() {
    const names = new Set()
    for (const device of await this.account.view.find('@capy/devices', {}).toArray()) {
      names.add(device.name)
    }
    for (const name of (await this._nicknames()).values()) names.add(name)
    return [...names]
  }

  // The name the person gave the device whose writer here is `key` ('' for none)
  async _nicknameOf(key) {
    const named = await this.account.view.get('@capy/device-names', { device: key })
    return named ? named.name : ''
  }

  // Every name the person gave a device here: writer (hex) -> name
  async _nicknames() {
    const names = new Map()
    for (const one of await this.account.view.find('@capy/device-names', {}).toArray()) {
      if (one.name) names.set(b4a.toString(one.device, 'hex'), one.name)
    }
    return names
  }

  // What every screen calls a device on the list (devices.deviceLabel), from its entry:
  // { name, platform, code, nickname }, `name` its label as one line ("Mac · i1hp55", or "Work
  // laptop · i1hp55"), never the name its entry carries (one from before 1.0.12 holds the
  // computer's). `names` is _nicknames(), when the caller has it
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

  // This device's own label, without the name the person gave it: what a device that isn't on
  // the account yet (a link's) hears
  _ownLabel() {
    const key = this.account.base.local.key
    const { platform } = this.account.device
    return { name: deviceLabel({ key, platform }), platform, code: deviceCode(key), nickname: '' }
  }

  // This device on the list: the first time with how it came to the account, then when it
  // was last open
  async _seen() {
    const key = this.account.base.local.key
    const current = await this.account.view.get('@capy/devices', { key })
    if (current?.removed) return
    const now = Date.now()
    // Its name is its label (devices.entryName), or the name the person gave it. An entry
    // from before 1.0.12 holds the computer's own name (its host name): the first time 1.0.12
    // opens here it writes its own entry again with its label, signed as ever, so an app before
    // shows the label too. Once it matches, only `seen` changes, as before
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
    // Asked right before the append: the device may have been removed while the view was
    // read, and an append to a base it can't write in throws (it took a removed device's
    // reopen down); nor while what this device last wrote here is missing from it (lost.js)
    if (this.account.closing || !this.account.base.canWrite) return
    try {
      await this.account.base.append(Dispatch.encode('@capy/set-device', record))
    } catch (err) {
      // Autobase first waits for an update in flight, which may be the one that removes it
      if (this.account.base.canWrite) throw err
    }
  }

  // The devices this identity is logged in on, the first first: [{ key, name, platform, code,
  // nickname, at, seen, opened, me, words, linked, by, byLabel, current, since }]. name is
  // its label ("Mac · i1hp55", _labelOf), code the short code from its writer key and nickname the
  // name the person gave it ('' for none), which a window that translates puts together itself.
  // opened is false for a device that was let in and never wrote here itself (it never came, or
  // started fresh instead). words, whether it keeps the 24 words (its own device-key record says
  // so; a device with none, from before 1.0.12, has them by construction); linked, whether the
  // words device linked it (a lineage of its own); by, the label of the device that added it, when
  // known (byLabel its { platform, code, nickname }); current, whether it wrote a device-key record
  // (a 1.0.12 device, which a removal signs out and erases)
  async getDevices() {
    const local = this.account.base.local.key
    const devices = await this.account.view.find('@capy/devices', {}).toArray()
    const keys = new Map()
    for (const one of await this.account.view.find('@capy/device-keys', {}).toArray()) {
      keys.set(b4a.toString(one.writer, 'hex'), one)
    }
    // Each by its label (_labelOf), never the name its entry carries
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
        const since = kind ? kind.at : null // when it said what it is (a sign-in with the words)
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

  // Removes another device of yours: from the account and from every room open here, where its
  // writers stop being writers. What it already has stays with it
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

  // Gives a device of yours a name of its own (Settings → Devices → Rename), or takes it
  // off with '', from any of your devices, this one included: the record that names it, signed
  // for this account (devices.applyDeviceName), and its entry again with that name (or its label
  // when it's taken off), which an app before 1.0.12 shows as it is. Every 1.0.12 device shows it
  // with the code: "Work laptop · i1hp55"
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

  // A device's removal (the device as it came in at `at`: if it comes back, it's anew) and, for a
  // device with a lineage of its own (linked from the words device), that lineage revoked:
  // in the account and in every room open here, whether or not the device has a writer there
  // (lineage.js). A room that opens later gets both from the account (roomOpen._claim)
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

  // (c9): a linked device that logs out leaves the account for good: it removes itself,
  // and its lineage is revoked everywhere, before the session erases what it kept. Its key goes
  // with it, so it could never come back as the same device
  async leave() {
    if (this.account.identity.words) throw new Error('Only a linked device leaves')
    // (a removed device never leaves: the session erases it without asking, logout's removed)
    const mine = await this.account.view.get('@capy/devices', { key: this.account.base.local.key })
    await this._remove(this.account.base.local.key, mine.at, this.account.identity.lineage)
    // The others online get it before what this device kept is erased (as a leave does)
    await Room.flushed(this.account.base.local, LEAVE_WAIT)
    await Promise.all([...this.account._live.values()].map(({ room }) => room.flushed(LEAVE_WAIT)))
  }

  // Removes the devices that were let in and never opened the account, in one go, how
  // many. Never this device, and never one that wrote: the ones on the list as "Let in, not
  // opened yet", which are leftovers of asks that were answered after their device had gone.
  // olderThan: only those let in at least that many ms ago (_retire)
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

  // At every start and with every note of being open: a device let in a day ago or more
  // that never opened the account goes off the list by itself. Nothing of the account ever came
  // from it, so nothing goes with it: it is an ask answered after its app had gone (a second
  // Capy on this computer that started and quit while this one was off, a crash), or a restore
  // that went on without the answer. If that store asks again, it's let in anew (a newer `at`)
  // and listed once it opens. Lists made wrong before 1.0.8 clean up the same way
  // (a device removed meanwhile can't append: the callers let that go)
  async _retire() {
    await this.removeUnopened({ olderThan: this.account.unopenedFor })
  }
}
