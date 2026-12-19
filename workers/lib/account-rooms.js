// Account's methods for the rooms list: opening, adding, joining, secure rooms, push topics, forgetting
const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const Room = require('./room')
const { WholeFile } = require('./shred')
const { isRoomName } = require('./checks')
const { cleanName, unmarked, shownName } = require('./limits')
const roomprefs = require('./roomprefs')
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
const { deviceOnly, localOf, noop, randomId, removeDir } = require('./account-store')

module.exports = class AccountRooms {
  constructor(account) {
    this.account = account
  }

  // A room reopens from its namespace, where its key and encryption key are. The stored
  // invite doesn't pair again: from the moment a member answers, Autobase keeps the room's
  // key in its local core (the referrer), and Room only pairs while there's none. A room on
  // the list that this device never wrote in came from another device of yours: it has
  // nothing here yet, or a member answered and its add-writer hadn't reached this device when
  // it closed. It opens in the background, once it lets this device in
  // A room this identity left stays shut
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
        try {
          await this.account.roomOpen._openRoom(item.id, room)
        } catch (err) {
          this._unopened(item.id, err)
        }
      })
    )
  }

  // A room this device can't open (a block of it here that doesn't read, its store in a
  // state its Autobase won't open) never keeps the account, its other rooms and the app's start
  // from opening, as it did in 1.0.10 (the window sat on its splash for ever). It stays on the
  // list as a room that didn't open here, its words in the log (stderr, redacted there; a core's
  // discovery key only by its first characters, enough to tell two apart), and it is tried again at
  // the next start. Its data is left as it is
  _unopened(id, err) {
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

  // Options.secure: a secure room, with { capacity } (secure.settingsOf: it's erased when
  // its call ends, and within a day if it never has one). It's never on the account's list,
  // which your other devices replicate and which can't forget a record: it lives in its own
  // directory, which opens it again after a restart (_reopen) until it's erased
  async addRoom(name, info, { secure = false, ...options } = {}) {
    // Without the bidirectional marks and overrides no name keeps (limits.unmarked), and one
    // line, as every device's apply takes it (checks.isRoomName)
    name = unmarked(name)
    if (!isValidName(name) || !isRoomName(name)) {
      throw new Error(`name must be 1 to ${MAX_NAME} characters`)
    }
    const settings = secure ? settingsOf(options) : null
    await this.account.ready()
    const id = randomId()
    const space = secure ? await this._space(id) : null
    // The room's own record says it's secure, so a peer that joins knows it (blind peering skips it)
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

  // The room goes on the list only once it's open, so a join that never got in leaves
  // nothing to reopen. Its name is already in its view by then: the member wrote the
  // room's info before the add-writer that let this device in. The docs watch 'update'
  // for it instead. A secure room's invite says so: it gets its own place and network first.
  // a room you're in can't be joined again. An invite of one (what it names, its topic:
  // _roomOf) opens it instead ('existing-room'), and one already joining is that join, once.
  // Resolves with the room's id, the one you were in or the one joined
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
    const space = isSecureInvite(invite) ? await this._space(id) : null
    // Once paired, the room's key says whether it's one you have under another invite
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
      // When this device came in: the view marks it in the history, which joiners see whole
      room.info = { ...info, joined: Date.now() }
      if (space) {
        room.invite = shared
        await this._keep(id, eraseAtOf(room.settings))
      }
    } catch (err) {
      // A join called off or into a room you have leaves nothing here: a secure room's place
      // goes whole, an open room's namespace is purged (_drop)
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

  // The room a join opens, which a cancel stops, also one called off while its place
  // was made
  _joining(join, room) {
    join.room = room
    if (join.cancelled) room.cancel()
  }

  // A room on the list that said no to this device (_openLater) isn't one you're in: its invite
  // asks it again, and the join gets the room's answer, the same refusal (it stays listed as
  // refused) or the room, open now (let back in since)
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

  // A join that waits for a member to let you in is called off. It stops pairing, and
  // what it opened goes (_join), as if it never started; resolves once it has. A join let in
  // at that moment is in, and stays (Room#cancel)
  async cancelJoin(invite) {
    const topic = isValidInvite(invite) && inviteTopic(invite)
    if (!topic) throw new Error('invite is not valid')
    const join = this.account._joins.get(topic)
    if (!join) return
    join.cancelled = true
    join.room?.cancel()
    await join.done.catch(noop)
  }

  // The room an invite names (by its topic) that this identity is in, or null: one on the
  // account's list, also one another device of yours put there and still pairing here,
  // by the invite it was made or joined with; any room open here, a secure one too, by the
  // invites its view keeps. A room this identity left isn't one: an invite brings it back
  async _roomOf(topic) {
    const forgotten = await this.account._forgotten()
    for (const item of await this.account.view.find('@capy/rooms', {}).toArray()) {
      if (forgotten.has(item.id) || deviceOnly(item)) continue
      if (inviteTopic(item.invite) === topic) return item.id
    }
    for (const [id, room] of this.account.rooms) {
      if (room.opened && (await room.members.hasInvite(topic))) return id
    }
    return null
  }

  // The room open here with this key, but the one joining (except)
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

  // What a join that came to nothing opened in its namespace: its writer, and
  // the room's cores if a member answered (room.space.leftover), purged as a room left is (_free)
  async _drop(id, room) {
    await room.close()
    await this._free(id, room.leftover)
  }

  // A secure room's own place: a Corestore in a directory of its own, its network, and
  // the file that opens it again after a restart. state: what that file held, for a room
  // opening again, whose network doesn't hold up the start (the DHT may not be there yet)
  async _space(id, state = null) {
    if (!this.account.secureDir || !this.account.identity) {
      throw new Error('Secure rooms need an identity')
    }
    const dir = path.join(this.account.secureDir, id)
    await this._unbackup(dir)
    const store = new Corestore(dir)
    // The app swarm's blind relays too, for members that can't hole-punch to each other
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
      room: null, // set by _newRoom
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
      return savedText(state, this.account.sealer) // sealed when the keychain can
    })
    this.account._spaces.set(id, space)
    if (state) net.ready().catch(noop)
    else await net.ready()
    return space
  }

  // A secure room stays out of the system's backup: a backup taken while it lasts would
  // keep it after it's erased everywhere else. Its directory is made now, before its store or
  // its key is in it, and marked; one that opens again at a start is marked again, which is how
  // the ones a 1.0.7 made get it. The mark is only a mark (nothing moves), and a mark that fails
  // never holds the room up
  async _unbackup(dir) {
    if (!this.account.unbackup) return
    await fs.promises.mkdir(dir, { recursive: true }).catch(noop)
    try {
      this.account.unbackup(dir)
    } catch {}
  }

  // What a secure room needs to open again after a restart goes in its directory, now that
  // it's in (and when it's erased, eraseAt), and again whenever it changes
  async _keep(id, eraseAt = this.account._spaces.get(id).eraseAt) {
    const space = this.account._spaces.get(id)
    space.eraseAt = eraseAt
    await space.file.save()
  }

  // Secure rooms last until one of their erase rules fires, restarts included. At the
  // start each of this identity's opens again from its directory, unless its time ran out
  // while Capy was closed: then it's erased now. Whatever else is there goes too: a create or
  // a join a crash cut short (no state, and its key never reached the disk), or what a log out
  // that didn't finish left of another identity's
  async _openSecure() {
    const names = await fs.promises.readdir(this.account.secureDir).catch(() => [])
    // One that can't even be erased (its store broken) waits for the next start, and the
    // account opens all the same
    await Promise.all(names.map((id) => this._reopen(id).catch(noop)))
  }

  // A sealed one this computer can't open any more (its keychain was reset, it's another
  // user's, there's none now) is erased as one whose time ran out is, and the view is told once
  async _reopen(id) {
    const dir = path.join(this.account.secureDir, id)
    const text = await fs.promises.readFile(path.join(dir, STATE), 'utf8').catch(noop)
    const saved = await savedState(text, this.account.sealer)
    if (!saved || saved.identity !== this.account.me) return await removeDir(dir)
    if (Date.now() >= saved.eraseAt) return await eraseDir(dir)
    const { state } = saved
    if (!state) {
      await eraseDir(dir)
      this.account.unreadable++
      return
    }
    const space = await this._space(id, state)
    const room = this.account.roomOpen._newRoom(
      id,
      { encryptionKey: state.key, lobby: state.lobby },
      space
    )
    try {
      await this.account.roomOpen._openRoom(id, room)
      const { name, invite, info } = await room.getRoomInfo()
      room.name = name
      room.invite = invite
      room.info = state.joined === null ? info : { ...info, joined: state.joined }
    } catch {
      await this.account.roomSettings._wipe(id) // a room that no longer opens is erased, never left half there
      return
    }
    space.eraseAt = state.eraseAt
    this._armErase(id)
  }

  // How many secure rooms this start erased because their file didn't open, once: the
  // view says so one time
  takeUnreadable() {
    const count = this.account.unreadable
    this.account.unreadable = 0
    return count
  }

  // Wakes the people of an open room whose phones are closed: a push of `kind` ('message' or
  // 'ring') for each member who isn't gone, online here or you, through the blind peers. Never
  // for a secure room, nor without an identity. Resolves with how many pushes it asked for.
  // 'watch' for a message, { id, index } (its block in this device's writer), whose
  // push carries its secret sealed to the person's own devices (watchpush.js); only once the app
  // named the blind peers that forward a watch's pushes, and after the phones' (roomOpen._openNow)
  async _wake(roomId, kind, message = null) {
    const live = this.account._live.get(roomId)
    if (!this.account.pusher || !live || !this.account.me) return 0
    if (kind === 'watch' && (message === null || !this.account.mirror.watches)) return 0
    if (await isSecure(live.room)) return 0
    const room = live.room
    const members = await room.members.getAdmitted() // whoever was let in, a profile or not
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

  // What each of `who` gets in a watch's push of a message (watchpush.js): its secret, from this
  // device's message keys, sealed to the newest prekeys of their devices in the room. None without
  // the secret (a message deleted since) or a key box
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

  // The topics a phone of this identity subscribes to so that it's woken (push.js): for each open
  // room that may push (never a secure one), { roomId, message, ring }. The phone leaves out the
  // rooms it has muted. and `watch`, a watch's topic, but in a room muted on the
  // account's list: a watch has no app of its own to leave it out
  async getPushTopics() {
    const topics = []
    if (!this.account.me) return topics
    for (const [roomId, { room }] of this.account._live) {
      if (await isSecure(room)) continue
      const { watch, ...phone } = topicsFor(room.base.encryptionKey, this.account.me)
      const entry = { roomId, ...phone }
      if (!(await this._mutedOnList(roomId))) entry.watch = watch
      topics.push(entry)
    }
    return topics
  }

  // Whether the account's list says a room is muted (roomprefs.js)
  async _mutedOnList(roomId) {
    const item = await this.account.view.get('@capy/rooms', { id: roomId })
    return roomprefs.prefsOf(item?.info).mute?.on === true
  }

  // The erase timer of a secure room: its push checks the time
  _armErase(id) {
    const space = this.account._spaces.get(id)
    const live = this.account._live.get(id)
    space.timer = setTimeout(() => live.push(), Math.max(0, space.eraseAt - Date.now()))
    space.timer.unref()
  }

  // The list for the view, oldest room first (info is optional in the schema), secure rooms
  // included, which say so: { secure: { capacity, eraseAt } }.
  // The invite of one is only the owner's to share. A room that came from another device of
  // yours and isn't open here yet is `syncing`; `here` too when this device holds it
  // (it was in it, and it opens with what it has), and `waiting` once it waits for a member to let
  // this device in
  // A room this identity left isn't on it
  async getRooms() {
    const forgotten = await this.account._forgotten()
    const listed = await this.account.view.find('@capy/rooms', {}).toArray()
    const rooms = listed.filter((room) => !forgotten.has(room.id))
    for (const room of rooms) {
      const live = this.account._live.get(room.id)
      // The room's owner removed you, so you can read it but not write in it
      if (live?.banned.has(this.account.me)) room.banned = true
      // Open here, and a member has to let this device in again before it writes; 1.0.12:
      // or give it back what it last wrote there and lost (lost.js)
      else if (live && !live.room.base.canWrite) room.waiting = true
      // An admin muted you there: you read it, you don't post
      if (live?.muted.has(this.account.me)) room.muted = true
      // An open room's name as its view says now, also before the list has it
      if (live) room.name = live.room.name
      room.name = shownName(room.name) // never with an override that turns it around
      // Its picture, a data URL, or null for its letter; the room's own, never the list's
      room.photo = live?.photo ?? null
      // Whether its calls ask to join, as its view says
      room.askToJoin = live?.askToJoin === true
      // Pinned, muted and read as the list says, on every device of yours
      room.prefs = roomprefs.viewOf(roomprefs.prefsOf(room.info))
      room.info = roomprefs.withoutPrefs(room.info)
    }
    for (const [id, { eraseAt }] of this.account._spaces) {
      const room = this.account.rooms.get(id)
      const live = this.account._live.get(id)
      if (eraseAt === Infinity || !live || live.erasing) continue // not in yet, or erasing
      const { capacity, owner } = room.settings
      const invite = owner === this.account.me ? room.invite : null
      const secure = { capacity, eraseAt }
      // On no list: what the window keeps of it stays on this device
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
        if (this.account._live.has(room.id)) return room
        if (this.account.refused.has(room.id)) {
          const refused = { ...room, refused: this.account.refused.get(room.id) }
          return this.account.broken.has(room.id) ? { ...refused, broken: true } : refused
        }
        const opening = this.account.rooms.get(room.id)
        return {
          ...room,
          syncing: true,
          ...(this.account._here.has(room.id) && { here: true }),
          ...(opening?.awaitingWriter && { waiting: true })
        }
      })
      .sort((a, b) => at(a) - at(b))
  }

  // Saved in the account first, where this device finds it after a restart, then in every
  // room; rooms opened later get it when they open
  // photo: a WebP that trust.photoOf takes, null for none, or undefined to keep yours
  async setProfile({ name, look, status, photo }) {
    if (photo === undefined) photo = this.account.profile?.photo ?? null
    // A name signs without the controls and bidirectional marks every device takes out of it
    // anyway (limits.cleanName), so it reads the same here and there
    const profile = { name: cleanName(name), look, status, at: Date.now(), photo }
    await this.account.base.append(
      Dispatch.encode('@capy/set-profile', Room.signProfile(this.account.identity, profile))
    )
    this.account.profile = profile
    await Promise.all(
      [...this.account._live.keys()].map((id) =>
        this.account.roomOpen._publishProfile(this.account.rooms.get(id))
      )
    )
  }

  // The room's name as its view says now: the room's own name, then the account's list
  // (_listName); the view hears it with the list ('update'), and the people you share the room
  // with with the contacts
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

  // The account's list says a room's name as the room does, as the docs' ChatAccount writes a
  // room's info again once its name changed, while this device can write there. A secure room is
  // on no list, and a room just joined goes on it with its name (joinRoom)
  async _listName(id, name) {
    if (this.account._spaces.has(id) || !this.account.base.canWrite) return
    const item = await this.account.view.get('@capy/rooms', { id })
    if (!item || item.name === name) return
    await this.account.base.append(Dispatch.encode('@capy/add-room', { ...item, name }))
  }

  // A room this identity left on another device of it, as the room's view says (its account's
  // word may not be here yet): the list forgets it here too, and this device forgets it
  async _leftThere(id) {
    await this.account.base.append(Dispatch.encode('@capy/forget-room', { id, at: Date.now() }))
    await this._forgetRoom(id)
  }

  // A room this identity left goes from this device: out of its call, its presence closed, the
  // room closed and off its topics (the blind peers stop being asked for it as its cores close:
  // Mirror drops a room on its close), then what this device kept of it is purged (_free). Once
  // per room; one still opening (pairing) stops first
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
    if (room && !room.opened) await room.close()
    await Promise.allSettled([this.account._opening.get(id)]) // whatever its opening still does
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
      if (live.push.running) await live.push.running // it reads the room's view
      this.account._live.delete(id)
      await live.presence.close()
    }
    this.account.rooms.delete(id)
    this.account._keeps.delete(id) // its versions kept here, whose file goes below
    this.account.knownPeers.dropRoom(id) // its members' devices aren't kept connected any more
    const hex = room?.base ? room.hex : null
    await this._free(id, room ? await room.space.forget() : [])
    // Its big files too, in the big files' store
    if (hex && this.account.bigFiles) await this.account.bigFiles.purgeRoom(hex)
    await this.account.recordings?.purgeRoom(id)
    this.account.emit('left', id)
    this.account.emit('update')
  }

  // What this device kept of a room it left: the cores room.space.forget named and the ones its
  // namespace holds by name (its local writer, whose user data had the room's key, its files'
  // and its key box's), purged as a secure room's are (the room is closed: a session still on
  // one is a straggler), and its message keys, prekeys, freed-up list and refused writers
  async _free(id, cores) {
    const store = this.account.opener._roomStore(id)
    await store.ready()
    for await (const discoveryKey of store.list(store.ns)) cores.push(discoveryKey)
    const bytes = await bytesHere(store, cores) // what the disk should give back
    await store.purge(
      cores.map((discoveryKey) => ({ discoveryKey })),
      { force: true }
    )
    await store.close()
    for (const file of Object.values(this.account.roomOpen._filesOf(id))) {
      if (file) await fs.promises.rm(file, { force: true })
    }
    // A purge alone leaves the room's bytes in the store's database (reclaim.js);
    // every live one is rewritten and none of the room's stays, and what the account's view still
    // sees (it changed with the leave) is asked again by how many there were
    this.account.reclaim?.soon(bytes, { full: true })
  }
}

// About how many bytes of these cores (discovery keys) this device holds: each one's blocks here,
// as its blocks are on average (what a purge should give back)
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

// A secure room's directory, erased without opening the room: every core of its store purged,
// then the directory removed
async function eraseDir(dir) {
  await purgeStore(new Corestore(dir))
  await removeDir(dir)
}
