const ReadyResource = require('ready-resource')
const AccountOpen = require('./account-open')
const AccountDevices = require('./account-devices')
const AccountLinks = require('./account-links')
const AccountRooms = require('./account-rooms')
const AccountMessages = require('./account-messages')
const AccountMembers = require('./account-members')
const AccountRoomSettings = require('./account-room-settings')
const AccountTransfers = require('./account-transfers')
const AccountCalls = require('./account-calls')
const AccountCallTools = require('./account-call-tools')
const AccountCallState = require('./account-call-state')
const AccountTasks = require('./account-tasks')
const AccountBoards = require('./account-boards')
const AccountRoomfiles = require('./account-roomfiles')
const AccountHistory = require('./account-history')
const AccountBallots = require('./account-ballots')
const AccountMeetings = require('./account-meetings')
const AccountCheckins = require('./account-checkins')
const AccountContacts = require('./account-contacts')
const AccountStatus = require('./account-status')
const AccountRoomOpen = require('./account-room-open')
const AccountRefresh = require('./account-refresh')
const AccountErase = require('./account-erase')
const debounce = require('debounceify')
const logged = require('./logged')
const BlobServer = require('./blobserver')
const BlindPairing = require('blind-pairing')
const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const Room = require('./room')
const {
  Answer,
  inviteOf,
  platformOf,
  applyDevice,
  applyRemoval,
  applyDeviceKey,
  applyDeviceName,
  applyPinReset,
  applyPinApproval
} = require('./devices')
const { applyRevocation, signedIn } = require('./lineage')
const { CallLog, LagMeter } = require('./calllog')
const { KnownPeers } = require('./peers')
const { SEND_FILE } = require('./files')
const { Pace } = require('./fetching')
const { record } = require('./checks')
const { Recordings } = require('./recordings')
const { signable } = require('./identity')
const { isContactRecord } = require('./trust')
const roomprefs = require('./roomprefs')
const { Pusher } = require('./push')
const { privacyOf } = require('./rules')
const { TIMED_STATUSES, deviceOnly, localKeyOf, localOf, randomId } = require('./account-store')
const { closeIncoming } = require('./incoming')

const TALK_EVERY = 5 * 1000 // ms between the batches of when your voice detector heard you
const SEEN_EVERY = 60 * 60 * 1000 // ms between the notes of when this device was last open
// ms after which a device that was let in and never opened the account is taken off the list by
// itself (_retire): it never took the answer, or went on without it
const UNOPENED_FOR = 24 * 60 * 60 * 1000
// ms between blind-pairing's looks on the DHT (7 minutes by default): two devices that come
// online at the same moment can miss each other's announce, and meet on the next look
const POLL = 60 * 1000
// The recap a call leaves when it ends: a device that left while others stayed looks
// again every `every` ms, up to `tries` times; once nobody is in the call it waits `settle` ms
// (and up to `jitter` more, so the devices that saw it end together don't write in a step) for the
// last records to come, then writes the recap if the room has none yet
const RECAP_WATCH = { every: 2000, tries: 60, settle: 3000, jitter: 1500 }

class Account extends ReadyResource {
  // Whether this device already has the account of the identity whose namespace is `store`
  // (hasAccount below)
  static hasAccount(store) {
    return hasAccount(store)
  }

  // Where a device being linked will open the account, in the identity's
  // namespace `store` (closed after): a new place, so the writer it gives the words device was
  // never any account's. Resolves with that writer's key; the account opens there next
  static async linkAt(store) {
    const pointer = store.get({ name: 'capy-account', valueEncoding: 'json' })
    await pointer.ready()
    const location = 'account-' + randomId().slice(0, 16)
    await pointer.append({ name: location })
    await pointer.close()
    const key = await localKeyOf(store.namespace(location))
    await store.close()
    return key
  }

