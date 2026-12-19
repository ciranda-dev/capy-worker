// Account's methods that open a room and keep it in step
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
const { noop } = require('./account-store')

const UNLOCK_BATCH = 100 // ms messages unlocked one by one wait to go to the view together
const SECURE_KEYS = 'message-keys.json' // a secure room's message keys, in its directory
const MUTED = 'You’re muted in this room' // what a post there answers, which the view says

module.exports = class AccountRoomOpen {
  constructor(account) {
    this.account = account
  }

  // A secure room is in its own space's store, on its network
  // A room's message keys are in a file of their own, a secure room's in its directory,
  // and its prekeys' private halves in one next to it; a secure room has none
  _newRoom(id, opts, space = null) {
    const store = space ? space.store.session() : this.account.opener._roomStore(id)
    const net = space ? space.net : null
    const files = this._filesOf(id)
    const keys = new KeyStore(space ? path.join(space.dir, SECURE_KEYS) : files.keys)
    const prekeys = space ? null : new PreKeys(files.prekeys)
    const cleared = new Cleared(space ? null : files.cleared)
    const hidden = new Cleared(space ? null : files.hidden) // previews hidden here
    const dismissed = new Cleared(space ? null : files.reports) // reports let go
    // The writers refused here as a flood; a secure room keeps them in memory only
    const refusals = new Refusals(space ? null : files.refused)
    const room = new Room(store, this.account.swarm, {
      ...opts,
      // The list's pins, mutes and reads stay on the list, never in what a room keeps
      info: roomprefs.withoutPrefs(opts.info),
      elsewhere: (id) => this._usedElsewhere(room, id), // what a clear never takes
      net,
      identity: this.account.identity,
      wakeup: space ? null : this.account.wakeup, // never a secure room's
      keys,
      prekeys,
      cleared,
      hidden,
      dismissed,
      refusals,
      big: space ? null : this.account.bigFiles, // a secure room keeps no files
      // A room's Files go only over direct connections
      filesLink: directOnly({
        swarm: this.account.swarm,
        relayed: this.account.relayed || undefined
      }),
      // What a clear took leaves the disk too (reclaim.js)
      onfreed: (bytes) => this.account.reclaim?.soon(bytes)
    })
    if (space) space.room = room
    return room
  }

  // Whether a core (its discovery key, hex) is one the account or another open room uses
  // a room's clears never take it, whatever a message of that room names
  _usedElsewhere(room, id) {
    return Room.usedElsewhere([...this.account.rooms.values()], room, this.account.base, id)
  }

  // Where an open room's own files go, or null without a directory for them: its message keys,
  // its prekeys' private halves, the files freed up here, the link previews
  // hidden here and the writers refused here as a flood
  _filesOf(id) {
    return {
      keys: this.account.keysDir ? path.join(this.account.keysDir, id + '.json') : null,
      prekeys: this.account.keysDir ? path.join(this.account.keysDir, id + '.prekeys.json') : null,
      cleared: this.account.clearedDir ? path.join(this.account.clearedDir, id + '.json') : null,
      hidden: this.account.clearedDir
        ? path.join(this.account.clearedDir, id + '.previews.json')
        : null,
      // The reports to the room's owner and admins let go of here (Dismiss)
      reports: this.account.clearedDir
        ? path.join(this.account.clearedDir, id + '.reports.json')
        : null,
      refused: this.account.clearedDir
        ? path.join(this.account.clearedDir, id + '.refused.json')
        : null,
      // How many versions of each of its Files keep their bytes here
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

  // Every room opens the same way, whether it is new, joined or reopened. A leave waits for an
  // opening on its way (_forgetNow)
  _openRoom(id, room) {
    const opening = this._openNow(id, room)
    const done = () => this.account._opening.delete(id)
    this.account._opening.set(id, opening)
    opening.then(done, done)
    return opening
  }

  async _openNow(id, room) {
    this.account.rooms.set(id, room)
    try {
      await room.ready()
    } catch (err) {
      this.account.rooms.delete(id) // free to try another invite
      throw err
    }
    if (this.account.mirror) await this.account.mirror.addRoom(room)
    // What this device writes there wakes the members whose phones are closed (push.js), and then
    // their watches, so a phone's push is asked first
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
      sent: new Set(), // ids of the messages the view already has
      members: null, // what the view was last sent, as JSON
      receipts: null,
      delivered: null, // who has the room's messages, as the view was last sent it
      pins: null,
      reactions: null,
      oldest: null, // the oldest message id the view holds, for its reactions
      owner: null, // the owner's identity key, as of the last refresh
      roles: new Map(), // the admins and moderators (hex -> role), as of the last refresh
      read: '', // the newest message id this identity has read
      readSaid: '', // and the newest one a receipt said (none goes while you're hidden)
      readTimer: null,
      deliver: '', // the newest message id this device has
      deliverWritten: '', // and the newest one a record said
      deliverAt: 0, // when the last record went out
      deliverTimer: null,
      unlocked: new Set(), // ids of messages unlocked since the view was last told
      unlockTimer: null,
      call: null, // while you're in the room's call: { id, start, since, tally, talks, heard, timer }
      calls: new Set(), // ids of the calls this device was in, which it may add segments to
      callsSent: null, // the room's calls the view was last sent, as JSON
      tasksSent: null, // and its tasks
      checkinsSent: null, // and its daily check-ins
      decisionsSent: null, // and a signature of its decisions
      filesSent: null, // and of its Files
      clips: new Map(), // clip id -> what the view was last sent of it, while it records
      notes: new Map(), // call id -> what the view was last sent of its shared notes
      boards: new Map(), // board id -> what the view was last sent of it, while it watches it
      meetingsSent: null, // the room's meetings the view was last sent, as JSON
      agendaSent: null, // the agenda of the call you're in, likewise
      pollsSent: null, // and the results of its polls
      roomPollsSent: null, // the room's polls, proposals and approvals, likewise
      proposalsSent: null,
      approvalsSent: null,
      banned: new Set(), // the identities the room's owner keeps out, as of the last refresh
      muted: new Set(), // and the ones muted in its chat
      hidden: new Set(), // ids of messages from people this identity blocked, not sent to the view
      erasing: false, // a secure room on its way out
      photo: photoUrl(await room.details.getPhoto()), // its picture, a data URL, or null
      askToJoin: false, // whether its calls ask to join, as of the last refresh
      asksSent: null, // and who asks, as the view was last sent it
      recordingRuleSent: null, // who may record its calls, as the view was last sent it
      deniedAt: null, // when your last ask here was denied
      leaving: false, // a room this identity left, on its way out
      left: false // this device left a secure room's call two or more were in
    }
    if (this.account.identity) {
      const mine = await room.people.getReceipt(this.account.identity.key)
      if (mine) live.read = live.readSaid = mine.until
    }
    // Pushed on peers' events and timers that don't wait for it: a refresh that fails (the room
    // closing under it) is said, and still rejects for the few that do wait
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
    // The blob server serves a message's own core only to a view this device would
    // fetch it for by itself, or that a person asked for; with the switch on, what isn't decided
    // yet, as before
    room.serves = (messageId) =>
      room.asked.has(messageId) ||
      (room.fetches.get(messageId) ?? this.account.privacy.downloads) === true
    // A secure room names only its members from the start, and an open one knows whom it
    // keeps out before anyone on its topic is told anything
    const members = room.secure ? await room.members.getMemberKeys() : null
    if (!room.secure) live.banned = await room.people.getBanned()
    live.revoked = await room.members.getRevoked() // lineages it keeps revoked (lineage.js)
    await this.account.callState._refreshRoles(live) // who lets people into its calls, from the start
    live.presence = this.account.callState._watchPeers(id, room, live, members)
    // Message keys (wired to the presence by _watchPeers): what a key or a delete changes
    // goes to the view
    room.on('unlocked', (ids) => this._unlockedSoon(id, live, ids))
    room.on('deleted', (ids) => {
      this.account.transfers._dropTransfers(id, ids).catch(noop)
      for (const messageId of ids) this.account.transfers.unwatchFiles(id, messageId)
      this._changed(id, live, ids).catch(noop)
    })
    room.on('previews-removed', (ids) => this._changed(id, live, ids).catch(noop))
    // What was edited reads anew in the view, which notifies nobody of it
    room.on('edited', (ids) => this._changed(id, live, ids).catch(noop))
    // A writer this device judged a flood (or couldn't link): it's refused and its core
    // stopped here; the view shows the person as paused so an admin can remove them. The ones the
    // room said while it opened, before this listened, are said now
    const flooding = ({ key, reason, identity }) =>
      this.account.emit('writer-flooding', id, { key, reason, identity })
    room.on('writer-flooding', flooding)
    room.floods.forEach(flooding)
    // This room (a secure one of more than 8) refused someone whose app can't hold it
    room.on('older-joiner', () => this.account.emit('older-joiner', id))
    // This device's downloads of the room's Files, as they go. One that finished keeps the
    // versions whose bytes are here to their number, never the one that came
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
    // The list says when this device can't write in the room (a member has to let it in
    // again), and the room gets this identity's profile once it can
    room.base.on('writable', () => {
      this.account.emit('update')
      this._publishProfile(room).catch(noop)
    })
    room.base.on('unwritable', () => this.account.emit('update'))
    // (lost.js): the list says the room waits once this device saw what it last wrote there
    // missing here (it writes there again from the next start that has it all)
    room.base.on('lost', () => this.account.emit('update'))
    this.account._live.set(id, live)
    // The device that created the room names its owner, rooms from before 2.3 included
    if (
      this.account.identity &&
      room.isCreator &&
      room.base.canWrite &&
      (await room.getOwner()) === null
    ) {
      await room.people.setOwner()
    }
    await this._publishProfile(room)
    if (this.account.identity && !room.secure) await this._claim(room) // a secure room stays on its device
    await live.push()
  }

  // This device's writer in the room says it is this device, devices removed from the
  // account are removed from the room too, if they had a writer here, and a writer the room no
  // longer takes while this device is in the account (it was removed, and came back) asks the
  // room's members to take it again
  async _claim(room) {
    const claim = async () => {
      const mine = await this.account.view.get('@capy/devices', {
        key: this.account.base.local.key
      })
      if (mine) await room.members.claim(this.account.base.local.key, mine.at)
    }
    // A write here fails when the room stops letting this device write meanwhile
    const claimed = () => claim().catch(noop)
    const ask = () => this._askAgain(room)
    room.base.on('writable', claimed)
    room.base.on('unwritable', ask)
    if (!room.base.writable) ask()
    await claimed()
    for (const device of await this.account.view.find('@capy/devices', {}).toArray()) {
      if (device.removed) await room.members.removeDevice(device.key, device.removed).catch(noop)
    }
    // And the lineages the account revoked, in every room, writer here or not (lineage.js)
    // (the account keeps only this identity's: its route takes no other)
    for (const { device, lineage, at } of await revocationsOf(this.account.view)) {
      await room.members.revokeDevice(device, lineage, at).catch(noop)
    }
  }

  // A room asked again to take this device's writer, while this device is in the account
  _askAgain(room) {
    if (this.account.base.writable && !this.account.removed) room.askAgain()
  }

  // A room that doesn't have this identity's newest profile gets it, once this device can write
  // there (_openRoom)
  async _publishProfile(room) {
    if (!this.account.profile || !room.base.canWrite) return
    const current = await room.people.getProfile(this.account.identity.key)
    if (current && current.at >= this.account.profile.at) return
    await room.setProfile(this.account.profile)
  }

  // The blob server asks which room has a blobs core, and the key that decrypts it (null for
  // one written before); a core no room opened as blobs isn't served
  _blobsOf(key) {
    const id = idEnc.normalize(key)
    for (const { room } of this.account._live.values()) {
      if (room.clips.hasBlobs(id)) return { key, encryptionKey: room.clips.blobKeyOf(id) }
    }
    return null
  }

  // Messages the view has that changed on this device: deleted, or their key came
  // the key box opens a sealed message at a time, and a phone redrew its chat for each:
  // what was unlocked in the next UNLOCK_BATCH ms goes to the view in one 'messages-changed'
  _unlockedSoon(id, live, ids) {
    for (const messageId of ids) live.unlocked.add(messageId)
    if (live.unlockTimer) return
    live.unlockTimer = setTimeout(() => {
      live.unlockTimer = null
      const all = [...live.unlocked]
      live.unlocked.clear()
      this._changed(id, live, all).catch(noop)
      live.push() // a report of an edited message reads its new text once the edit's key is here
    }, UNLOCK_BATCH)
    live.unlockTimer.unref()
  }

  async _changed(id, live, ids) {
    const messages = []
    for (const messageId of ids) {
      if (live.sent.has(messageId)) messages.push(await live.room.getMessage(messageId))
    }
    // As the view shows them: a reply with its quote
    if (messages.length > 0) {
      this.account.emit(
        'messages-changed',
        id,
        await this.account.messages._views(live.room, messages)
      )
    }
    live.push() // pins, quotes of them, and the rest
  }

  _room(id) {
    const room = this.account.rooms.get(id)
    if (!room || !room.opened) throw new Error('Room not found')
    return room
  }

  // A room this identity may post in now: not one whose owner or an admin removed you, nor
  // one where you're muted, as the room says now. Apply would skip the post anyway
  async _posting(id) {
    const room = this._room(id)
    if (this.account._live.get(id).banned.has(this.account.me)) throw new Error(REMOVED)
    if (this.account.identity && (await room.people.isMuted(this.account.identity.key))) {
      throw new Error(MUTED)
    }
    return room
  }

  // A room that keeps files, recordings and notes: any but a secure one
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
