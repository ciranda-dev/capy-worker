const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const Room = require('./room')
const { WholeFile } = require('@ciranda/tombstone')
const { isRoomName } = require('./checks')
const { cleanName, unmarked, shownName } = require('./limits')
const roomprefs = require('./roomprefs')
const logged = require('./logged')
const { topicsFor, whoToWake } = require('./push')
const { extrasFor } = require('./watchpush')
const { isSecure } = require('./blind')
const Corestore = require('corestore')
const fs = require('fs')
const path = require('path')
const {
  settingsOf,
  isSecureInvite,
  inviteTopic,
  eraseAtOf,
  purgeStore,
  RoomNet,
  STATE,
  savedText,
  savedState
} = require('./secure')
const { MAX_NAME, isValidInvite, isValidName } = require('./rules')
const { deviceOnly, localOf, noop, randomId, removeDir, settles } = require('./account-store')

module.exports = class AccountRooms {
  constructor(account) {
    this.account = account
    this._profileWrites = Promise.resolve()
  }

  async openRooms() {
    const rooms = await this.account.view.find('@capy/rooms', {}).toArray()
    const forgotten = await this.account._forgotten()
    await Promise.all(
      rooms.map(async (item) => {
        if (this.account.rooms.has(item.id) || forgotten.has(item.id) || deviceOnly(item)) return
        const { length, referrer } = await localOf(this.account.opener._roomStore(item.id))
        if (length > 0 || referrer !== null) this.account._here.add(item.id)
        if (length === 0) return this.account._openLater(item)
        const room = this.account.roomOpen._newRoom(item.id, {
          name: item.name,
          info: item.info,
          invite: item.invite
        })
        const opening = this.account.roomOpen._openRoom(item.id, room)
        const opened = opening.then(
          () => this.account.emit('update'),
          (err) => {
            this._unopened(item.id, err)
            this.account.emit('update')
          }
        )
        // the contacts went out without a room that opens late: they go again once it does
        if (await settles(opened)) return
        opening
          .then(async () =>
            this.account.emit('contacts', await this.account.contactBook.getContacts())
          )
          .catch(logged('contacts'))
      })
    )
  }

  _unopened(id, err) {
    // a room closed by its leave or the account's close did not fail
    if (this.account.closing || this.account._forgetting.has(id)) return
    const message = String(err?.message ?? err)
    this.account.refused.set(id, message)
    this.account.broken.add(id)
    const core = /discovery key: ([a-z0-9]{8})/i.exec(message)
    console.error(
      'a room did not open here:',
      message.replace(/\s*\(discovery key: [^)]*\)/i, ''),
      core ? '(core ' + core[1] + '…)' : ''
    )
  }

  async addRoom(name, info, { secure = false, ...options } = {}) {
    name = unmarked(name)
    if (!isValidName(name) || !isRoomName(name)) {
      throw new Error(`name must be 1 to ${MAX_NAME} characters`)
    }
    const settings = secure ? settingsOf(options) : null
    await this.account.ready()
    const id = randomId()
    const space = secure ? await this._space(id) : null
    if (secure) info = { ...info, secure: true }
    const room = this.account.roomOpen._newRoom(id, { name, info, settings }, space)
    try {
      await this.account.roomOpen._openRoom(id, room)
      await room.details.addRoomInfo()
      if (space) await this._keep(id, eraseAtOf(room.settings))
    } catch (err) {
      if (space) await this.account.roomSettings._wipe(id)
      throw err
    }
    if (!space) {
      await this.account.roomOpen._addToList(id, room)
      return id
    }
    this._armErase(id)
    this.account.emit('update')
    return id
  }

  async joinRoom(invite) {
    const topic = isValidInvite(invite) && inviteTopic(invite)
    if (!topic) throw new Error('invite is not valid')
    await this.account.ready()
    if (!this.account._joins.has(topic)) {
      const join = { id: null, room: null, cancelled: false, done: null }
      join.done = this._join(invite, topic, join).finally(() => this.account._joins.delete(topic))
      this.account._joins.set(topic, join)
    }
    return await this.account._joins.get(topic).done
  }

  async _join(invite, topic, join) {
    const known = await this._roomOf(topic)
    if (known && this.account.refused.has(known)) return await this._joinRefused(known, join)
    if (known) return this._existing(known)
    const id = randomId()
    join.id = id
    // joined from here: counted as opening, and left out of it once stalled, like a room with blocks here
    this.account._here.add(id)
    const space = isSecureInvite(invite) ? await this._space(id) : null
    const room = this.account.roomOpen._newRoom(
      id,
      { invite, known: (key) => this._roomOfKey(key, id) },
      space
    )
    this._joining(join, room)
    try {
      await this.account.roomOpen._openRoom(id, room)
      const { name, invite: shared, info } = await room.getRoomInfo()
      room.name = name
      room.info = { ...info, joined: Date.now() }
      // a bound invite is spent once used: the person's other devices join by the room's own
      if (shared) room.invite = shared
      if (space) {
        await this._keep(id, eraseAtOf(room.settings))
      }
    } catch (err) {
      this.account._here.delete(id)
      if (space) await this.account.roomSettings._wipe(id)
      else if (err.cancelled || err.existing) await this._drop(id, room)
      if (err.existing) return this._existing(err.existing)
      throw err
    }
    if (!space) {
      await this.account.roomOpen._addToList(id, room)
      return id
    }
    this._armErase(id)
    this.account._live.get(id).push()
    this.account.emit('update')
    return id
  }

  _joining(join, room) {
    join.room = room
    if (join.cancelled) room.cancel()
  }

  async _joinRefused(id, join) {
    const item = await this.account.view.get('@capy/rooms', { id })
    const room = this.account.roomOpen._newRoom(id, {
      name: item.name,
      info: item.info,
      invite: item.invite
    })
    this._joining(join, room)
    await this.account.roomOpen._openRoom(id, room)
    this.account.refused.delete(id)
    this.account.broken.delete(id)
    this.account.emit('update')
    return this._existing(id, true)
  }

  async cancelJoin(invite) {
    const topic = isValidInvite(invite) && inviteTopic(invite)
    if (!topic) throw new Error('invite is not valid')
    const join = this.account._joins.get(topic)
    if (!join) return
    join.cancelled = true
    join.room?.cancel()
    await join.done.catch(noop)
  }

  async _roomOf(topic) {
    const forgotten = await this.account._forgotten()
    for (const item of await this.account.view.find('@capy/rooms', {}).toArray()) {
      if (forgotten.has(item.id) || deviceOnly(item)) continue
      if (inviteTopic(item.invite) === topic) return item.id
    }
    for (const [id, room] of this.account.rooms) {
      if (!this._open(id)) continue
      if (await room.members.hasInvite(topic)) return id
    }
    return null
  }

  // live and done opening: a room still opening may wait on its view
  _open(id) {
    return this.account._live.has(id) && !this.account._opening.has(id)
  }

  _roomOfKey(key, except) {
    for (const [id, room] of this.account.rooms) {
      if (id !== except && room.base?.key && b4a.equals(room.base.key, key)) return id
    }
    return null
  }

  _existing(id, rejoined = false) {
    this.account.emit('existing-room', id, rejoined)
    return id
  }

  async _drop(id, room) {
    await room.close()
    await this._free(id, room.leftover)
  }

  async _space(id, state = null) {
    if (!this.account.secureDir || !this.account.identity) {
      throw new Error('Secure rooms need an identity')
    }
    const dir = path.join(this.account.secureDir, id)
    await this._unbackup(dir)
    const store = new Corestore(dir)
    const net = new RoomNet(this.account.swarm.dht, {
      relayThrough: this.account.swarm.relayThrough || null,
      keyPair: state?.keyPair
    })
    net.on('connection', (socket) => {
      if (!store.closing) store.replicate(socket)
    })
    const space = {
      dir,
      store,
      net,
      file: null,
      room: null,
      eraseAt: Infinity,
      verified: state ? state.verified : new Set(),
      timer: null
    }
    space.file = new WholeFile(path.join(dir, STATE), () => {
      const { room } = space
      const state = {
        identity: this.account.me,
        key: room.base.encryptionKey,
        keyPair: net.keyPair,
        lobby: room._lobby,
        eraseAt: space.eraseAt,
        joined: room.info.joined ?? null,
        verified: space.verified
      }
      return savedText(state, this.account.sealer)
    })
    this.account._spaces.set(id, space)
    if (state) net.ready().catch(noop)
    else await net.ready()
    return space
  }

  // a backup would keep a secure room after it is erased everywhere else
  async _unbackup(dir) {
    if (!this.account.unbackup) return
    await fs.promises.mkdir(dir, { recursive: true }).catch(noop)
    try {
      this.account.unbackup(dir)
    } catch {}
  }

  async _keep(id, eraseAt = this.account._spaces.get(id).eraseAt) {
    const space = this.account._spaces.get(id)
    space.eraseAt = eraseAt
    await space.file.save()
  }

  async _openSecure() {
    const names = await fs.promises.readdir(this.account.secureDir).catch(() => [])
    const reopen = (id) =>
      this._reopen(id)
        .catch(noop)
        .then(() => this.account.emit('update'))
    await Promise.all(names.map((id) => settles(reopen(id))))
  }

  async _reopen(id) {
    const dir = path.join(this.account.secureDir, id)
    const text = await fs.promises.readFile(path.join(dir, STATE), 'utf8').catch(noop)
    const saved = await savedState(text, this.account.sealer)
    // unsealed too late: the account closed without it, and it opens again next time, unless logged out
    if (this.account.closing) {
      if (this.account._forget) await eraseDir(dir)
      return
    }
    if (!saved || saved.identity !== this.account.me) return await removeDir(dir)
    if (Date.now() >= saved.eraseAt) return await eraseDir(dir)
    const { state } = saved
    if (!state) {
      await eraseDir(dir)
      this.account.unreadable++
      return
    }
    const space = await this._space(id, state)
    if (this.account.closing) {
      const { roomSettings } = this.account
      return await (this.account._forget ? roomSettings._wipe(id) : roomSettings._shut(id))
    }
    const room = this.account.roomOpen._newRoom(
      id,
      { encryptionKey: state.key, lobby: state.lobby },
      space
    )
    // a room whose open never ends is closed at its time all the same, which wipes it
    let due = false
    const late = setTimeout(
      () => {
        due = true
        room.close().catch(noop)
      },
      Math.max(0, state.eraseAt - Date.now())
    )
    late.unref()
    try {
      await this.account.roomOpen._openRoom(id, room)
      const { name, invite, info } = await room.getRoomInfo()
      room.name = name
      room.invite = invite
      room.info = state.joined === null ? info : { ...info, joined: state.joined }
    } catch (err) {
      // closed with the account while it opened: it opens again next time
      if (this.account.closing) return
      await this.account.roomSettings._wipe(id)
      if (due) this.account.emit('erased', id, 'timer')
      else logged('a secure room that did not open is wiped')(err)
      return
    } finally {
      clearTimeout(late)
    }
    space.eraseAt = state.eraseAt
    this._armErase(id)
  }

  takeUnreadable() {
    const count = this.account.unreadable
    this.account.unreadable = 0
    return count
  }

  async _wake(roomId, kind, message = null) {
    const live = this.account._live.get(roomId)
    if (!this.account.pusher || !live || !this.account.me) return 0
    if (kind === 'watch' && (message === null || !this.account.mirror.watches)) return 0
    if (await isSecure(live.room)) return 0
    const room = live.room
    const members = await room.members.getAdmitted()
    const gone = new Set([
      ...(await room.people.getDepartures()),
      ...(await room.people.getBanned())
    ])
    const wake = {
      secret: room.base.encryptionKey,
      core: room.base.local,
      target: room.base.wakeupCapability.key,
      who: whoToWake({ members, gone, online: live.presence.online, me: this.account.me })
    }
    if (kind === 'watch') {
      wake.index = message.index
      wake.extras = await this._watchExtras(room, wake.who, message)
    }
    return this.account.pusher.wake(kind, wake)
  }

  async _watchExtras(room, who, { id, index }) {
    const secret = room.keys.get(id)
    if (who.length === 0 || secret === null || !room.keybox) return new Map()
    const wanted = new Set(who)
    const targets = await room.keybox.targets(room.keybox.now(), {
      only: (prekey) => wanted.has(b4a.toString(prekey.key, 'hex')),
      max: Infinity
    })
    return extrasFor({ secret, targets, index })
  }

  async getPushTopics() {
    const topics = []
    if (!this.account.me) return topics
    for (const [roomId, { room }] of this.account._opened()) {
      if (await isSecure(room)) continue
      const { watch, ...phone } = topicsFor(room.base.encryptionKey, this.account.me)
      const entry = { roomId, ...phone }
      if (!(await this._mutedOnList(roomId))) entry.watch = watch
      topics.push(entry)
    }
    return topics
  }

  async _mutedOnList(roomId) {
    const item = await this.account.view.get('@capy/rooms', { id: roomId })
    return roomprefs.prefsOf(item?.info).mute?.on === true
  }

  _armErase(id) {
    const space = this.account._spaces.get(id)
    // straight to the erase: a refresh waiting on blocks no peer sends would hold it past its time
    space.timer = setTimeout(
      () =>
        this.account.roomSettings
          ._erase(id, { everyone: true, reason: 'timer' })
          .catch(logged('erase at its time')),
      Math.max(0, space.eraseAt - Date.now())
    )
    space.timer.unref()
  }

  async getRooms() {
    const forgotten = await this.account._forgotten()
    const listed = await this.account.view.find('@capy/rooms', {}).toArray()
    const rooms = listed.filter((room) => !forgotten.has(room.id))
    for (const room of rooms) {
      const live = this._open(room.id) ? this.account._live.get(room.id) : null
      if (live?.banned.has(this.account.me)) room.banned = true
      else if (live && !live.room.base.canWrite) room.waiting = true
      if (live?.muted.has(this.account.me)) room.muted = true
      if (live) room.name = live.room.name
      room.name = shownName(room.name)
      if (live && room.info?.direct) room.direct = await this._directWith(live.room, room.id)
      room.photo = live?.photo ?? null
      room.askToJoin = live?.askToJoin === true
      room.prefs = roomprefs.viewOf(roomprefs.prefsOf(room.info))
      room.info = roomprefs.withoutPrefs(room.info)
    }
    for (const [id, { eraseAt }] of this.account._spaces) {
      const room = this.account.rooms.get(id)
      const live = this.account._live.get(id)
      if (eraseAt === Infinity || !live || live.erasing) continue
      const { capacity, owner } = room.settings
      const invite = owner === this.account.me ? room.invite : null
      const secure = { capacity, eraseAt }
      rooms.push({
        id,
        name: room.name,
        invite,
        info: room.info,
        secure,
        photo: live.photo,
        prefs: null
      })
    }
    const at = (room) => room.info?.at ?? 0
    return rooms
      .filter((room) => this.account.rooms.has(room.id) || !deviceOnly(room))
      .map((room) => {
        if (this._open(room.id)) return room
        if (this.account.refused.has(room.id)) {
          const refused = { ...room, refused: this.account.refused.get(room.id) }
          return this.account.broken.has(room.id) ? { ...refused, broken: true } : refused
        }
        const opening = this.account.rooms.get(room.id)
        return {
          ...room,
          syncing: true,
          ...(this.account._here.has(room.id) && { here: true }),
          ...(opening?.awaitingWriter && { waiting: true }),
          ...(!opening?.awaitingWriter &&
            this.account._here.has(room.id) &&
            this.account._stalled.has(room.id) && { stalled: true })
        }
      })
      .sort((a, b) => at(a) - at(b))
  }

  async _directWith(room, id) {
    const gone = await room.people.getDepartures()
    const others = (await room.getProfiles()).filter((profile) => {
      const key = b4a.toString(profile.key, 'hex')
      return key !== this.account.me && !gone.has(key)
    })
    if (others.length === 1) {
      return {
        key: b4a.toString(others[0].key, 'hex'),
        name: shownName(others[0].name),
        waiting: false
      }
    }
    const key = others.length === 0 && (await this.account.contactBook._waitingIn(id))
    if (!key) return null
    const known = await this.account.contactBook._knownAs(key)
    const contact = this.account.contacts.get(key)
    const name = contact?.nickname || known?.name || contact?.name || ''
    return {
      key,
      name: shownName(name),
      waiting: !!(await this.account.contactBook._waitingIn(id, true))
    }
  }

  // one write at a time, each on the newest profile: two writes never undo each other
  setProfile(change) {
    const write = this._profileWrites.then(() => this._writeProfile(change))
    this._profileWrites = write.catch(noop)
    return write
  }

  async _writeProfile(change) {
    // another device's edit can be in the view before the account copies it
    const saved = await this.account.view.get('@capy/profiles', { key: this.account.identity.key })
    const latest = saved && !(this.account.profile?.at >= saved.at) ? saved : this.account.profile
    const fields = typeof change === 'function' ? change(latest) : change
    if (!fields) return
    const given = Object.fromEntries(
      Object.entries(fields).filter(([, value]) => value !== undefined)
    )
    if ('status' in given && !('clears' in given)) given.clears = 0
    const next = { photo: null, clears: 0, ...latest, ...given }
    const at = given.at ?? Math.max(Date.now(), (latest?.at ?? 0) + 1)
    const { name, look, status, photo, clears } = next
    const profile = { name: cleanName(name), look, status, at, photo, clears }
    await this.account.base.append(
      Dispatch.encode('@capy/set-profile', Room.signProfile(this.account.identity, profile))
    )
    if (!(this.account.profile?.at >= at)) this.account.profile = profile
    this.account.readState._clearsTimer()
    await Promise.all(
      this.account
        ._profileRooms()
        .map((room) =>
          this.account.roomOpen._publishProfile(room).catch(logged('profile of a room'))
        )
    )
  }

  async _syncName(id, live) {
    const info = await live.room.getRoomInfo()
    if (!info || info.name === live.room.name) return
    const before = live.room.name
    live.room.name = info.name
    await this._listName(id, info.name)
    this.account.emit('update')
    if (before !== null && !live.room.secure) {
      this.account.emit('contacts', await this.account.contactBook.getContacts())
    }
  }

  async _listName(id, name) {
    if (this.account._spaces.has(id) || !this.account.base.canWrite) return
    const item = await this.account.view.get('@capy/rooms', { id })
    if (!item || item.name === name) return
    await this.account.base.append(Dispatch.encode('@capy/add-room', { ...item, name }))
  }

  async _leftThere(id) {
    await this.account.base.append(Dispatch.encode('@capy/forget-room', { id, at: Date.now() }))
    await this._forgetRoom(id)
  }

  _forgetRoom(id) {
    if (!this.account._forgetting.has(id)) {
      const forgetting = this._forgetNow(id).finally(() => this.account._forgetting.delete(id))
      this.account._forgetting.set(id, forgetting)
    }
    return this.account._forgetting.get(id)
  }

  async _forgetNow(id) {
    const room = this.account.rooms.get(id)
    this.account.refused.delete(id)
    this.account.broken.delete(id)
    // an open that waits for blocks no peer sends ends only with the room's close
    const pending = room && (!this.account._live.has(id) || this.account._opening.has(id))
    let kept = pending ? await room.space.held() : null
    if (pending) {
      if (this.account._live.has(id)) this.account._live.get(id).leaving = true
      // gone from the list first: nothing reads a room whose store is closing
      this.account.rooms.delete(id)
      await room.close()
    }
    await Promise.allSettled([this.account._opening.get(id)])
    const live = this.account._live.get(id)
    if (live) {
      live.leaving = true
      clearTimeout(live.readTimer)
      clearTimeout(live.deliverTimer)
      clearTimeout(live.unlockTimer)
      if (live.call) {
        clearInterval(live.call.timer)
        live.call = null
        live.presence.callState.leaveCall()
      }
      this.account.callTools._closeRound(id, live)
      this.account.callTools._closeDeck(id, live)
      this.account.callTools._closeBreakout(id, live)
      this.account.callTools._closePoll(id, live)
      // a refresh waiting on a block no peer sends ends only with the room's close
      if (!pending && !(await settles(live.push.running))) {
        kept = await room.space.held()
        this.account.rooms.delete(id)
        this.account._live.delete(id)
        await room.close()
      }
      await Promise.allSettled([live.push.running])
      this.account._live.delete(id)
      this.account.readState._meetingChanged()
      await live.presence.close()
    }
    this.account.rooms.delete(id)
    this.account._keeps.delete(id)
    this.account.knownPeers.dropRoom(id)
    const hex = room?.base ? room.hex : null
    await this._free(id, room ? await room.space.forget(kept) : [])
    if (hex && this.account.bigFiles) await this.account.bigFiles.purgeRoom(hex)
    await this.account.recordings?.purgeRoom(id)
    await this.account.myNotes?.purgeRoom(id)
    this.account.emit('left', id)
    this.account.emit('update')
  }

  async _free(id, cores) {
    const store = this.account.opener._roomStore(id)
    await store.ready()
    for await (const discoveryKey of store.list(store.ns)) cores.push(discoveryKey)
    const bytes = await bytesHere(store, cores)
    await store.purge(
      cores.map((discoveryKey) => ({ discoveryKey })),
      { force: true }
    )
    await store.close()
    for (const file of Object.values(this.account.roomOpen._filesOf(id))) {
      if (file) await fs.promises.rm(file, { force: true })
    }
    this.account.reclaim?.soon(bytes, { full: true })
  }
}

async function bytesHere(store, discoveryKeys) {
  let bytes = 0
  for (const discoveryKey of discoveryKeys) {
    if (!(await store.storage.hasCore(discoveryKey))) continue
    const core = store.get({ discoveryKey, active: false })
    await core.ready()
    if (core.length > 0) {
      bytes += Math.round(((await core.count(0, core.length)) * core.byteLength) / core.length)
    }
    await core.close()
  }
  return bytes
}

async function eraseDir(dir) {
  await purgeStore(new Corestore(dir))
  await removeDir(dir)
}