  // preview(source, type): a photo's or a video's preview and size (workers/previews.js,
  // Bare-only), or nothing; without it files are shared with no preview. linkPreview(link): the
  // card of a link typed in the composer (lib/linkpreview.js over workers/web.js), or
  // null; without it no link gets one. mirror: the blind
  // peers that keep the account and its rooms available (blind.js), or null. wakeup
  // the worker's one protomux-wakeup, given to each open room's Autobase, never a
  // secure room's (it keeps its own, on its own network), or null. secureDir:
  // where secure rooms keep their stores and what opens them again while they last, a directory
  // each; without it there are none. unbackup(dir): marks a secure room's directory to be
  // skipped by the system's backup (done by main on a Mac), or null; sealer: what seals
  // its room.json with the system's keychain (seal.js), or null (written plain).
  // device: what this device is ({ platform }, os.platform(); the list calls it by its
  // type and a code from its writer key, devices.deviceLabel, never by the computer's name).
  // pair: with no account here yet, ask your other devices for theirs instead of starting one;
  // rejoin: a device removed earlier asks to come back (the words were typed again). origin: how
  // a new account began, 'created' with the identity or 'started' after a restore.
  // keysDir: where each room's message keys are kept (a file per room); without it they
  // live in memory only. clearedDir: likewise, which messages' files this device cleared to free
  // up space. peersFile: where the devices of your rooms' members that the swarm
  // stays connected to are kept (peers.js); without it, in memory only. extension: the worker's
  // optional package (main.js), whose open(account) is this account's `extension` once it opens
  constructor(
    store,
    swarm,
    {
      identity = null,
      privacy = {},
      preview = null,
      linkPreview = null,
      mirror = null,
      wakeup = null,
      secureDir = null,
      unbackup = null,
      sealer = null,
      device = {},
      pair = false,
      rejoin = false,
      origin = 'started',
      seenEvery = SEEN_EVERY,
      unopenedFor = UNOPENED_FOR,
      talkEvery = TALK_EVERY,
      recapWatch = RECAP_WATCH,
      keysDir = null,
      clearedDir = null,
      recordingsDir = null,
      peersFile = null,
      relayed = null,
      bigFiles = null,
      bigOver = SEND_FILE,
      reclaim = null,
      joined = null,
      bootstrap = null,
      extension = null
    } = {}
  ) {
    super()
    this.opener = new AccountOpen(this)
    this.devices = new AccountDevices(this)
    this.links = new AccountLinks(this)
    this.roomList = new AccountRooms(this)
    this.messages = new AccountMessages(this)
    this.members = new AccountMembers(this)
    this.roomSettings = new AccountRoomSettings(this)
    this.transfers = new AccountTransfers(this)
    this.calls = new AccountCalls(this)
    this.callTools = new AccountCallTools(this)
    this.callState = new AccountCallState(this)
    this.tasks = new AccountTasks(this)
    this.boards = new AccountBoards(this)
    this.roomFiles = new AccountRoomfiles(this)
    this.history = new AccountHistory(this)
    this.ballots = new AccountBallots(this)
    this.meetings = new AccountMeetings(this)
    this.checkins = new AccountCheckins(this)
    this.contactBook = new AccountContacts(this)
    this.readState = new AccountStatus(this)
    this.roomOpen = new AccountRoomOpen(this)
    this.refresher = new AccountRefresh(this)
    this.erase = new AccountErase(this)
    this.store = store
    this._extension = extension
    this.extension = null
    // A device that was just linked opens the account its words device let it into
    // ({ key, encryptionKey }); and on a words device, what makes a new device's lineage from the
    // words (the session's: identity.bootstrapFor), for a device the person accepts here
    this.joined = joined
    this.bootstrap = bootstrap
    this._deviceLink = null // the device link this device shows (link.js), while it lives
    this._watchLink = null // the watch this device links, while it does (watchlink.js)
    this._pinAsk = null // this device's PIN reset, while it waits: { nonce, at, expires }
    this._pinResetsSent = null // the other devices' asks the view was last sent, as JSON

    // Gives the disk back after a delete (reclaim.js: the store's database keeps
    // what a clear or a purge took until it compacts); null in a test that has none
    this.reclaim = reclaim
    this._uploads = new Map() // room id -> its upload going in (one after the other), settled
    this._keeps = new Map() // room id -> how many versions of each file keep their bytes here
    this.swarm = swarm
    this.identity = identity
    // Big files (bigfiles.js): their own store, served only on direct connections, and
    // the size over which a file is one; the ones coming in, by room id/message id
    this.bigFiles = bigFiles
    this.bigOver = bigOver
    this._transfers = new Map()
    this._incoming = new Map() // chat files coming in, by room id/message id (incoming.js)
    this.pace = new Pace() // a sender's clips that came by themselves, a minute
    this.relayed = relayed // tells whether a connection goes through a blind relay
    // A line a second of what this device measured in the call you're in, for a bug
    // report (calllog.js), and how late this worker's event loop runs meanwhile
    this.callLog = new CallLog()
    this.lag = new LagMeter()
    this.lastLag = null // the lag of the last second of the call, ms
    this.preview = preview
    this.linkPreview = linkPreview
    this.mirror = mirror
    this.wakeup = wakeup
    // A closed phone woken by what this device writes (push.js), through the
    // blind peers that keep the rooms
    this.pusher = mirror
      ? new Pusher({ send: (core, opts, kind) => mirror.notify(core, opts, kind) })
      : null
    this.privacy = privacyOf(privacy)
    this.device = { platform: platformOf(device.platform) }
    this.pair = pair
    this.rejoin = rejoin
    this.origin = origin
    this.seenEvery = seenEvery
    this.unopenedFor = unopenedFor
    this.talkEvery = talkEvery // ms between your talking times going to the room
    this.recapWatch = { ...RECAP_WATCH, ...recapWatch }
    this._recapTimers = new Set() // the waits for a call to end, to clear them when closing
    this.profile = null // { name, look, status, at, photo }, the last one this identity set
    // The status you picked ('active', 'away', 'busy' or, 1.0.12, 'invisible') and when it
    // ends. The account may hold an 'auto' an app before 1.0.11 wrote: that is Active (statusNow)
    this.status = { status: 'active', until: 0, at: 0 }
    this.statusTimer = null
    // Identity and trust: identity key (hex) -> { verified, blocked, name, at }, the
    // people this identity verified or blocked, as its account keeps them
    this.contacts = new Map()
    this.base = null
    this.location = '' // the namespace of this identity's store the account lives in
    this.pairing = false // waiting for another device to let this one in
    this.removed = false
    this.rooms = new Map() // room id -> Room, from the moment it starts opening
    this.refused = new Map() // room id -> why a room from another device of yours said no
    this.broken = new Set() // and the ones of them that didn't open here (roomList._unopened)
    this._live = new Map() // room id -> what the view is shown of it, once the room is open
    // The rooms this device holds (it was in them: their key is here) that weren't open yet
    // at the start, which the list says are opening, not coming over (getRooms)
    this._here = new Set()
    this.blind = new BlindPairing(swarm, { poll: POLL })
    this._pointer = store.get({ name: 'capy-account', valueEncoding: 'json' })
    this._ask = null // asking your other devices to let this one in
    this._answer = null // letting your other devices in
    this._merge = null // a fresh account looking for the one you had before
    this._writers = new Map() // location -> this store's writer key there (opener._mine)
    this._fresh = null // resolves the ask with null: start an account here instead
    this._ready = false
    this._devicesSent = null
    this._seenTimer = null
    this._topic = null // the swarm's discovery of the identity's topic
    this._sync = debounce(() => this._onChange())
    this._trust = debounce(() => this.contactBook._trustChanged()) // contacts changed
    // Room id -> the pin, mute or read asked on this device, on its way to the list
    this._prefs = new Map()
    this._writePrefs = debounce(() => this.readState._flushPrefs())
    // Rejects what _open still waits for (an answer, being let in) once the account closes
    this._closed = new Promise((resolve, reject) => {
      this._abort = reject
    })
    this._closed.catch(noop)
    this.secureDir = secureDir
    this.unbackup = unbackup
    this.sealer = sealer
    this.unreadable = 0 // secure rooms erased at this start because their file didn't open
    this.keysDir = keysDir
    this.clearedDir = clearedDir
    this.recordings = recordingsDir ? new Recordings(recordingsDir) : null
    // Your rooms' members' devices, kept connected with the swarm's joinPeer (peers.js)
    this.knownPeers = new KnownPeers(swarm, { file: peersFile })
    // room id -> a secure room's { dir, store, net, file, room, eraseAt, verified, timer }
    this._spaces = new Map()
    this._forget = false // closing for a log out: secure rooms go with it
    this._erasing = new Map() // room id -> the erase on its way
    this._opening = new Map() // room id -> its _openRoom on its way
    this._forgetting = new Map() // room id -> a leave's forgetting on its way
    // Invite topic -> a join on its way: { id, room, cancelled, done }
    this._joins = new Map()
    // Serves the pieces of video messages to the view over local HTTP links, as the docs'
    // live camera does; one for all rooms, which it finds in the store by key. An encrypted
    // blobs core is read with its room's key, and a message's own core with its
    // message's. It serves only the blobs cores the rooms opened, never another core of the
    // store, nor a deleted message's, and is locked to this device (blobserver.js)
    this.blobServer = new BlobServer(this.store.session(), {
      resolve: (key) => this.roomOpen._blobsOf(key)
    })
    // The generated router refuses to dispatch until every route has a handler. add-room,
    // set-profile, the contacts and the devices belong to the account; the others are room
    // operations
    this.router = new Dispatch.Router()
    // An entry's pins, mutes and reads (info.prefs) merge field by field with what the list
    // had (roomprefs.js): one from before 1.0.11, a rename or a join, keeps them as they were
    this.router.add('@capy/add-room', async (data, context) => {
      const current = await context.view.get('@capy/rooms', { id: data.id })
      await context.view.insert('@capy/rooms', roomprefs.applied(current, data))
    })
    this.router.add('@capy/set-profile', Room.applyProfile)
    this.router.add('@capy/add-extension-record', async (data, context) => {
      if (await context.view.get('@capy/extension-records', data)) return
      await context.view.insert('@capy/extension-records', data)
    })
    this.router.add('@capy/set-device', (data, context) => applyDevice(data, context, this.me))
    this.router.add('@capy/remove-device', (data, context) => {
      return applyRemoval(data, context, this.me, context.key)
    })
    // What each device is (its lineage, or that it keeps the words), a removed
    // device's lineage revoked (lineage.js), and a PIN reset asked and approved
    this.router.add('@capy/set-device-key', (data, context) => {
      return applyDeviceKey(data, context, this.me, context.key)
    })
    // (in the account, this identity's only: no other identity's devices are on its list)
    this.router.add('@capy/revoke-device', (data, context) => {
      return applyRevocation(data, context, context.key, this.me)
    })
    this.router.add('@capy/ask-pin-reset', (data, context) => {
      return applyPinReset(data, context, this.me, context.key)
    })
    this.router.add('@capy/approve-pin-reset', (data, context) => {
      return applyPinApproval(data, context, this.me, context.key)
    })
    // The name the person gave a device (Settings → Devices → Rename)
    this.router.add('@capy/set-device-name', (data, context) => {
      return applyDeviceName(data, context, this.me, context.key)
    })
    // Someone this identity verified or blocked: only its own devices write them, signed
    // for this account; the newest word wins
    this.router.add('@capy/set-contact', async (data, context) => {
      if (!this.identity || !isContactRecord(data) || !b4a.equals(data.by, this.identity.key)) {
        return
      }
      const signed = signable.contact(this.hex, data)
      if (!(await signedIn(context.view, data.proof, signed, this.me))) return // lineage
      const current = await context.view.get('@capy/contacts', { key: data.key })
      if (current && current.at > data.at) return
      await context.view.insert('@capy/contacts', data)
    })
    // A room this identity left: every device of it closes the room, and the list says
    // so from then on (it can't forget the room's own record); the first word is kept
    this.router.add('@capy/forget-room', async (data, context) => {
      if (!record.forgottenRoom(data)) return
      if (await context.view.get('@capy/forgotten-rooms', { id: data.id })) return
      await context.view.insert('@capy/forgotten-rooms', data)
    })
    // The status this identity picked: only its own devices write it, signed for this
    // account, and the newest word wins. It goes in the account, so every device of yours
    // follows it
    this.router.add('@capy/set-status', async (data, context) => {
      if (!record.status(data) || !this.identity) return
      if (!b4a.equals(data.key, this.identity.key)) return
      if (!(await signedIn(context.view, data.proof, signable.status(data), this.me))) return
      const current = await context.view.get('@capy/status', { key: data.key })
      if (current && current.at >= data.at) return
      await context.view.insert('@capy/status', data)
      this.status = { status: data.status, until: data.until, at: data.at }
      this.readState._statusChanged()
    })
    this.router.add('@capy/set-ban', invalidOp)
    this.router.add('@capy/set-mute', invalidOp)
    this.router.add('@capy/purge-member', invalidOp)
    this.router.add('@capy/add-report', invalidOp) // a room's
    this.router.add('@capy/leave-room', invalidOp)
    this.router.add('@capy/rename-room', invalidOp)
    this.router.add('@capy/set-room-photo', invalidOp)
    this.router.add('@capy/set-ask-to-join', invalidOp)
    this.router.add('@capy/set-recording-rule', invalidOp)
    this.router.add('@capy/set-vote', invalidOp) // a room's
    this.router.add('@capy/close-ballot', invalidOp)
    this.router.add('@capy/set-proposal', invalidOp)
    this.router.add('@capy/pick-time', invalidOp)
    this.router.add('@capy/approve-minutes', invalidOp)
    this.router.add('@capy/add-writer', invalidOp)
    this.router.add('@capy/add-invite', invalidOp)
    this.router.add('@capy/claim-writer', invalidOp)
    this.router.add('@capy/add-message', invalidOp)
    this.router.add('@capy/set-receipt', invalidOp)
    this.router.add('@capy/set-delivered', invalidOp)
    this.router.add('@capy/set-pin', invalidOp)
    this.router.add('@capy/set-owner', invalidOp)
    this.router.add('@capy/add-video', invalidOp)
    this.router.add('@capy/add-segment', invalidOp)
    this.router.add('@capy/add-talk', invalidOp)
    this.router.add('@capy/set-attendance', invalidOp)
    this.router.add('@capy/set-minutes', invalidOp)
    this.router.add('@capy/set-canvas', invalidOp)
    this.router.add('@capy/lock-canvas', invalidOp)
    this.router.add('@capy/set-note', invalidOp)
    this.router.add('@capy/set-recap', invalidOp)
    this.router.add('@capy/set-meeting', invalidOp)
    this.router.add('@capy/set-occurrence', invalidOp)
    this.router.add('@capy/set-rsvp', invalidOp)
    this.router.add('@capy/set-call-meeting', invalidOp)
    this.router.add('@capy/set-call-agenda', invalidOp)
    this.router.add('@capy/set-task', invalidOp)
    this.router.add('@capy/set-checkin', invalidOp)
    this.router.add('@capy/set-decision', invalidOp)
    this.router.add('@capy/set-poll', invalidOp)
    this.router.add('@capy/set-board', invalidOp)
    this.router.add('@capy/set-room-file', invalidOp)
    this.router.add('@capy/set-settings', invalidOp)
    this.router.add('@capy/add-member', invalidOp)
    this.router.add('@capy/erase-room', invalidOp)
    this.router.add('@capy/set-reaction', invalidOp)
    this.router.add('@capy/delete-message', invalidOp)
    this.router.add('@capy/edit-message', invalidOp) // a room's
    this.router.add('@capy/hide-preview', invalidOp)
    this.router.add('@capy/set-role', invalidOp)
    this.router.add('@capy/set-prekey', invalidOp)
  }

