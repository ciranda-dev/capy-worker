const ReadyResource = require('ready-resource')
require('./corestore-attach')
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
const AccountComments = require('./account-comments')
const AccountQa = require('./account-qa')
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
const { MyNotes } = require('./my-notes')
const { signable } = require('./identity')
const { isContactRecord, isContactOfferRecord, isContactAddRecord } = require('./trust')
const roomprefs = require('./roomprefs')
const { Pusher } = require('./push')
const { privacyOf } = require('./rules')
const {
  TIMED_STATUSES,
  deviceOnly,
  localKeyOf,
  localOf,
  randomId,
  settles
} = require('./account-store')
const { closeIncoming } = require('./incoming')

const TALK_EVERY = 5 * 1000
const SEEN_EVERY = 60 * 60 * 1000
const UNOPENED_FOR = 24 * 60 * 60 * 1000
// blind-pairing polls every 7 min by default, so devices coming online together can miss
const POLL = 60 * 1000
const RECAP_WATCH = { every: 2000, tries: 60, settle: 3000, jitter: 1500 }

class Account extends ReadyResource {
  static hasAccount(store) {
    return hasAccount(store)
  }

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
      myNotesDir = null,
      extensionDir = null,
      peersFile = null,
      relayed = null,
      bigFiles = null,
      bigOver = SEND_FILE,
      reclaim = null,
      joined = null,
      bootstrap = null,
      readWords = null,
      takeWords = null,
      extension = null,
      relays = null,
      dhtBootstrap,
      release = null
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
    this.comments = new AccountComments(this)
    this.qa = new AccountQa(this)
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
    this.joined = joined
    this.bootstrap = bootstrap
    this.readWords = readWords
    this.takeWords = takeWords
    this._deviceLink = null
    this._watchLink = null
    this._wordsSend = null
    this._wordsIn = null
    this._pinAsk = null
    this._pinResetsSent = null

