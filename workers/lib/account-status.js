const { performance } = require('perf_hooks')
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

const READ_DELAY = 1000
const DELIVER_EVERY = 3000
const STATUSES = ['active', 'away', 'busy', 'invisible']
const MAX_TIMER = 2 ** 31 - 1 // setTimeout's longest wait (2^31 - 1 ms)

module.exports = class AccountStatus {
  constructor(account) {
    this.account = account
  }

  markRead(roomId, until) {
    if (typeof until !== 'string') throw new Error('until must be a message id')
    const live = this.account.roomOpen._liveOf(roomId)
    if (roomprefs.isMessageId(until)) {
      this.setRoomPrefs(roomId, { read: until }).catch(logged('room read'))
    }
    if (!this.account.privacy.readReceipts || !this.account.identity || until <= live.read) return
    live.read = until
    this._sayRead(live)
  }

  // no Seen while hidden: it would say you're here right now
  _sayRead(live) {
    if (live.readTimer || !this.account.showsOnline || live.read <= live.readSaid) return
    live.readTimer = setTimeout(() => {
      live.readTimer = null
      if (this.account.closing || !live.room.base.canWrite) return
      if (!this.account.showsOnline) return
      live.readSaid = live.read
      live.room.people.setReceipt(live.read).catch(noop)
    }, READ_DELAY)
  }

  setPrivacy(privacy) {
    const downloads = this.account.privacy.downloads
    this.account.privacy = privacyOf(privacy)
    if (this.account.privacy.downloads !== downloads) {
      for (const known of this.account._incoming.values()) closeIncoming(known)
      this.account._incoming.clear()
      for (const live of this.account._live.values()) live.room.fetches.clear()
    }
    this._shownChanged()
  }

  _shownChanged() {
    const visible = this.account.showsOnline
    const meeting = this.account.inMeeting
    for (const live of this.account._live.values()) {
      const shown = {
        visible,
        status: this.account.statusSaid,
        meeting: !live.room.secure && meeting
      }
      live.presence.hellos.setShown(shown)
      if (visible) this._sayRead(live)
      live.push()
    }
  }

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

  async _listed(id, forgotten) {
    if (this.account._spaces.has(id) || forgotten.has(id)) return null
    const item = await this.account.view.get('@capy/rooms', { id })
    return item && !deviceOnly(item) ? item : null
  }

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

  _statusChanged() {
    this._meetingChanged()
    this._statusTimer()
  }

  setCalendarBusy(busy) {
    if (busy === this.account.calendarBusy) return
    this.account.calendarBusy = busy
    this._meetingChanged()
  }

  _meetingChanged() {
    const now = this.account.statusNow
    this._shownChanged()
    const until = now === 'active' ? 0 : this.account.status.until
    this.account.emit('status', { status: now, until, now, meeting: this.account.inMeeting })
  }

  _clearsTimer() {
    clearTimeout(this.account.clearsTimer)
    this.account.clearsTimer = null
    const profile = this.account.profile
    if (!profile?.clears) return
    this.account.clearsTimer = setTimeout(
      () => {
        this.account.clearsTimer = null
        if (this.account.closing || this.account.profile !== profile) return
        if (Date.now() < profile.clears) return this._clearsTimer()
        // at the time it clears, so each device writes the same record and any later edit wins
        this.account.roomList
          .setProfile((latest) =>
            latest === profile
              ? { status: '', clears: 0, at: Math.max(profile.at + 1, profile.clears) }
              : null
          )
          .catch(logged('status clears'))
          .then(() => this.account.emit('profile', this.account.profile))
      },
      Math.min(Math.max(profile.clears - Date.now(), 0) + 10, MAX_TIMER)
    )
    this.account.clearsTimer.unref()
  }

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
        this._statusChanged()
      },
      Math.min(wait + 10, MAX_TIMER)
    )
    this.account.statusTimer.unref()
  }

  _noteDelivered(live, latest) {
    if (!this.account.identity || live.room.secure || !this.account.showsOnline) return
    let until = ''
    for (let i = latest.length - 1; i >= 0 && !until; i--) {
      if (latest[i].id <= live.deliverWritten) break
      if (this._deliverable(latest[i], live.room)) until = latest[i].id
    }
    if (!until || until <= live.deliverWritten) return
    live.deliver = until
    this._writeDelivered(live)
  }

  _deliverable(message, room) {
    if (message.locked || message.deleted) return false
    if (isLineOf(message.info)) return false
    return !toView(message, room, this.account.me).mine
  }

  _writeDelivered(live) {
    if (this.account.closing || live.leaving || live.erasing || !live.room.base.canWrite) return
    if (!this.account.showsOnline) return
    const wait = DELIVER_EVERY - (performance.now() - live.deliverAt)
    if (wait > 0) {
      if (live.deliverTimer) return
      live.deliverTimer = setTimeout(() => {
        live.deliverTimer = null
        this._writeDelivered(live)
      }, wait)
      return
    }
    const until = live.deliver
    live.deliverAt = performance.now()
    live.deliverWritten = until
    live.room.people.setDelivered(until).catch(() => {
      if (live.deliverWritten === until) live.deliverWritten = ''
    })
  }
}

function isLineOf(info) {
  return (
    typeof info.left === 'string' ||
    typeof info.renamed === 'string' ||
    typeof info.pictured === 'string' ||
    typeof info.asking === 'string' ||
    typeof info.ruled === 'string' ||
    typeof info.joined === 'string' ||
    typeof info.banned === 'string'
  )
}