  get view() {
    return this.base.view
  }

  // The account's key as hex: what its contacts sign
  get hex() {
    return b4a.toString(this.base.key, 'hex')
  }

  // This identity's key as hex, or null without one
  get me() {
    return this.identity ? this.identity.hex : null
  }

  // The account goes on the swarm, as the docs' ChatAccount: every device of yours that is in
  // it replicates it, and each lets the others in (devices.Answer)
  async _open() {
    // Up from the start, so blind-pairing keeps its channels on the identity's topic while
    // this device asks (it lets nobody in until this device's account is open). The topic is
    // also joined on its own: blind-pairing joins and leaves it as its asks come and go, and
    // the devices of one identity keep a connection on it
    if (this.identity) {
      this._answer = new Answer(this.blind, this.identity, (asked, invite) =>
        this.opener._letIn(asked, invite)
      )
      this._topic = this.swarm.join(inviteOf(this.identity.pairingSecret).discoveryKey)
    }
    try {
      await this.knownPeers.load() // dialed as their rooms open
      await this.opener._openAccount()
    } catch (err) {
      await this._ask?.close()
      await this._answer?.close()
      await this._topic?.destroy()
      await this.base?.close()
      await this.blind.close()
      await this._pointer.close()
      throw err
    }
    if (this.identity) {
      await this.devices._seen()
      await this.links._sayWords().catch(noop) // a device that keeps the words says so
      await this.devices._retire().catch(noop) // a list to tidy never keeps the account from opening
      this._seenTimer = setInterval(() => {
        this.devices
          ._seen()
          .then(() => this.devices._retire())
          .catch(noop)
      }, this.seenEvery)
      this._seenTimer.unref() // no timer keeps a phone's worker from going idle (main.js)
      if (this.base.canWrite && !(await this.opener._original())) await this.opener._startMerge()
    }
    await this._syncProfile()
    await this._syncStatus()
    this.readState._statusChanged() // the view hears the status as the account opens (Active if none)
    await this.contactBook._loadContacts()
    await this.blobServer.listen()
    if (this.secureDir) await this.roomList._openSecure()
    await this.roomList.openRooms()
    this._ready = true // from here on, changes from other devices are followed (_onChange)
    await this._sync()
    if (!this._extension) return
    try {
      this.extension = await this._extension.open(this)
    } catch (err) {
      logged('extension')(err) // the account opens without it
    }
  }