    this.reclaim = reclaim
    this._uploads = new Map()
    this._keeps = new Map()
    this.swarm = swarm
    this.identity = identity
    this.bigFiles = bigFiles
    this.bigOver = bigOver
    this._transfers = new Map()
    this._incoming = new Map()
    this.pace = new Pace()
    this.relayed = relayed
    this.callLog = new CallLog()
    this.lag = new LagMeter()
    this.lastLag = null
    this.preview = preview
    this.linkPreview = linkPreview
    this.mirror = mirror
    this.wakeup = wakeup
    this.relays = relays
    // the swarm's DHT nodes (undefined: HyperDHT's defaults), not the lineage `bootstrap`
    this.dhtBootstrap = dhtBootstrap ? [...dhtBootstrap] : undefined
    this.release = release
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
    this.talkEvery = talkEvery
    this.recapWatch = { ...RECAP_WATCH, ...recapWatch }
    this._recapTimers = new Set()
    this.profile = null
    this.status = { status: 'active', until: 0, at: 0 }
    this.statusTimer = null
    this.clearsTimer = null
    this.calendarBusy = false
    this.contacts = new Map()
    this.contactOffers = new Map()
    this.contactAdds = new Map()
    this.base = null
    this.location = ''
    this.pairing = false
    this.removed = false
    this.rooms = new Map()
    this.refused = new Map()
    this.broken = new Set()
    this._live = new Map()
    this._here = new Set()
    this.blind = new BlindPairing(swarm, { poll: POLL })
    this._pointer = store.get({ name: 'capy-account', valueEncoding: 'json' })
    this._ask = null
    this._answer = null
    this._merge = null
    this._writers = new Map()
    this._fresh = null
    this._ready = false
    this._devicesSent = null
    this._seenTimer = null
    this._topic = null
    this._sync = debounce(() => this._onChange())
    this._trust = debounce(() => this.contactBook._trustChanged())
    this._prefs = new Map()
    this._writePrefs = debounce(() => this.readState._flushPrefs())
    this._closed = new Promise((resolve, reject) => {
      this._abort = reject
    })
    this._closed.catch(noop)
    this.secureDir = secureDir
    this.unbackup = unbackup
    this.sealer = sealer
    this.unreadable = 0
    this.keysDir = keysDir
    this.clearedDir = clearedDir
    this.extensionDir = extensionDir
    this.recordings = recordingsDir ? new Recordings(recordingsDir) : null
    this.myNotes = myNotesDir ? new MyNotes(myNotesDir) : null
    this.knownPeers = new KnownPeers(swarm, { file: peersFile })
    this._spaces = new Map()
    this._forget = false
    this._erasing = new Map()
    this._opening = new Map()
    this._stalled = new Set()
    this._forgetting = new Map()
    this._joins = new Map()
    this.blobServer = new BlobServer(this.store.session(), {
      resolve: (key) => this.roomOpen._blobsOf(key)
    })
    this.router = new Dispatch.Router()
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
    this.router.add('@capy/set-device-key', (data, context) => {
      return applyDeviceKey(data, context, this.me, context.key)
    })
    this.router.add('@capy/revoke-device', (data, context) => {
      return applyRevocation(data, context, context.key, this.me)
    })
    this.router.add('@capy/ask-pin-reset', (data, context) => {
      return applyPinReset(data, context, this.me, context.key)
    })
    this.router.add('@capy/approve-pin-reset', (data, context) => {
      return applyPinApproval(data, context, this.me, context.key)
    })
    this.router.add('@capy/set-device-name', (data, context) => {
      return applyDeviceName(data, context, this.me, context.key)
    })
    this.router.add('@capy/set-contact', async (data, context) => {
      if (!this.identity || !isContactRecord(data) || !b4a.equals(data.by, this.identity.key)) {
        return
      }
      const signed = signable.contact(this.hex, data)
      if (!(await signedIn(context.view, data.proof, signed, this.me))) return
      const current = await context.view.get('@capy/contacts', { key: data.key })
      if (current && current.at > data.at) return
      await context.view.insert('@capy/contacts', data)
    })
    this.router.add('@capy/set-contact-offer', async (data, context) => {
      if (
        !this.identity ||
        !isContactOfferRecord(data) ||
        !b4a.equals(data.by, this.identity.key)
      ) {
        return
      }
      const signed = signable.contactOffer(this.hex, data)
      if (!(await signedIn(context.view, data.proof, signed, this.me))) return
      const current = await context.view.get('@capy/contact-offers', { id: data.id })
      if (current && current.at >= data.at) return
      await context.view.insert('@capy/contact-offers', data)
    })
    this.router.add('@capy/set-contact-add', async (data, context) => {
      if (!this.identity || !isContactAddRecord(data) || !b4a.equals(data.by, this.identity.key)) {
        return
      }
      const signed = signable.contactAdd(this.hex, data)
      if (!(await signedIn(context.view, data.proof, signed, this.me))) return
      const current = await context.view.get('@capy/contact-adds', {
        key: data.key,
        room: data.room
      })
      if (current && current.at >= data.at) return
      await context.view.insert('@capy/contact-adds', data)
    })
    this.router.add('@capy/forget-room', async (data, context) => {
      if (!record.forgottenRoom(data)) return
      if (await context.view.get('@capy/forgotten-rooms', { id: data.id })) return
      await context.view.insert('@capy/forgotten-rooms', data)
    })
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
    this.router.add('@capy/add-report', invalidOp)
    this.router.add('@capy/leave-room', invalidOp)
    this.router.add('@capy/rename-room', invalidOp)
    this.router.add('@capy/set-room-photo', invalidOp)
    this.router.add('@capy/set-ask-to-join', invalidOp)
    this.router.add('@capy/set-recording-rule', invalidOp)
    this.router.add('@capy/set-vote', invalidOp)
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
    this.router.add('@capy/set-segment-edit', invalidOp)
    this.router.add('@capy/set-speaker-name', invalidOp)
    this.router.add('@capy/set-glossary-term', invalidOp)
    this.router.add('@capy/set-recap', invalidOp)
    this.router.add('@capy/set-meeting', invalidOp)
    this.router.add('@capy/set-occurrence', invalidOp)
    this.router.add('@capy/set-rsvp', invalidOp)
    this.router.add('@capy/set-call-meeting', invalidOp)
    this.router.add('@capy/set-call-agenda', invalidOp)
    this.router.add('@capy/set-task', invalidOp)
    this.router.add('@capy/set-checkin', invalidOp)
    this.router.add('@capy/set-decision', invalidOp)
    this.router.add('@capy/set-decision-review', invalidOp)
    this.router.add('@capy/set-dissent', invalidOp)
    this.router.add('@capy/set-call-comment', invalidOp)
    this.router.add('@capy/set-call-question', invalidOp)
    this.router.add('@capy/set-question-mark', invalidOp)
    this.router.add('@capy/set-question-vote', invalidOp)
    this.router.add('@capy/add-slide', invalidOp)
    this.router.add('@capy/set-poll', invalidOp)
    this.router.add('@capy/set-board', invalidOp)
    this.router.add('@capy/set-room-file', invalidOp)
    this.router.add('@capy/set-settings', invalidOp)
    this.router.add('@capy/add-member', invalidOp)
    this.router.add('@capy/erase-room', invalidOp)
    this.router.add('@capy/set-reaction', invalidOp)
    this.router.add('@capy/delete-message', invalidOp)
    this.router.add('@capy/edit-message', invalidOp)
    this.router.add('@capy/hide-preview', invalidOp)
    this.router.add('@capy/set-role', invalidOp)
    this.router.add('@capy/set-prekey', invalidOp)
  }

  get view() {
    return this.base.view
  }

  get hex() {
    return b4a.toString(this.base.key, 'hex')
  }

  get me() {
    return this.identity ? this.identity.hex : null
  }

  async _open() {
    if (this.identity) {
      this._answer = new Answer(this.blind, this.identity, (asked, invite) =>
        this.opener._letIn(asked, invite)
      )
      this._topic = this.swarm.join(inviteOf(this.identity.pairingSecret).discoveryKey)
    }
    try {
      await this.knownPeers.load()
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
      await this.links._sayWords().catch(logged('words'))
      this._wordsIn = this.links._receiveWords()
      await this.devices._retire().catch(noop)
      this._seenTimer = setInterval(() => {
        this.devices
          ._seen()
          .then(() => this.devices._retire())
          .catch(noop)
      }, this.seenEvery)
      this._seenTimer.unref()
      if (this.base.canWrite && !(await this.opener._original())) await this.opener._startMerge()
    }
    await this._syncProfile()
    await this._syncStatus()
    this.readState._statusChanged()
    await this.contactBook._loadContacts()
    await this.blobServer.listen()
    if (this.secureDir) await this.roomList._openSecure()
    await this.roomList.openRooms()
    this._ready = true
    this.contactBook._start()
    await this._sync()
    if (!this._extension) return
    try {
      this.extension = await this._extension.open(this)
    } catch (err) {
      logged('extension')(err)
    }
  }

  // while the extension isn't open every join waits for another device: it might be one a shared room turns away
  _admits(roomKey, identity) {
    if (this._extension && (!this.extension || this.closing)) return null
    return this.extension?.admits?.(roomKey, identity)
  }

  // a room still opening publishes the latest profile as its open's last step, and may wait on its view
  _profileRooms() {
    return [...this._live]
      .filter(([id, live]) => live.profiled || !this._opening.has(id))
      .map(([, live]) => live.room)
  }

  // live and done opening: a room still opening may wait on its view
  // read as it goes: a room left or wiped during the loop is passed by
  *_opened() {
    for (const [id, live] of this._live) if (!this._opening.has(id)) yield [id, live]
  }

  // a room still opening, live or not, gets it once its open ends: reaching it now may wait on its view
  _onEachOpen(fn) {
    const now = []
    for (const [id, live] of this._live) if (!this._opening.has(id)) now.push(fn(live))
    const later = [...this._opening].map(([id, opening]) =>
      opening
        .catch(noop)
        .then(() => {
          const live = this._live.get(id)
          // left or wiped while it opened: nobody is there to reach. One whose open failed late is still live
          if (live?.room.closing === null) return fn(live)
        })
        .catch(logged('room'))
    )
    // waited on a while: a device that leaves closes the account right after
    return Promise.all([...now, ...later.map(settles)])
  }

  async _onChange() {
    if (!this._ready || this.closing) return
    await this._syncProfile()
    await this._syncStatus()
    await this._syncRooms()
    await this._syncDevices()
    await this.links._syncPinResets()
    await this.links._syncWordsSend()
  }

  async _syncStatus() {
    if (!this.identity) return
    const saved = await this.view.get('@capy/status', { key: this.identity.key })
    if (!saved) return
    if (this.status.at >= saved.at) return
    this.status = { status: saved.status, until: saved.until, at: saved.at }
    this.readState._statusChanged()
  }

  async _syncProfile() {
    if (!this.identity) return
    const saved = await this.view.get('@capy/profiles', { key: this.identity.key })
    if (!saved || (this.profile && this.profile.at >= saved.at)) return
    const { name, look, status, at, photo, clears } = saved
    this.profile = { name, look, status, at, photo, clears }
    this.readState._clearsTimer()
    this.emit('profile', this.profile)
    for (const room of this._profileRooms()) {
      await this.roomOpen._publishProfile(room).catch(logged('profile of a room'))
    }
  }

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

  async _forgotten() {
    const gone = await this.view.find('@capy/forgotten-rooms', {}).toArray()
    return new Set(gone.map((room) => room.id))
  }

  _openLater(item) {
    const room = this.roomOpen._newRoom(item.id, {
      name: item.name,
      info: item.info,
      invite: item.invite
    })
    room.on('awaiting-writer', () => this.emit('update'))
    this.roomOpen._openRoom(item.id, room).then(
      () => this.emit('update'),
      (err) => {
        if (!err.refused) return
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

  logout() {
    this._forget = true
    return this.close()
  }

  erasePlan() {
    return this.erase.erasePlan()
  }

  async _close() {
    if (this._writePrefs.running) await this._writePrefs.running
    clearInterval(this._seenTimer)
    clearTimeout(this.statusTimer)
    clearTimeout(this.clearsTimer)
    this._recapTimers.forEach(clearTimeout)
    this.lag.stop()
    // a room still opening may wait for blocks no peer sends: its close ends the open
    const pending = [...this._opening.keys()]
    const opens = pending.map((id) => this._opening.get(id))
    await Promise.allSettled(pending.map((id) => this.rooms.get(id)?.close()))
    await Promise.allSettled(opens)
    await this.contactBook._stop().catch(logged('contacts'))
    await this.knownPeers.close()
    await this.myNotes?.close()
    await Promise.allSettled([...this._erasing.values(), ...this._forgetting.values()])
    for (const live of this._live.values()) {
      clearTimeout(live.readTimer)
      clearTimeout(live.deliverTimer)
      clearTimeout(live.unlockTimer)
      if (live.call) clearInterval(live.call.timer)
      live.call = null
    }
    for (const live of this._live.values()) await live.presence.close()
    for (const transfer of this._transfers.values()) {
      await (await Promise.resolve(transfer).catch(noop))?.close()
    }
    for (const known of this._incoming.values()) await closeIncoming(known)
    this._incoming.clear()
    // a contacts refresh can wait on an organisation's view no peer serves: the extension's close ends it
    try {
      await this.extension?.close()
    } catch (err) {
      logged('extension')(err)
    }
    await this._sync.running?.catch(logged('account'))
    await this._trust.running?.catch(logged('contacts'))
    if (this._forget) {
      await Promise.all([...this._spaces.keys()].map((id) => this.roomSettings._wipe(id)))
    }
    await Promise.all([...this.rooms.values()].map((room) => room.close()))
    // a refresh can wait on a block of the room's view only a peer had: the room's close ends it
    for (const { push } of this._live.values()) await push.running?.catch(noop)
    await Promise.all([...this._spaces.keys()].map((id) => this.roomSettings._shut(id)))
    await this.blobServer.close()
    await this._merge?.close()
    await this._answer?.close()
    await this._deviceLink?.close()
    await this._watchLink?.close()
    this._wordsSend?.close()
    this._wordsIn?.close()
    await this._topic?.destroy()
    await this.base.close()
    await this.blind.close()
    await this._pointer.close()
  }

  get showsOnline() {
    return this.privacy.online && this.statusNow !== 'invisible'
  }

  get statusSaid() {
    return this.statusNow === 'invisible' ? 'active' : this.statusNow
  }

  // a call in a secure room says nothing to the others
  get inMeeting() {
    return (
      this.calendarBusy || [...this._live.values()].some((live) => live.call && !live.room.secure)
    )
  }

  get statusNow() {
    const { status, until } = this.status
    if (!TIMED_STATUSES.includes(status)) return 'active'
    return !until || until > Date.now() ? status : 'active'
  }

  addMessage(...args) {
    return this.messages.addMessage(...args)
  }

  _room(id) {
    return this.roomOpen._room(id)
  }

  addRoom(...args) {
    return this.roomList.addRoom(...args)
  }

  createWatchLink(code, opts) {
    return this.links.createWatchLink(code, opts)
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

function invalidOp() {
  throw new Error('Invalid op')
}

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
