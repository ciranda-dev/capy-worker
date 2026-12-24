const debounce = require('debounceify')
const logged = require('./logged')
const idEnc = require('hypercore-id-encoding')
const Dispatch = require('../../spec/dispatch')
const Room = require('./room')
const { revocationsOf } = require('./lineage')
const { directOnly } = require('./drives')
const { KeyStore } = require('./shred')
const { Cleared } = require('./cleared')
const { Refusals } = require('./refusals')
const { PreKeys } = require('./keybox')
const { photoUrl } = require('./trust')
const roomprefs = require('./roomprefs')
const path = require('path')
const { KEEPS_NOTHING, REMOVED } = require('./account-call')
const { noop, OPEN_FOR } = require('./account-store')

const UNLOCK_BATCH = 100
const SECURE_KEYS = 'message-keys.json'
const MUTED = 'You’re muted in this room'
const TICK = 1000

module.exports = class AccountRoomOpen {
  constructor(account) {
    this.account = account
  }

  _newRoom(id, opts, space = null) {
    const store = space ? space.store.session() : this.account.opener._roomStore(id)
    const net = space ? space.net : null
    const files = this._filesOf(id)
    const keys = new KeyStore(space ? path.join(space.dir, SECURE_KEYS) : files.keys)
    const prekeys = space ? null : new PreKeys(files.prekeys)
    const cleared = new Cleared(space ? null : files.cleared)
    const hidden = new Cleared(space ? null : files.hidden)
    const dismissed = new Cleared(space ? null : files.reports)
    const refusals = new Refusals(space ? null : files.refused)
    const room = new Room(store, this.account.swarm, {
      ...opts,
      info: roomprefs.withoutPrefs(opts.info),
      elsewhere: (id) => this._usedElsewhere(room, id),
      net,
      identity: this.account.identity,
      wakeup: space ? null : this.account.wakeup,
      keys,
      prekeys,
      cleared,
      hidden,
      dismissed,
      refusals,
      big: space ? null : this.account.bigFiles,
      filesLink: directOnly({
        swarm: this.account.swarm,
        relayed: this.account.relayed || undefined
      }),
      onfreed: (bytes) => this.account.reclaim?.soon(bytes),
      admits: (identity) => this.account._admits(room.base.key, identity)
    })
    if (space) space.room = room
    return room
  }

  _usedElsewhere(room, id) {
    return Room.usedElsewhere([...this.account.rooms.values()], room, this.account.base, id)
  }

  _filesOf(id) {
    return {
      keys: this.account.keysDir ? path.join(this.account.keysDir, id + '.json') : null,
      prekeys: this.account.keysDir ? path.join(this.account.keysDir, id + '.prekeys.json') : null,
      cleared: this.account.clearedDir ? path.join(this.account.clearedDir, id + '.json') : null,
      hidden: this.account.clearedDir
        ? path.join(this.account.clearedDir, id + '.previews.json')
        : null,
      reports: this.account.clearedDir
        ? path.join(this.account.clearedDir, id + '.reports.json')
        : null,
      refused: this.account.clearedDir
        ? path.join(this.account.clearedDir, id + '.refused.json')
        : null,
      versions: this.account.clearedDir
        ? path.join(this.account.clearedDir, id + '.versions.json')
        : null
    }
  }

  async _addToList(id, room) {
    await this.account.base.append(
      Dispatch.encode('@capy/add-room', {
        id,
        name: room.name,
        invite: room.invite,
        info: room.info
      })
    )
  }

  _openRoom(id, room) {
    const opening = this._openNow(id, room)
    // shown as stalled, never made live early: the ban and revoke reads decide who may come in
    let since = 0
    let timer = null
    // a wait for a member to let this device in is no stall: the time counts once let in
    const tick = () => {
      since = room.awaitingWriter ? 0 : since + TICK
      const stalls = since >= OPEN_FOR
      if (stalls !== this.account._stalled.has(id)) {
        this.account._stalled[stalls ? 'add' : 'delete'](id)
        this.account.emit('update')
      }
      timer = setTimeout(tick, TICK)
      timer.unref()
    }
    // only a room with blocks here or joined from here is shown as stalled
    if (this.account._here.has(id)) {
      timer = setTimeout(tick, TICK)
      timer.unref()
    }
    const done = () => {
      clearTimeout(timer)
      if (this.account._stalled.delete(id)) this.account.emit('update')
      this.account._opening.delete(id)
    }
    this.account._opening.set(id, opening)
    opening.then(done, done)
    return opening
  }

  async _openNow(id, room) {
    this.account.rooms.set(id, room)
    try {
      await room.ready()
    } catch (err) {
      this.account.rooms.delete(id)
      throw err
    }
    if (this.account.mirror) await this.account.mirror.addRoom(room)
    this.account.comments._sweep(room).catch(logged('voice comments'))
    room.on('posted', (messageId, index) =>
      this.account.roomList
        ._wake(id, 'message')
        .catch(logged('push'))
        .then(() => this.account.roomList._wake(id, 'watch', { id: messageId, index }))
        .catch(logged('push'))
    )
    const live = {
      room,
      push: null,
      presence: null,
      sent: new Set(),
      members: null,
      receipts: null,
      delivered: null,
      pins: null,
      reactions: null,
      oldest: null,
      owner: null,
      roles: new Map(),
      read: '',
      readSaid: '',
      readTimer: null,
      deliver: '',
      deliverWritten: '',
      deliverAt: -Infinity,
      deliverTimer: null,
      unlocked: new Set(),
      unlockTimer: null,
      call: null,
      calls: new Set(),
      callsSent: null,
      tasksSent: null,
      checkinsSent: null,
      decisionsSent: null,
      transcriptSent: null,
      glossarySent: null,
      reviewsSent: null,
      filesSent: null,
      clips: new Map(),
      notes: new Map(),
      boards: new Map(),
      meetingsSent: null,
      agendaSent: null,
      pollsSent: null,
      questionsSent: null,
      asked: new Set(),
      roomPollsSent: null,
      proposalsSent: null,
      approvalsSent: null,
      banned: new Set(),
      muted: new Set(),
      hidden: new Set(),
      erasing: false,
      photo: photoUrl(await room.details.getPhoto()),
      askToJoin: false,
      asksSent: null,
      recordingRuleSent: null,
      deniedAt: null,
      leaving: false,
      left: false,
      recapsDue: new Set(),
      profiled: false
    }
    if (this.account.identity) {
      const mine = await room.people.getReceipt(this.account.identity.key)
      if (mine) live.read = live.readSaid = mine.until
    }
    const push = debounce(() => this.account.refresher._refresh(id, live))
    live.push = () => {
      const pushed = push()
      pushed.catch(logged('room refresh'))
      return pushed
    }
    Object.defineProperty(live.push, 'running', { get: () => push.running })
    room.on('update', () => {
      if (live.call) live.call.stale = true
      live.push()
    })
    room.serves = (messageId) =>
      room.asked.has(messageId) ||
      (room.fetches.get(messageId) ?? this.account.privacy.downloads) === true
    const members = room.secure ? await room.members.getMemberKeys() : null
    if (!room.secure) live.banned = await room.people.getBanned()
    live.revoked = await room.members.getRevoked()
    await this.account.callState._refreshRoles(live)
    live.presence = this.account.callState._watchPeers(id, room, live, members)
    room.on('unlocked', (ids) => this._unlockedSoon(id, live, ids))
    room.on('deleted', (ids) => {
      this.account.transfers._dropTransfers(id, ids).catch(noop)
      for (const messageId of ids) this.account.transfers.unwatchFiles(id, messageId)
      this._changed(id, live, ids).catch(noop)
    })
    room.on('previews-removed', (ids) => this._changed(id, live, ids).catch(noop))
    room.on('edited', (ids) => this._changed(id, live, ids).catch(noop))
    const flooding = ({ key, reason, identity }) =>
      this.account.emit('writer-flooding', id, { key, reason, identity })
    room.on('writer-flooding', flooding)
    room.floods.forEach(flooding)
    room.on('older-joiner', () => this.account.emit('older-joiner', id))
    const came = new Set()
    room.on('file-transfers', () => {
      const transfers = room.drives.list()
      for (const key of came) if (!transfers.some((one) => one.version === key)) came.delete(key)
      for (const one of transfers) {
        if (one.state !== 'done' || came.has(one.version)) continue
        came.add(one.version)
        this.account.roomFiles._trim(id, [one.id], { except: one.version }).catch(noop)
      }
      this.account.emit('file-transfers', id, transfers)
    })
    room.base.on('writable', () => {
      this.account.emit('update')
      this._publishProfile(room).catch(noop)
    })
    room.base.on('unwritable', () => this.account.emit('update'))
    room.base.on('lost', () => this.account.emit('update'))
    this.account._live.set(id, live)
    try {
      if (
        this.account.identity &&
        room.isCreator &&
        room.base.canWrite &&
        (await room.getOwner()) === null
      ) {
        await room.people.setOwner()
      }
      if (this.account.identity && !room.secure) await this._claim(room)
      if (!room.secure) await this.account.calls._recapsMissing(live)
      await live.push()
    } finally {
      // the open's profile publish, even when its tail failed, again while it changed: _profileRooms skips the room until now
      let sent
      do {
        sent = this.account.profile
        // closed by a leave or a wipe while it opened: there is no one to tell
        if (room.closing) break
        await this._publishProfile(room).catch(logged('profile of a room'))
      } while (this.account.profile !== sent)
      live.profiled = true
    }
  }

  async _claim(room) {
    const claim = async () => {
      const mine = await this.account.view.get('@capy/devices', {
        key: this.account.base.local.key
      })
      if (mine) await room.members.claim(this.account.base.local.key, mine.at)
    }
    const claimed = () => claim().catch(noop)
    const ask = () => this._askAgain(room)
    room.base.on('writable', claimed)
    room.base.on('unwritable', ask)
    if (!room.base.writable) ask()
    await claimed()
    for (const device of await this.account.view.find('@capy/devices', {}).toArray()) {
      if (device.removed) await room.members.removeDevice(device.key, device.removed).catch(noop)
    }
    for (const { device, lineage, at } of await revocationsOf(this.account.view)) {
      await room.members.revokeDevice(device, lineage, at).catch(noop)
    }
  }

  _askAgain(room) {
    if (this.account.base.writable && !this.account.removed) room.askAgain()
  }

  async _publishProfile(room) {
    if (!this.account.profile || !room.base.canWrite) return
    const current = await room.people.getProfile(this.account.identity.key)
    const profile = this.account.profile
    // the same profile from an app that knew no time may be there first
    const timed = current?.at === profile.at && profile.clears && !current.clears
    if (current && current.at >= profile.at && !timed) return
    await room.setProfile(profile)
  }

  _blobsOf(key) {
    const id = idEnc.normalize(key)
    for (const { room } of this.account._live.values()) {
      if (room.clips.hasBlobs(id)) return { key, encryptionKey: room.clips.blobKeyOf(id) }
    }
    return null
  }

  // batch unlocked messages: a phone redrew its chat for each one
  _unlockedSoon(id, live, ids) {
    for (const messageId of ids) live.unlocked.add(messageId)
    if (live.unlockTimer) return
    live.unlockTimer = setTimeout(() => {
      live.unlockTimer = null
      const all = [...live.unlocked]
      live.unlocked.clear()
      this._changed(id, live, all).catch(noop)
      live.push()
    }, UNLOCK_BATCH)
    live.unlockTimer.unref()
  }

  async _changed(id, live, ids) {
    const messages = []
    for (const messageId of ids) {
      if (live.sent.has(messageId)) messages.push(await live.room.getMessage(messageId))
    }
    if (messages.length > 0) {
      this.account.emit(
        'messages-changed',
        id,
        await this.account.messages._views(live.room, messages)
      )
    }
    live.push()
  }

  _room(id) {
    const room = this.account.rooms.get(id)
    if (!room) throw new Error('Room not found')
    // a room still opening, which may wait for blocks no peer sends
    if (!this.account._live.has(id)) throw new Error('That room isn’t open here yet')
    return room
  }

  async _posting(id) {
    const room = this._room(id)
    if (this.account._live.get(id).banned.has(this.account.me)) throw new Error(REMOVED)
    if (this.account.identity && (await room.people.isMuted(this.account.identity.key))) {
      throw new Error(MUTED)
    }
    if (await this.account.contactBook._waitingIn(id, true)) {
      throw new Error('Wait for them to reply')
    }
    return room
  }

  _keeping(id) {
    const room = this._room(id)
    if (room.secure) throw new Error(KEEPS_NOTHING)
    return room
  }

  _liveOf(id) {
    this._room(id)
    return this.account._live.get(id)
  }
}