  // What changed on another device: the profile, the rooms on the list, the devices
  async _onChange() {
    if (!this._ready || this.closing) return
    await this._syncProfile()
    await this._syncStatus()
    await this._syncRooms()
    await this._syncDevices()
    await this.links._syncPinResets()
  }

  // The status another device of yours picked
  async _syncStatus() {
    if (!this.identity) return
    const saved = await this.view.get('@capy/status', { key: this.identity.key })
    if (!saved) return
    if (this.status.at >= saved.at) return // an older word, read before a newer one landed
    this.status = { status: saved.status, until: saved.until, at: saved.at }
    this.readState._statusChanged()
  }

  async _syncProfile() {
    if (!this.identity) return
    const saved = await this.view.get('@capy/profiles', { key: this.identity.key })
    if (!saved || (this.profile && this.profile.at >= saved.at)) return
    const { name, look, status, at, photo } = saved
    this.profile = { name, look, status, at, photo }
    this.emit('profile', this.profile)
    for (const id of this._live.keys()) await this.roomOpen._publishProfile(this.rooms.get(id))
  }

  // A room another device of yours made or joined opens here too, in the background: it pairs
  // with its invite through whoever in it is online. A room only for the device it's on (a
  // secure room: info.secure or info.ephemeral) stays there
  // A room this identity left on another device goes from this one
  async _syncRooms() {
    const forgotten = await this._forgotten()
    for (const id of forgotten) {
      if (this.rooms.has(id) || this.refused.has(id)) {
        await this.roomList._forgetRoom(id).catch(noop)
      }
    }
    for (const item of await this.view.find('@capy/rooms', {}).toArray()) {
      if (this.rooms.has(item.id) || this.refused.has(item.id) || forgotten.has(item.id)) continue
      if (!deviceOnly(item)) this._openLater(item)
    }
  }

