// Account's methods for read receipts, privacy, status, room prefs and delivery
const logged = require('./logged')
const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const { record } = require('./checks')
const { signable } = require('./identity')
const roomprefs = require('./roomprefs')
const { privacyOf } = require('./rules')
const { TIMED_STATUSES, deviceOnly, noop } = require('./account-store')
const { closeIncoming } = require('./incoming')
const { toView } = require('./account-view')

const READ_DELAY = 1000 // ms a read receipt waits for newer reads before it's written
const DELIVER_EVERY = 3000 // ms between the "this device has it" records
// The status you can pick, and the ones that last for a while. Nothing else makes one:
// since 1.0.11 Capy never says someone is Away by itself (it used to, after ten minutes
// without the computer, or when it locked or slept: that told others when you left). Invisible
// is your online status hidden for as long as it lasts (showsOnline): on the wire it is
// the hello that names nobody, never a word of its own
const STATUSES = ['active', 'away', 'busy', 'invisible']
const MAX_TIMER = 2 ** 31 - 1 // ms: the longest wait a timer takes

module.exports = class AccountStatus {
  constructor(account) {
    this.account = account
  }

  // The view has shown messages up to `until`. A receipt moves only forward, waits a moment
  // for newer reads, and isn't written at all with read receipts off
  markRead(roomId, until) {
    if (typeof until !== 'string') throw new Error('until must be a message id')
    const live = this.account.roomOpen._liveOf(roomId)
    // Read on every device of yours, whatever the receipts switch says: the list is yours
    if (roomprefs.isMessageId(until)) {
      this.setRoomPrefs(roomId, { read: until }).catch(logged('room read'))
    }
    if (!this.account.privacy.readReceipts || !this.account.identity || until <= live.read) return
    live.read = until
    this._sayRead(live)
  }

  // The receipt goes a moment after the read, with what was read meanwhile, and never while you're
  // hidden (Invisible, or online status off): a Seen appearing would say you're here right
  // now, which hiding exists to keep. What you read meanwhile is said once you show again
  // (_shownChanged), as the delivered records are
  _sayRead(live) {
    if (live.readTimer || !this.account.showsOnline || live.read <= live.readSaid) return
    live.readTimer = setTimeout(() => {
      live.readTimer = null
      // Nor in a room that doesn't let this device write (yet, or anymore: a ban, a removed
      // device, what it last wrote missing here), where the write would fail with nobody to tell
      if (this.account.closing || !live.room.base.canWrite) return
      if (!this.account.showsOnline) return // hidden since it was queued: said once you show again
      live.readSaid = live.read
      live.room.people.setReceipt(live.read).catch(noop)
    }, READ_DELAY)
  }

  setPrivacy(privacy) {
    const downloads = this.account.privacy.downloads
    this.account.privacy = privacyOf(privacy)
    // Download automatically changed: each message is decided again, and what is
    // coming in now stops, to be watched again as the switch says (the view asks again)
    if (this.account.privacy.downloads !== downloads) {
      for (const known of this.account._incoming.values()) closeIncoming(known)
      this.account._incoming.clear()
      for (const live of this.account._live.values()) live.room.fetches.clear()
    }
    this._shownChanged() // members (my online state) and receipts change with it
  }

  // Who sees you online, or the status they see, changed: each room says its hello again with
  // both, and what was held back while you were hidden (Seen, "has it") goes now
  _shownChanged() {
    const visible = this.account.showsOnline
    for (const live of this.account._live.values()) {
      live.presence.hellos.setShown({ visible, status: this.account.statusSaid })
      if (visible) this._sayRead(live)
      live.push()
    }
  }

  // A room pinned or not, muted or not, or read up to a message, on every device of yours.
  // It goes on the room's entry of the account's list (roomprefs.js), the changes asked while one
  // is being written going together in the next. A room on no list (a secure room, one this
  // identity left) keeps it on this device only, in the window's settings
  setRoomPrefs(roomId, { pinned, muted, read } = {}) {
    if (typeof roomId !== 'string') throw new Error('roomId must be a room id')
    for (const value of [pinned, muted]) {
      if (value !== undefined && typeof value !== 'boolean') {
        throw new Error('pinned and muted must be true or false')
      }
    }
    if (read !== undefined && !roomprefs.isMessageId(read)) {
      throw new Error('read must be a message id')
    }
    const wanted = this.account._prefs.get(roomId) || {}
    if (pinned !== undefined) wanted.pinned = pinned
    if (muted !== undefined) wanted.muted = muted
    if (read !== undefined && !(wanted.read >= read)) wanted.read = read
    this.account._prefs.set(roomId, wanted)
    return this.account._writePrefs()
  }

  async _flushPrefs() {
    const asked = [...this.account._prefs]
    this.account._prefs.clear()
    if (this.account.closing || !this.account.base.canWrite) return
    const by = b4a.toString(this.account.base.local.key, 'hex')
    const forgotten = await this.account._forgotten()
    const records = []
    for (const [id, wanted] of asked) {
      const item = await this._listed(id, forgotten)
      if (!item) continue
      const prefs = roomprefs.changed(roomprefs.prefsOf(item.info), wanted, { now: Date.now(), by })
      if (prefs) records.push(Dispatch.encode('@capy/add-room', roomprefs.entryOf(item, prefs)))
    }
    if (records.length > 0) await this.account.base.append(records)
  }

  // The first start with 15.13: what this device's window kept (pinned, the latest first; muted;
  // room id -> the newest message read) goes on the list only where the list has no word of its
  // own (roomprefs.migrated). False while this device can't write in the account yet, so the
  // window asks again next time
  async migrateRoomPrefs({ pinned = [], muted = [], lastRead = {} } = {}) {
    if (!roomprefs.isIdList(pinned) || !roomprefs.isIdList(muted)) {
      throw new Error('pinned and muted must be room ids')
    }
    if (lastRead === null || typeof lastRead !== 'object' || Array.isArray(lastRead)) {
      throw new Error('lastRead must map room ids to message ids')
    }
    if (this.account.closing || !this.account.base.canWrite) return false
    const by = b4a.toString(this.account.base.local.key, 'hex')
    const forgotten = await this.account._forgotten()
    const records = []
    for (const item of await this.account.view.find('@capy/rooms', {}).toArray()) {
      if (!(await this._listed(item.id, forgotten))) continue
      const rank = pinned.indexOf(item.id)
      const read = Object.hasOwn(lastRead, item.id) ? lastRead[item.id] : undefined
      const local = { pin: rank === -1 ? 0 : pinned.length - rank, mute: muted.includes(item.id) }
      if (roomprefs.isMessageId(read)) local.read = read
      const prefs = roomprefs.migrated(roomprefs.prefsOf(item.info), local, { now: Date.now(), by })
      if (prefs) records.push(Dispatch.encode('@capy/add-room', roomprefs.entryOf(item, prefs)))
    }
    if (records.length > 0) await this.account.base.append(records)
    return true
  }

  // A room's entry on the list, while it's yours on every device: not a secure room, not one
  // this identity left
  async _listed(id, forgotten) {
    if (this.account._spaces.has(id) || forgotten.has(id)) return null
    const item = await this.account.view.get('@capy/rooms', { id })
    return item && !deviceOnly(item) ? item : null
  }

  // The status you picked — 'active', 'away', 'busy' or 'invisible' — which stays
  // until you change it or until it ends. It goes in the account, so every device of yours
  // follows it, after a restart too: Invisible until you change it lasts until another pick
  async setStatus({ status, until = 0 }) {
    if (!STATUSES.includes(status)) {
      throw new Error('status must be one of ' + STATUSES.join(', '))
    }
    if (!Number.isSafeInteger(until) || until < 0) throw new Error('until must be a time in ms')
    if (!this.account.identity) throw new Error('A status needs an identity')
    const record = { key: this.account.identity.key, status, until, at: Date.now() }
    record.proof = this.account.identity.sign(signable.status(record))
    await this.account.base.append(Dispatch.encode('@capy/set-status', record))
  }

  // The status changed: every room says it in its hello again (Invisible hides you there,
  // _shownChanged), and the view hears it. The view gets the status that is on, so the picker
  // checks what others see: Active once an Away, Busy or Invisible ended, and for an older app's
  // 'auto'
  _statusChanged() {
    const now = this.account.statusNow
    this._shownChanged()
    const until = now === 'active' ? 0 : this.account.status.until
    this.account.emit('status', { status: now, until, now })
    this._statusTimer()
  }

  // A picked Away, Busy or Invisible that ends: the device goes back to Active
  _statusTimer() {
    clearTimeout(this.account.statusTimer)
    this.account.statusTimer = null
    const until = this.account.status.until
    if (!TIMED_STATUSES.includes(this.account.status.status) || !until) return
    const wait = until - Date.now()
    if (wait <= 0) return
    this.account.statusTimer = setTimeout(
      () => {
        this.account.statusTimer = null
        this._statusChanged() // a wait too long for a timer comes back here and waits again
      },
      Math.min(wait + 10, MAX_TIMER)
    )
    this.account.statusTimer.unref()
  }

  // This device has the room's messages up to the newest one it can read from someone
  // else: not one of yours (that says nothing of what others wrote), not a line only apply
  // writes, and not one still waiting for its key. The record is written at most every few
  // seconds (the first one right away), so a busy room doesn't write one per message. It
  // names a message and carries no time. It is not written in a secure room (which keeps
  // nothing but its chat), nor while you're hidden (online status off, or Invisible): the
  // record appearing says this device is online right now, which hiding exists to keep. What was
  // received meanwhile is said once you show again (_shownChanged refreshes)
  _noteDelivered(live, latest) {
    if (!this.account.identity || live.room.secure || !this.account.showsOnline) return
    let until = ''
    for (let i = latest.length - 1; i >= 0 && !until; i--) {
      if (latest[i].id <= live.deliverWritten) break // nothing older says anything new
      if (this._deliverable(latest[i], live.room)) until = latest[i].id
    }
    if (!until || until <= live.deliverWritten) return
    live.deliver = until
    this._writeDelivered(live)
  }

  // Whether a message is someone else's and this device can read it
  _deliverable(message, room) {
    if (message.locked || message.deleted) return false
    if (isLineOf(message.info)) return false
    return !toView(message, room, this.account.me).mine
  }

  // The record goes as soon as there is something new to say, and then not more than once
  // every DELIVER_EVERY, so a busy room doesn't fill the log with them. A room this device
  // can't write to yet (a join waiting to be let in) says nothing, and tries again at the
  // next refresh
  _writeDelivered(live) {
    if (this.account.closing || live.leaving || live.erasing || !live.room.base.canWrite) return
    if (!this.account.showsOnline) return // hidden since it was queued: nothing is said until it's back
    const wait = DELIVER_EVERY - (Date.now() - (live.deliverAt || 0))
    if (wait > 0) {
      if (live.deliverTimer) return
      live.deliverTimer = setTimeout(() => {
        live.deliverTimer = null
        this._writeDelivered(live)
      }, wait)
      return
    }
    const until = live.deliver
    live.deliverAt = Date.now()
    live.deliverWritten = until
    live.room.people.setDelivered(until).catch(() => {
      if (live.deliverWritten === until) live.deliverWritten = '' // it didn't go: say it again
    })
  }
}

// A line of the history only apply writes (someone left; the room renamed, 1.0.4; its
// picture changed, 1.0.8; Ask to join turned on or off, 1.0.20; the recording rule changed,
// 1.0.23), as the room keeps it and as the view gets it
function isLineOf(info) {
  return (
    typeof info.left === 'string' ||
    typeof info.renamed === 'string' ||
    typeof info.pictured === 'string' ||
    typeof info.asking === 'string' ||
    typeof info.ruled === 'string'
  )
}
