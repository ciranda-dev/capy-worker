const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const { entryName, platformOf, typeOf } = require('./devices')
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
const { historyOf } = require('./watchhistory')
const { WordsSend, WordsIn, sameDevice } = require('./wordsend')
const logged = require('./logged')
const { revocationsOf, signedIn } = require('./lineage')
const { record, nextAt } = require('./checks')
const { isWriter } = require('./keybox')
const { signable, sameLineage, verifyDevice } = require('./identity')
const { qrOf } = require('./qr')
const { isSecure } = require('./blind')
const { partsOf } = require('./account-view')
const { noop, settles } = require('./account-store')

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
      admit: async (asked) => {
        const added = await this._admit(asked)
        if (link.wordsToo) this._sendWordsTo(asked.writer)
        return added
      },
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

  answerDeviceLink(accept, { words = false } = {}) {
    const link = this.account._deviceLink
    if (!link) throw new Error('No device is waiting to be added')
    if (accept !== true) return link.decline()
    if (words === true && (!this.account.identity?.words || !this.account.readWords)) {
      throw new Error('The words aren’t on this device')
    }
    link.wordsToo = words === true
    link.accept()
  }

  _sendWordsTo(writer) {
    const device = b4a.toString(writer, 'hex')
    this.sendWords(device).catch((err) => {
      logged('words')(err)
      const running = this.account._wordsSend
      if (running && !running.ended && b4a.toString(running.to, 'hex') === device) return
      const failed = { state: 'failed', device, why: err.message, expires: 0, slow: false }
      this.account.emit('words-send', failed)
    })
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

  async _keptWatch({ device, writer }) {
    await this.account.base.update() // a removal another device made, as far as this one has it
    const entry = await this.account.view.get('@capy/devices', { key: writer })
    const kind = await this.account.view.get('@capy/device-keys', { writer })
    const revoked = await revocationsOf(this.account.view)
    const own =
      entry &&
      !entry.removed &&
      typeOf(entry.platform) === 'Watch' &&
      kind?.lineage &&
      !revoked.some((one) => b4a.equals(one.lineage, kind.lineage)) &&
      verifyDevice(kind.lineage, this.account.identity.key, device)
    if (!own) throw new Error('That watch isn’t on your account')
    return {
      key: this.account.base.key,
      encryptionKey: this.account.base.encryptionKey,
      lineage: kind.lineage,
      at: entry.at
    }
  }

  // again: for a watch already linked, from any device of the account, to add it to the rooms joined since
  createWatchLink(code, { again = false } = {}) {
    if (!again && !this.account.bootstrap) throw new Error(NOT_WORDS)
    if (!this.account.base.writable) throw new Error('Still waiting for your other devices')
    const running = this.account._watchLink
    // the app links again by itself: never over a link the person is in
    if (again && running && !running.ended && !running.kept) {
      throw new Error('A watch is being added')
    }
    const { nameplate, secret } = watchCodeOf(code)
    if (this.account._watchLink) this.account._watchLink.close().catch(noop)
    const own = this.account.devices._ownLabel()
    const link = new WatchLink(new LinkChannel(this.account.swarm), {
      nameplate,
      secret,
      identity: this.account.identity.key,
      label: { name: own.name, platform: own.platform, code: own.code },
      admit: (asked) => this._admit(asked),
      kept: again ? (asked) => this._keptWatch(asked) : null,
      rooms: () => this._watchRooms(),
      addWriters: (list, sent, watch) => this._addWatchWriters(list, sent, watch),
      history: (entry, before, limit) => this._watchHistory(link, entry.id, before, limit)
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
    for (const [id, { room }] of this.account._opened()) {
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

  async _watchHistory(link, id, before, limit) {
    const reading = historyOf(this.account._live.get(id)?.room, before, limit)
    // a view waiting for a block no peer sends must not hold the other rooms
    if (!(await settles(reading))) throw new Error('its messages can’t be read yet')
    const batch = await reading
    const watch = await this.account.view.get('@capy/devices', { key: link.watch.writer })
    if (watch && !watch.removed) return batch
    link.cancel() // removed since it was added: it gets no more keys
    return null
  }

  async _addWatchWriters(list, sent, { lineage, writer, again = false }) {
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
        (await signedIn(room.base.view, proof, join, this.account.identity.key))
      const there = own && (await isWriter(room.base, key))
      if (!own || (there ? !again : !room.base.writable)) {
        statuses.push(STATUS.refused)
        heads.push(NO_HEAD)
        continue
      }
      if (there) {
        // linked again: its writer from a link whose answer may never have reached it
        statuses.push(STATUS.added)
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

  async sendWords(key) {
    if (!this.account.identity?.words || !this.account.readWords) {
      throw new Error('The words aren’t on this device')
    }
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) {
      throw new Error('key must be a device key')
    }
    const to = b4a.from(key, 'hex')
    const from = this.account.base.local.key
    if (b4a.equals(to, from)) throw new Error('That is this device')
    await this.account.base.update()
    const entry = await this.account.view.get('@capy/devices', { key: to })
    if (!entry || entry.removed) throw new Error('No such device')
    if (typeOf(platformOf(entry.platform)) === 'Watch') {
      throw new Error('A watch doesn’t keep the 24 words')
    }
    const kind = await this.account.view.get('@capy/device-keys', { writer: to })
    if (kind?.words) throw new Error('That device keeps your 24 words already')
    if (!kind?.lineage) throw new Error('Capy doesn’t know that device’s key yet. Try again soon.')
    const { name, platform, code } = await this.account.devices._labelOf(entry)
    this.account._wordsSend?.cancel()
    const send = new WordsSend(this.account.swarm, {
      secret: this.account.identity.pairingSecret,
      to,
      from,
      label: { name, platform, code },
      offer: (hash, nonce) =>
        this.account.identity.sign(
          signable.wordsOffer(this.account.hex, { nonce, to, from, hash })
        ),
      check: (hash, nonce, proof) => this._readyFrom(to, hash, nonce, proof),
      words: () => this.account.readWords()
    })
    send.on('state', (view) => {
      if (this.account._wordsSend === send) this.account.emit('words-send', view)
    })
    this.account._wordsSend = send
    this.account.emit('words-send', send.view())
    return send.view()
  }

  wordsSendState() {
    const send = this.account._wordsSend
    return send && !send.ended ? send.view() : null
  }

  cancelWordsSend() {
    this.account._wordsSend?.cancel()
  }

  // the kept message can be lost as that device signs in again; its record says it all the same
  async _syncWordsSend() {
    const send = this.account._wordsSend
    if (send?.state !== 'sending') return
    const kind = await this.account.view.get('@capy/device-keys', { writer: send.to })
    if (kind?.words) send.kept()
  }

  // only the named device's own key can sign this handshake, the one these words go over
  async _readyFrom(to, hash, nonce, proof) {
    const data = signable.wordsReady(this.account.hex, { nonce, writer: to, hash })
    if (!(await signedIn(this.account.view, proof, data, this.account.identity.key))) return false
    const entry = await this.account.view.get('@capy/devices', { key: to })
    const kind = await this.account.view.get('@capy/device-keys', { writer: to })
    if (!entry || entry.removed || kind?.words || !kind?.lineage) return false
    return sameDevice(proof, data, kind.lineage)
  }

  _receiveWords() {
    const { identity, takeWords } = this.account
    if (!identity || identity.words || !takeWords) return null
    const me = this.account.base.local.key
    const wordsIn = new WordsIn(this.account.swarm, {
      secret: this.account.identity.pairingSecret,
      me,
      checkOffer: (hash, offer) => this._offerFrom(hash, offer),
      ready: (hash, nonce) =>
        this.account.identity.sign(
          signable.wordsReady(this.account.hex, { nonce, writer: me, hash })
        ),
      take: (words) => this.account.takeWords(words)
    })
    wordsIn.on('state', (view) => this.account.emit('words-offer', view))
    wordsIn.on('taken', (words) => this.account.emit('words-kept', words))
    return wordsIn
  }

  async _offerFrom(hash, { nonce, to, from, proof }) {
    await this.account.base.update()
    const data = signable.wordsOffer(this.account.hex, { nonce, to, from, hash })
    if (!(await signedIn(this.account.view, proof, data, this.account.identity.key))) return null
    const entry = await this.account.view.get('@capy/devices', { key: from })
    if (!entry || entry.removed) return null
    const kind = await this.account.view.get('@capy/device-keys', { writer: from })
    if (kind && !kind.words) return null
    for (const one of await this.account.view.find('@capy/device-keys', {}).toArray()) {
      if (one.lineage && sameDevice(proof, data, one.lineage)) return null
    }
    const { name, platform, code } = await this.account.devices._labelOf(entry)
    return { name, platform, code }
  }

  wordsOfferState() {
    return this.account._wordsIn ? this.account._wordsIn.view() : null
  }

  answerWordsOffer(accept, id = null) {
    if (!this.account._wordsIn) throw new Error('No words are waiting for this device')
    if (accept === true) this.account._wordsIn.accept(id)
    else this.account._wordsIn.decline()
  }

  async lineages() {
    const all = []
    for (const one of await this.account.view.find('@capy/device-keys', {}).toArray()) {
      if (one.lineage) all.push(one.lineage)
    }
    for (const one of await revocationsOf(this.account.view)) all.push(one.lineage)
    return all
  }

  // a linked device that took the words says so again, now as one that keeps them
  async _sayWords() {
    if (!this.account.identity.words || !this.account.base.canWrite) return
    const current = await this.account.view.get('@capy/device-keys', {
      writer: this.account.base.local.key
    })
    if (current?.words) return
    const record = {
      writer: this.account.base.local.key,
      key: this.account.identity.key,
      lineage: null,
      words: true,
      by: null,
      at: nextAt(current)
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