  // The ids of the rooms on the list this identity left
  async _forgotten() {
    const gone = await this.view.find('@capy/forgotten-rooms', {}).toArray()
    return new Set(gone.map((room) => room.id))
  }

  // A room that says no to this device (its owner keeps your identity out) stays on the
  // list as refused, and isn't asked again until the app starts again or its invite is joined
  // (roomList._joinRefused)
  _openLater(item) {
    const room = this.roomOpen._newRoom(item.id, {
      name: item.name,
      info: item.info,
      invite: item.invite
    })
    room.on('awaiting-writer', () => this.emit('update')) // the list says it waits (getRooms)
    this.roomOpen._openRoom(item.id, room).then(
      () => this.emit('update'),
      (err) => {
        if (!err.refused) return // closing; or tried again on the next change
        this.refused.set(item.id, err.message)
        this.emit('update')
      }
    )
  }

  async _syncDevices() {
    if (!this.identity) return
    const devices = await this.devices.getDevices()
    const json = JSON.stringify(devices)
    if (json !== this._devicesSent) {
      this._devicesSent = json
      this.emit('devices', devices)
    }
    if (!this.removed && (await this.devices._removedHere())) {
      this.removed = true
      this.emit('removed')
    }
  }

  close() {
    this._abort(new Error('The account closed'))
    return super.close()
  }

  // The session forgets the words (a log out, or another device removed this one): this
  // identity's secure rooms go with it. They're on no other device and in no account,
  // and a device that forgot who you are keeps none of them
  logout() {
    this._forget = true
    return this.close()
  }

  erasePlan() {
    return this.erase.erasePlan()
  }

  // A secure room outlives a quit, not a log out. An erase on its way finishes first
  async _close() {
    // A pin, a mute or a read being written goes on the list before the account closes
    if (this._writePrefs.running) await this._writePrefs.running
    clearInterval(this._seenTimer)
    clearTimeout(this.statusTimer) // a picked status that ends
    this._recapTimers.forEach(clearTimeout) // calls still being waited on
    this.lag.stop() // the call's lag meter
    await this.knownPeers.close() // the devices kept connected are let go
    await Promise.allSettled([...this._erasing.values(), ...this._forgetting.values()])
    for (const live of this._live.values()) {
      clearTimeout(live.readTimer)
      clearTimeout(live.deliverTimer)
      clearTimeout(live.unlockTimer)
      if (live.call) clearInterval(live.call.timer)
    }
    for (const live of this._live.values()) await live.presence.close()
    for (const transfer of this._transfers.values()) {
      await (await Promise.resolve(transfer).catch(noop))?.close()
    }
    for (const known of this._incoming.values()) await closeIncoming(known)
    this._incoming.clear()
    // A push in flight reads its room's view, so it finishes before the rooms close
    for (const { push } of this._live.values()) {
      if (push.running) await push.running
    }
    if (this._sync.running) await this._sync.running
    if (this._trust.running) await this._trust.running
    try {
      await this.extension?.close()
    } catch (err) {
      logged('extension')(err) // the account still closes all the way
    }
    if (this._forget) {
      await Promise.all([...this._spaces.keys()].map((id) => this.roomSettings._wipe(id)))
    }
    await Promise.all([...this.rooms.values()].map((room) => room.close()))
    await Promise.all([...this._spaces.keys()].map((id) => this.roomSettings._shut(id)))
    await this.blobServer.close()
    await this._merge?.close()
    await this._answer?.close()
    await this._deviceLink?.close() // a device link this device shows ends with it
    await this._watchLink?.close() // and a watch it links
    await this._topic?.destroy()
    await this.base.close()
    await this.blind.close()
    await this._pointer.close()
  }

  // Whether this device shows you online in your rooms: your online status on (the
  // switch an older window still sends) and your status anything but Invisible while it lasts.
  // Hidden, each room's hello names nobody, so the people there see you as not connected: no
  // typing, no Seen, no "has it" record. Your messages still go, and a call you join shows you to
  // its room while you're in it (presence's _shown). Read from the status the account keeps, so
  // a restart that saved Invisible hides you from the first hello
  get showsOnline() {
    return this.privacy.online && this.statusNow !== 'invisible'
  }

  // The status word the hellos say: Invisible says none of its own (an older app doesn't
  // know it); named while hidden, only in a call, it says Active
  get statusSaid() {
    return this.statusNow === 'invisible' ? 'active' : this.statusNow
  }

  // The status this device says: the Away, Busy or Invisible you picked, while it lasts,
  // and Active otherwise. Nothing on this computer is watched for it: how long it went unused, a
  // locked screen or a sleep say nothing to anyone. An 'auto' an app before 1.0.11 wrote in the
  // account (it followed the computer then), or a word this app doesn't know, is Active
  get statusNow() {
    const { status, until } = this.status
    if (!TIMED_STATUSES.includes(status)) return 'active'
    return !until || until > Date.now() ? status : 'active'
  }

  // What capy-enterprise's tests and capy-watch's tests, tools and vectors call on an account
  addMessage(...args) {
    return this.messages.addMessage(...args)
  }

  _room(id) {
    return this.roomOpen._room(id)
  }

  addRoom(...args) {
    return this.roomList.addRoom(...args)
  }

  createWatchLink(code) {
    return this.links.createWatchLink(code)
  }

  getRooms() {
    return this.roomList.getRooms()
  }

  answerWatchLink(accept) {
    return this.links.answerWatchLink(accept)
  }

  joinRoom(invite) {
    return this.roomList.joinRoom(invite)
  }

  addFiles(...args) {
    return this.transfers.addFiles(...args)
  }

  addFilePath(...args) {
    return this.transfers.addFilePath(...args)
  }

  startClip(...args) {
    return this.transfers.startClip(...args)
  }

  addClipChunk(...args) {
    return this.transfers.addClipChunk(...args)
  }

  endClip(...args) {
    return this.transfers.endClip(...args)
  }

  deleteMessage(roomId, messageId) {
    return this.messages.deleteMessage(roomId, messageId)
  }

  removeDevice(key) {
    return this.devices.removeDevice(key)
  }

  cancelJoin(invite) {
    return this.roomList.cancelJoin(invite)
  }

  _mutedOnList(roomId) {
    return this.roomList._mutedOnList(roomId)
  }

  getMembers(roomId) {
    return this.members.getMembers(roomId)
  }

  leaveRoom(roomId) {
    return this.roomSettings.leaveRoom(roomId)
  }

  renameRoom(roomId, name) {
    return this.roomSettings.renameRoom(roomId, name)
  }

  setRoomPrefs(...args) {
    return this.readState.setRoomPrefs(...args)
  }

  setStatus(...args) {
    return this.readState.setStatus(...args)
  }
}

// The router awaits its handlers, so this still rejects the dispatch (and apply skips it)
function invalidOp() {
  throw new Error('Invalid op')
}

// Nothing of an Autobase in this store yet: no block in its local core, and it never opened
// one (Autobase keeps the base it belongs to as the local core's referrer)
// Whether this device already has the account of the identity whose namespace is `store`
// it wrote in it here, where the account lives now (the pointer says where). A log
// out keeps it, so the same words open it again with no other device. `store` is closed after
async function hasAccount(store) {
  const pointer = store.get({ name: 'capy-account', valueEncoding: 'json' })
  await pointer.ready()
  const where = pointer.length > 0 ? await pointer.get(pointer.length - 1) : {}
  await pointer.close()
  const name = where.name || ''
  const at = name ? store.namespace(name) : store.session({ namespace: store.ns })
  const { length } = await localOf(at)
  await store.close()
  return length > 0
}

function noop() {}

module.exports = Account
